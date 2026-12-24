import { describe, it, expect } from 'vitest';
import {
  saveRedeemedViewerWelcome, listViewerWelcomes, updateViewerWelcomeMessage, deleteViewerWelcome,
  claimViewerWelcome, adoptViewerWelcomeAccount, getViewerWelcomeMessage, isViewerWelcomeUsed, listEnabledViewerWelcomeKeys, getViewerWelcomeSettings, setViewerWelcomeSettings,
} from './viewerWelcome';
import { getPool } from './pool';
import { insertRow } from '../test-utils/realDbRows';

// Custom welcome messages against a real MySQL (npm run test:db): the newer-only upsert, the single-winner
// claim and the cascade delete, which a mocked pool can't show.

/**
 * Creates a streamer to own the messages.
 * @returns Its `streamer.id`.
 */
async function newStreamer(): Promise<number> {
  return Number((await insertRow('streamer')).id);
}

/** Inserts a streamer with welcomes switched on, which a claim needs. */
async function newWelcomingStreamer(): Promise<number> {
  const id = await newStreamer();
  await setViewerWelcomeSettings(id, { enabled: true, rewardId: null });
  return id;
}

/**
 * A redemption by viewer `42`.
 * @param message - The text the viewer typed.
 * @param redeemedAt - ISO time of the redemption.
 * @returns The redemption to save.
 */
function redeemed(message: string, redeemedAt: string) {
  return { twitchUserId: '42', twitchLogin: 'viewer', displayName: 'Viewer', message, redeemedAt: new Date(redeemedAt) };
}

