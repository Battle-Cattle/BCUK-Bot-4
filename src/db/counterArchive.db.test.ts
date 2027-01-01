import { describe, expect, it } from 'vitest';
import { getPool } from './pool';
import { addCounter, getCountersForGuild, updateCounter } from './counters';
import { archiveAndResetYearlyCounters, getPublicCounters } from './counterArchive';
import { insertRow } from '../test-utils/realDbRows';

// getPublicCounters against a real MySQL (npm run test:db): the public and membership filters, and a
// year read back after the archive has written it.

describe('getPublicCounters (real MySQL)', () => {
  it('returns only public counters, with the year the archive wrote', async () => {
    const guildId = String((await insertRow('guild')).guild_id);
    await insertRow('guild_member', { guild_id: guildId });
    const counter = { guild_id: guildId, current_value: 7, reset_yearly: 1 };
    await insertRow('counter', { ...counter, trigger_command: '!shown', check_command: '!showncheck', is_public: 1 });
    await insertRow('counter', { ...counter, trigger_command: '!hidden', check_command: '!hiddencheck' });
    await getPool().query('DELETE FROM counter_archive_run');
    const lastYear = new Date().getFullYear() - 1;

    await archiveAndResetYearlyCounters(lastYear);

    expect(await getPublicCounters()).toEqual([
      { guildId, name: '!shown', currentValue: 0, resetYearly: true, history: [{ year: lastYear, value: 7 }] },
    ]);
  });

  it('reads back the public flag a counter was saved with', async () => {
    const guildId = String((await insertRow('guild')).guild_id);
    await addCounter(guildId, {
      triggerCommand: '!kept', checkCommand: '!keptcheck', message: 'm', incrementMessage: 'i', resetYearly: false, isPublic: true,
    });

    const [saved] = await getCountersForGuild(guildId);
    expect(saved?.is_public).toBe(true);

    await updateCounter(guildId, {
      id: saved!.id, // asserted above
      triggerCommand: '!kept', checkCommand: '!keptcheck', message: 'new', incrementMessage: 'i', resetYearly: false, isPublic: null,
    });
    expect((await getCountersForGuild(guildId))[0]).toMatchObject({ message: 'new', is_public: true });
  });

  it('leaves out the counters of a guild with no members left', async () => {
    const guildId = String((await insertRow('guild')).guild_id);
    await insertRow('guild_member', { guild_id: guildId });
    await insertRow('counter', { guild_id: guildId, trigger_command: '!gone', check_command: '!gonecheck', is_public: 1 });
    const namesForGuild = async () => (await getPublicCounters()).filter((c) => c.guildId === guildId).map((c) => c.name);
    expect(await namesForGuild()).toEqual(['!gone']);

    await getPool().query('DELETE FROM guild_member WHERE guild_id = ?', [guildId]);

    expect(await namesForGuild()).toEqual([]);
  });
});
