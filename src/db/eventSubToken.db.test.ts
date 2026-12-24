import { describe, it, expect, vi } from 'vitest';

vi.mock('../shared/config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../shared/config')>(),
  EVENTSUB_TOKEN_SECRET: 'ab'.repeat(32),
}));

import { saveStreamerToken } from './eventSub';
import { getPool } from './pool';
import { insertRow } from '../test-utils/realDbRows';

// The connect-time channel check in `saveStreamerToken` against a real MySQL (npm run test:db): the
// subquery on `user`, which a mocked pool can't run.

describe('saveStreamerToken for a channel (real MySQL)', () => {
  it('saves only while the login is still the streamer\'s channel, whatever its case', async () => {
    const user = await insertRow('user', { twitch_name: 'ChannelName' });
    const id = Number((await insertRow('streamer', { discord_id: user.discord_id })).id);
    const token = { twitchUserId: 'acct', accessToken: 'a', refreshToken: 'r', expiryMs: null };
    const stored = async () => {
      const [rows] = await getPool().query('SELECT twitch_user_id FROM streamer WHERE id = ?', [id]);
      // The streamer row was inserted above, so the query returns it.
      return (rows as { twitch_user_id: string | null }[])[0]!.twitch_user_id;
    };

    await expect(saveStreamerToken(id, token, 'renamed-to')).resolves.toBe(false);
    await expect(stored()).resolves.toBeNull();
    await expect(saveStreamerToken(id, token, 'channelname')).resolves.toBe(true);
    await expect(stored()).resolves.toBe('acct');
  });
});