describe('viewer_welcome_message (real MySQL)', () => {
  it('starts with welcomes off and no reward, and stores the settings', async () => {
    const id = await newStreamer();
    await expect(getViewerWelcomeSettings(id)).resolves.toEqual({ enabled: false, rewardId: null });
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-01T10:00:00Z'));
    await expect(listEnabledViewerWelcomeKeys()).resolves.not.toContainEqual({ streamerId: id, twitchUserId: '42' });
    await setViewerWelcomeSettings(id, { enabled: true, rewardId: 'rwd' });
    await expect(getViewerWelcomeSettings(id)).resolves.toEqual({ enabled: true, rewardId: 'rwd' });
    await expect(listEnabledViewerWelcomeKeys()).resolves.toContainEqual({ streamerId: id, twitchUserId: '42' });
  });

  it('takes a newer redemption, and never an older or repeated one', async () => {
    const id = await newStreamer();
    await saveRedeemedViewerWelcome(id, redeemed('first', '2026-01-02T10:00:00.500Z'));
    await updateViewerWelcomeMessage(id, '42', 'edited', 'first');
    for (const stale of [redeemed('first', '2026-01-02T10:00:00.500Z'), redeemed('older', '2026-01-01T10:00:00Z')]) {
      await saveRedeemedViewerWelcome(id, stale);
    }
    await expect(listViewerWelcomes(id)).resolves.toMatchObject([{ message: 'edited', updatedBy: 'streamer' }]);
    await saveRedeemedViewerWelcome(id, redeemed('second', '2026-01-02T10:00:00.501Z'));
    await expect(listViewerWelcomes(id)).resolves.toMatchObject([{ message: 'second', updatedBy: 'viewer' }]);
  });

  it('claims nothing while welcomes are off', async () => {
    const id = await newStreamer();
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-01T10:00:00Z'));
    await expect(claimViewerWelcome(id, '42', new Date('2026-01-02T18:00:00Z'))).resolves.toBeNull();
    await setViewerWelcomeSettings(id, { enabled: true, rewardId: null });
    await expect(claimViewerWelcome(id, '42', new Date('2026-01-02T18:00:00Z'))).resolves.toBe('hi');
  });

  it('reads back the current message only while welcomes are on and it is stored', async () => {
    const id = await newWelcomingStreamer();
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-01T10:00:00Z'));
    await expect(getViewerWelcomeMessage(id, '42')).resolves.toBe('hi');
    await setViewerWelcomeSettings(id, { enabled: false, rewardId: null });
    await expect(getViewerWelcomeMessage(id, '42')).resolves.toBeNull();
    await setViewerWelcomeSettings(id, { enabled: true, rewardId: null });
    await deleteViewerWelcome(id, '42', 'hi');
    await expect(getViewerWelcomeMessage(id, '42')).resolves.toBeNull();
  });

  it('gives one welcome per stream however many claims race, and another on the next stream', async () => {
    const id = await newWelcomingStreamer();
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-01T10:00:00Z'));
    const stream = new Date('2026-01-03T18:00:00Z');
    const claims = await Promise.all([1, 2, 3, 4].map(() => claimViewerWelcome(id, '42', stream)));
    expect(claims.filter((c) => c === 'hi')).toHaveLength(1);
    await expect(isViewerWelcomeUsed(id, '42', new Date('2026-01-03T18:00:00.500Z'))).resolves.toBe(true);
    await expect(isViewerWelcomeUsed(id, '42', new Date('2026-01-04T18:00:00Z'))).resolves.toBe(false);
    await saveRedeemedViewerWelcome(id, redeemed('again', '2026-01-03T19:00:00Z'));
    await expect(claimViewerWelcome(id, '42', stream)).resolves.toBeNull();
    await expect(claimViewerWelcome(id, '42', new Date('2026-01-04T18:00:00Z'))).resolves.toBe('again');
    // An earlier start arriving late isn't a new stream.
    await expect(claimViewerWelcome(id, '42', stream)).resolves.toBeNull();
  });

  it('keeps a removed message removed through a replay, without a second welcome that stream', async () => {
    const id = await newWelcomingStreamer();
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-02T10:00:00Z'));
    const stream = new Date('2026-01-03T18:00:00Z');
    await expect(claimViewerWelcome(id, '42', stream)).resolves.toBe('hi');
    // Only the message as shown can be removed or replaced, down to its letter case.
    await expect(deleteViewerWelcome(id, '42', 'HI')).resolves.toBe(false);
    await expect(updateViewerWelcomeMessage(id, '42', 'x', 'older')).resolves.toBe(false);
    await expect(deleteViewerWelcome(id, '42', 'hi')).resolves.toBe(true);
    await expect(deleteViewerWelcome(id, '42', 'hi')).resolves.toBe(false);
    await expect(updateViewerWelcomeMessage(id, '42', 'x', 'hi')).resolves.toBe(false);
    for (const stale of [redeemed('hi', '2026-01-02T10:00:00Z'), redeemed('older', '2026-01-01T10:00:00Z')]) {
      await saveRedeemedViewerWelcome(id, stale);
    }
    await expect(listViewerWelcomes(id)).resolves.toEqual([]);
    await expect(claimViewerWelcome(id, '42', new Date('2026-01-04T18:00:00Z'))).resolves.toBeNull();
    await saveRedeemedViewerWelcome(id, redeemed('new', '2026-01-03T19:00:00Z'));
    await expect(claimViewerWelcome(id, '42', stream)).resolves.toBeNull();
    await expect(listViewerWelcomes(id)).resolves.toMatchObject([{ message: 'new' }]);
  });

  it('retires the welcomes only when a different account is connected', async () => {
    const id = await newWelcomingStreamer();
    const connect = (account: string) => getPool().execute('UPDATE streamer SET twitch_user_id = ? WHERE id = ?', [account, id]);
    await connect('first');
    await expect(adoptViewerWelcomeAccount(id, 'first')).resolves.toBe(false);
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-01T10:00:00Z'));
    await expect(adoptViewerWelcomeAccount(id, 'first')).resolves.toBe(false);
    // Until another account's welcomes are retired, none is read or claimed.
    await connect('second');
    await expect(getViewerWelcomeMessage(id, '42')).resolves.toBeNull();
    await expect(claimViewerWelcome(id, '42', new Date('2026-01-03T18:00:00Z'))).resolves.toBeNull();
    await connect('first');
    await expect(getViewerWelcomeMessage(id, '42')).resolves.toBe('hi');
    // A connection that the row no longer holds retires nothing.
    await expect(adoptViewerWelcomeAccount(id, 'second')).resolves.toBe(false);
    await expect(listViewerWelcomes(id)).resolves.toHaveLength(1);
    await connect('second');
    await expect(adoptViewerWelcomeAccount(id, 'second')).resolves.toBe(true);
    await expect(listViewerWelcomes(id)).resolves.toEqual([]);
    await expect(getViewerWelcomeSettings(id)).resolves.toEqual({ enabled: false, rewardId: null });
  });

  it('keeps one streamer out of another\'s rows, and removes them with the streamer', async () => {
    const id = await newStreamer();
    const other = await newStreamer();
    await saveRedeemedViewerWelcome(id, redeemed('hi', '2026-01-01T10:00:00Z'));
    await expect(updateViewerWelcomeMessage(other, '42', 'x', 'hi')).resolves.toBe(false);
    await expect(deleteViewerWelcome(other, '42', 'hi')).resolves.toBe(false);
    await getPool().execute('DELETE FROM streamer WHERE id = ?', [id]);
    await expect(listViewerWelcomes(id)).resolves.toEqual([]);
  });
});
