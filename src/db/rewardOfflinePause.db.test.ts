import { describe, it, expect } from 'vitest';
import {
  setPauseRewardsOffline,
  listBotPausedRewardIds, listOfflinePauseOptedOutRewardIds, markRewardPausedByBot, clearRewardPausedByBot,
  setRewardOfflinePauseOptOut, getRewardOfflinePauseRow, getOfflinePauseSettings, deleteRewardOfflinePauseRow,
} from './rewardOfflinePause';
import { getPool } from './pool';
import { listOfflinePauseStreamers } from './eventSub';
import { insertRow } from '../test-utils/realDbRows';

// The offline reward pause against a real MySQL (npm run test:db): the column's default, the composite key's
// row-alias upsert, the cascade from the streamer and the clear-then-drop pair, which a mocked pool can't show.

describe('offline reward pause (real MySQL)', () => {
  it('lists a streamer only while the switch is on or the bot has paused one of their rewards', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    const ids = async (): Promise<number[]> => (await listOfflinePauseStreamers()).map((s) => s.id);
    expect(await ids()).not.toContain(streamerId); // the switch starts off
    await setPauseRewardsOffline(streamerId, true);
    expect(await ids()).toContain(streamerId);
    await setPauseRewardsOffline(streamerId, false);
    expect(await ids()).not.toContain(streamerId);
    await markRewardPausedByBot(streamerId, 'rwd-0'); // switched off, but a paused reward still needs unpausing
    expect(await ids()).toContain(streamerId);
    await clearRewardPausedByBot(streamerId, 'rwd-0');
    expect(await ids()).not.toContain(streamerId);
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

  it('opts a reward out and back in without losing a bot pause, and deletes a row outright', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await setRewardOfflinePauseOptOut(streamerId, 'rwd-4', true);
    await setRewardOfflinePauseOptOut(streamerId, 'rwd-4', true); // the upsert is repeatable
    await markRewardPausedByBot(streamerId, 'rwd-4');
    await setRewardOfflinePauseOptOut(streamerId, 'rwd-4', false); // still paused: the row must stay
    await expect(getRewardOfflinePauseRow(streamerId, 'rwd-4')).resolves.toEqual({ optedOut: false, pausedByBot: true });
    await clearRewardPausedByBot(streamerId, 'rwd-4'); // neither flag left: gone
    await expect(getRewardOfflinePauseRow(streamerId, 'rwd-4')).resolves.toBeNull();
    await setRewardOfflinePauseOptOut(streamerId, 'rwd-5', true);
    await setRewardOfflinePauseOptOut(streamerId, 'rwd-5', false); // nothing else needs it: dropped
    await expect(getRewardOfflinePauseRow(streamerId, 'rwd-5')).resolves.toBeNull();
    await markRewardPausedByBot(streamerId, 'rwd-6');
    await deleteRewardOfflinePauseRow(streamerId, 'rwd-6');
    await expect(getRewardOfflinePauseRow(streamerId, 'rwd-6')).resolves.toBeNull();
  });

  it('reads the page settings: the switch off by default, then the ledger sets', async () => {
    const streamerId = Number((await insertRow('streamer')).id);
    await expect(getOfflinePauseSettings(streamerId)).resolves.toMatchObject({ enabled: false, optedOut: new Set(), botPaused: new Set() });
    await setPauseRewardsOffline(streamerId, true);
    await setRewardOfflinePauseOptOut(streamerId, 'rwd-7', true);
    await markRewardPausedByBot(streamerId, 'rwd-8');
    await expect(getOfflinePauseSettings(streamerId)).resolves.toMatchObject({
      enabled: true, optedOut: new Set(['rwd-7']), botPaused: new Set(['rwd-8']),
    });
  });
});
