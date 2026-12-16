import { describe, it, expect } from 'vitest';
import {
  isPauseRewardsOfflineEnabled, setPauseRewardsOffline, listPauseRewardsOfflineStreamerIds,
  listBotPausedRewardIds, listOfflinePauseOptedOutRewardIds, markRewardPausedByBot, clearRewardPausedByBot,
} from './rewardOfflinePause';
import { getPool } from './pool';
import { insertRow } from '../test-utils/realDbRows';

// The offline reward pause against a real MySQL (npm run test:db): the column's default, the composite key's
// row-alias upsert, the cascade from the streamer and the clear-then-drop pair, which a mocked pool can't show.

describe('offline reward pause (real MySQL)', () => {
  it('starts switched off and toggles', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await expect(isPauseRewardsOfflineEnabled(streamerId)).resolves.toBe(false);
    await setPauseRewardsOffline(streamerId, true);
    await expect(isPauseRewardsOfflineEnabled(streamerId)).resolves.toBe(true);
    expect((await listPauseRewardsOfflineStreamerIds()).has(streamerId)).toBe(true);
    await setPauseRewardsOffline(streamerId, false);
    expect((await listPauseRewardsOfflineStreamerIds()).has(streamerId)).toBe(false);
  });

  it('marks and clears a paused reward, and a second mark does not duplicate the row', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await markRewardPausedByBot(streamerId, 'rwd-1');
    await markRewardPausedByBot(streamerId, 'rwd-1');
    await expect(listBotPausedRewardIds(streamerId)).resolves.toEqual(['rwd-1']);
    await clearRewardPausedByBot(streamerId, 'rwd-1');
    await expect(listBotPausedRewardIds(streamerId)).resolves.toEqual([]);
    const [rows] = await getPool().execute<import('mysql2/promise').RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM reward_offline_pause WHERE streamer_id = ?', [streamerId],
    );
    expect(Number(rows[0]!.n)).toBe(0); // COUNT(*) of one streamer's rows: a bounded small number
  });

  it('keeps an opted-out reward\'s row, and its flag, through a pause and a clear', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await getPool().execute('INSERT INTO reward_offline_pause (streamer_id, twitch_reward_id, opted_out) VALUES (?, ?, 1)', [streamerId, 'rwd-2']);
    await markRewardPausedByBot(streamerId, 'rwd-2');
    await expect(listOfflinePauseOptedOutRewardIds(streamerId)).resolves.toEqual(new Set(['rwd-2']));
    await clearRewardPausedByBot(streamerId, 'rwd-2');
    await expect(listOfflinePauseOptedOutRewardIds(streamerId)).resolves.toEqual(new Set(['rwd-2']));
    await expect(listBotPausedRewardIds(streamerId)).resolves.toEqual([]);
  });

  it('removes a streamer\'s rows with the streamer', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await markRewardPausedByBot(streamerId, 'rwd-3');
    await getPool().execute('DELETE FROM streamer WHERE id = ?', [streamerId]);
    const [rows] = await getPool().execute<import('mysql2/promise').RowDataPacket[]>(
      'SELECT COUNT(*) AS n FROM reward_offline_pause WHERE streamer_id = ?', [streamerId],
    );
    expect(Number(rows[0]!.n)).toBe(0); // COUNT(*) of one streamer's rows: a bounded small number
  });
});
