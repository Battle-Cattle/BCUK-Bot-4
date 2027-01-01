import { describe, expect, it } from 'vitest';
import { getPool } from './pool';
import { archiveAndResetYearlyCounters, getPublicCounters } from './counterArchive';
import { insertRow } from '../test-utils/realDbRows';

// getPublicCounters against a real MySQL (npm run test:db): the public filter, and a year read
// back after the archive has written it.

describe('getPublicCounters (real MySQL)', () => {
  it('returns only public counters, with the year the archive wrote', async () => {
    const guildId = String((await insertRow('guild')).guild_id);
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
});
