import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn() }));
vi.mock('../../discord/discordUtils', () => ({ tryDeleteDiscordMessage: vi.fn() }));

import { rememberUndeleted, retryUndeleted, claimMessage, retryWithNothingWatched } from './twitchMonitorStaleMessages';
import { getDiscordClient } from '../../discord/discordClientStore';
import { tryDeleteDiscordMessage } from '../../discord/discordUtils';
import type { LiveState } from './twitchMonitorTypes';

const none = new Map<string, LiveState>();

beforeEach(async () => {
  vi.mocked(getDiscordClient).mockReturnValue({} as any);
  vi.mocked(tryDeleteDiscordMessage).mockReset().mockResolvedValue(undefined);
  await retryUndeleted(none); // empties the list left by the previous test
  vi.mocked(tryDeleteDiscordMessage).mockClear();
});

describe('retryWithNothingWatched', () => {
  it('retries only when no streamer is configured', async () => {
    rememberUndeleted('ch', 'm9');

    retryWithNothingWatched(none, 1);
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    retryWithNothingWatched(none, 0);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch', 'm9');
  });
});

describe('retryUndeleted', () => {
  it('retries a failed delete until it succeeds, then forgets it', async () => {
    rememberUndeleted('ch', 'm1');
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('no permission'));

    await retryUndeleted(none);
    await retryUndeleted(none);
    await retryUndeleted(none);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(2);
    expect(tryDeleteDiscordMessage).toHaveBeenLastCalledWith('ch', 'm1');
  });

  it('leaves a message alone once a live state is using it', async () => {
    rememberUndeleted('ch', 'm2');

    await retryUndeleted(new Map([['1', { messageId: 'm2' } as LiveState]]));
    await retryUndeleted(none);

    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
  });

  it('waits while Discord is unavailable', async () => {
    rememberUndeleted('ch', 'm3');
    vi.mocked(getDiscordClient).mockReturnValueOnce(null as any);

    await retryUndeleted(none);
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();
    await retryUndeleted(none);
    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('ch', 'm3');
  });

  it('does not start a second pass while one is waiting on Discord', async () => {
    rememberUndeleted('ch', 'm5');
    let finish!: () => void;
    vi.mocked(tryDeleteDiscordMessage).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));

    const first = retryUndeleted(none);
    await retryUndeleted(none);
    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(1);
    finish();
    await first;
  });

  it('lets a caller claim a message, waiting out a delete already running', async () => {
    rememberUndeleted('ch', 'm6');
    rememberUndeleted('ch', 'm7');
    let finish!: () => void;
    vi.mocked(tryDeleteDiscordMessage).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const pass = retryUndeleted(none);

    let claimed = false;
    // The retry started above has a delete of m6 running, so there is a promise to claim.
    const claim = claimMessage('m6')!.then(() => { claimed = true; });
    expect(claimMessage('m7')).toBeUndefined();
    expect(claimed).toBe(false);
    finish();
    await Promise.all([pass, claim]);
    // A later caller still learns that the message is gone.
    await expect(claimMessage('m6')).resolves.toBe(true);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(1);
  });

  it('reports nothing for a delete that failed', async () => {
    rememberUndeleted('ch', 'm10');
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValueOnce(new Error('no permission'));

    await retryUndeleted(none);

    expect(claimMessage('m10')).toBeUndefined();
  });

  it('keeps the rest of the list when Discord is lost mid-pass', async () => {
    rememberUndeleted('ch', 'm8');
    rememberUndeleted('ch', 'm9');
    vi.mocked(getDiscordClient).mockReturnValueOnce({} as any).mockReturnValueOnce({} as any).mockReturnValueOnce(null as any);

    await retryUndeleted(none);
    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(1);
    await retryUndeleted(none);
    expect(tryDeleteDiscordMessage).toHaveBeenLastCalledWith('ch', 'm9');
  });

  it('gives up after sixty attempts', async () => {
    rememberUndeleted('ch', 'm4');
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValue(new Error('no permission'));

    for (let i = 0; i < 65; i++) await retryUndeleted(none);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(60);
  });

  it('counts earlier failures when a message is remembered again, and leaves a given-up one alone', async () => {
    rememberUndeleted('ch', 'm11');
    vi.mocked(tryDeleteDiscordMessage).mockRejectedValue(new Error('no permission'));
    for (let i = 0; i < 40; i++) await retryUndeleted(none);

    // Claimed for reuse, then handed back.
    void claimMessage('m11');
    rememberUndeleted('ch', 'm11');
    for (let i = 0; i < 40; i++) await retryUndeleted(none);
    rememberUndeleted('ch', 'm11');
    await retryUndeleted(none);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledTimes(60);
  });
});
