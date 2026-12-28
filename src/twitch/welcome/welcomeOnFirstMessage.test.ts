import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../db', () => ({ claimViewerWelcome: vi.fn(), getViewerWelcomeMessage: vi.fn(), isViewerWelcomeUsed: vi.fn(), hasViewerWelcome: vi.fn(), releaseViewerWelcome: vi.fn() }));
const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: () => log }));
vi.mock('../monitor/twitchMonitor', () => ({ getChannelStreamStart: vi.fn(), isChannelInOfflineGrace: vi.fn() }));
vi.mock('../twitchChannelResolution', () => ({ resolveDiscordIdForTwitchChannel: vi.fn(), resolveStreamerIdForDiscordId: vi.fn() }));
vi.mock('../../shared/config', () => ({ GLOBAL_COOLDOWN_MS: 3000 }));

import { claimViewerWelcome, getViewerWelcomeMessage, hasViewerWelcome, isViewerWelcomeUsed, releaseViewerWelcome } from '../../db';
import { getChannelStreamStart, isChannelInOfflineGrace } from '../monitor/twitchMonitor';
import { resolveDiscordIdForTwitchChannel, resolveStreamerIdForDiscordId } from '../twitchChannelResolution';
import { notifyTwitchChannelLinksChanged } from '../../shared/twitchChannelLinkEvents';
import { registerWelcomeTwitchRuntime, welcomeOnFirstMessage } from './welcomeOnFirstMessage';

const send = vi.fn();
const stream = new Date('2026-12-23T12:00:00Z');
const CLAIM = { message: 'Hello there', token: 'claim-1' };
let streamerId = 0;
let channel = '';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T13:00:00Z') });
  vi.resetAllMocks();
  // A fresh streamer and channel per test keeps the module's memory out of the next one.
  streamerId += 1;
  channel = `channel${streamerId}`;
  registerWelcomeTwitchRuntime({ send });
  vi.mocked(getViewerWelcomeMessage).mockResolvedValue('Hello there');
  // As the send queue does: ask the check, then post and report it.
  send.mockImplementation(async (_channel, _message, stillWanted: () => Promise<boolean>, onSent: () => void) => {
    if (await stillWanted()) onSent();
  });
  vi.mocked(hasViewerWelcome).mockResolvedValue(true);
  vi.mocked(getChannelStreamStart).mockReturnValue(stream);
  vi.mocked(claimViewerWelcome).mockResolvedValue(CLAIM);
  vi.mocked(releaseViewerWelcome).mockResolvedValue(true);
  vi.mocked(resolveDiscordIdForTwitchChannel).mockResolvedValue('owner');
  vi.mocked(resolveStreamerIdForDiscordId).mockImplementation(() => Promise.resolve(streamerId));
});

afterEach(() => {
  vi.useRealTimers();
});

const chat = (viewer = 'v1') => welcomeOnFirstMessage(channel, streamerId, viewer, 'chan-id');

describe('welcomeOnFirstMessage', () => {
  it('posts the message once per stream', async () => {
    await chat();
    vi.advanceTimersByTime(10_000);
    await chat();
    expect(claimViewerWelcome).toHaveBeenCalledExactlyOnceWith(streamerId, 'v1', stream, 'chan-id');
    expect(send).toHaveBeenCalledExactlyOnceWith(channel, 'Hello there', expect.any(Function), expect.any(Function));
  });

  it('welcomes again when a new stream starts', async () => {
    await chat();
    vi.advanceTimersByTime(10_000);
    vi.mocked(getChannelStreamStart).mockReturnValue(new Date('2026-12-24T12:00:00Z'));
    await chat();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does nothing for a channel with no streamer', async () => {
    await welcomeOnFirstMessage(channel, null, 'v1', 'chan-id');
    expect(hasViewerWelcome).not.toHaveBeenCalled();
    expect(claimViewerWelcome).not.toHaveBeenCalled();
  });

  it('stops before the stream check for a viewer with no message', async () => {
    vi.mocked(hasViewerWelcome).mockResolvedValue(false);
    await chat();
    expect(getChannelStreamStart).not.toHaveBeenCalled();
    expect(claimViewerWelcome).not.toHaveBeenCalled();
  });

  it('claims nothing while the channel is offline', async () => {
    vi.mocked(getChannelStreamStart).mockReturnValue(null);
    await chat();
    expect(claimViewerWelcome).not.toHaveBeenCalled();
  });

  it('claims nothing while an ended stream is in its offline grace period', async () => {
    vi.mocked(isChannelInOfflineGrace).mockReturnValue(true);
    await chat();
    expect(claimViewerWelcome).not.toHaveBeenCalled();
  });

  it('leaves a later viewer\'s gap in place when a slow claim comes back empty', async () => {
    let finish: (claim: null) => void = () => {};
    vi.mocked(claimViewerWelcome).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const slow = chat('v1');
    await vi.advanceTimersByTimeAsync(5_000);
    await chat('v2');
    finish(null);
    await slow;
    await chat('v3');
    expect(claimViewerWelcome).toHaveBeenCalledTimes(2);
  });

  it('posts nothing when the claim is lost, and does not hold up the next viewer', async () => {
    vi.mocked(claimViewerWelcome).mockResolvedValueOnce(null);
    await chat('v1');
    expect(send).not.toHaveBeenCalled();
    await chat('v2');
    expect(send).toHaveBeenCalledOnce();
  });

  it('leaves a viewer held back by the channel gap for a later message', async () => {
    await chat('v1');
    await chat('v2');
    expect(claimViewerWelcome).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    await chat('v2');
    expect(claimViewerWelcome).toHaveBeenLastCalledWith(streamerId, 'v2', stream, 'chan-id');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('tries the claim again after it fails', async () => {
    vi.mocked(claimViewerWelcome).mockRejectedValueOnce(new Error('db down'));
    await expect(chat()).rejects.toThrow('db down');
    vi.advanceTimersByTime(5_000);
    await chat();
    expect(send).toHaveBeenCalledOnce();
  });

  it('tries a refused viewer again once a message is stored, not one already welcomed', async () => {
    // Refused: welcomes went off or the message was removed between the cached check and the claim.
    vi.mocked(claimViewerWelcome).mockResolvedValueOnce(null);
    vi.mocked(isViewerWelcomeUsed).mockResolvedValueOnce(false).mockResolvedValue(true);
    await chat('v1');
    await chat('v1');
    expect(send).toHaveBeenCalledOnce();
    // Already welcomed: the stream's welcome is used, so later messages claim nothing.
    vi.advanceTimersByTime(5_000);
    vi.mocked(claimViewerWelcome).mockResolvedValueOnce(null);
    await chat('v2');
    await chat('v2');
    expect(claimViewerWelcome).toHaveBeenCalledTimes(3);
  });

  it('tries a refused viewer again when reading whether the welcome was used fails', async () => {
    vi.mocked(claimViewerWelcome).mockResolvedValueOnce(null);
    vi.mocked(isViewerWelcomeUsed).mockRejectedValueOnce(new Error('db down'));
    await expect(chat('v1')).rejects.toThrow('db down');
    vi.advanceTimersByTime(5_000);
    await chat('v1');
    expect(send).toHaveBeenCalledOnce();
  });

  it.each([
    ['is still wanted', () => {}, true],
    ['was removed or switched off', () => vi.mocked(getViewerWelcomeMessage).mockResolvedValue(null), false],
    ['belongs to a stream since replaced', () => vi.mocked(getChannelStreamStart).mockReturnValue(new Date('2030-01-01T00:00:00Z')), false],
    ['is for a channel relinked while the message was read', () => vi.mocked(getViewerWelcomeMessage).mockImplementation(() => {
      notifyTwitchChannelLinksChanged('owner');
      return Promise.resolve('Hello there');
    }), false],
    ['was changed', () => vi.mocked(getViewerWelcomeMessage).mockResolvedValue('Different'), false],
    ['is for a channel since relinked', () => vi.mocked(resolveStreamerIdForDiscordId).mockResolvedValue(null), false],
    ['outlived its stream', () => vi.mocked(getChannelStreamStart).mockReturnValue(null), false],
    ['is in the offline grace period', () => vi.mocked(isChannelInOfflineGrace).mockReturnValue(true), false],
  ])('tells the send queue when a queued welcome %s', async (_case, change, wanted) => {
    vi.mocked(getViewerWelcomeMessage).mockResolvedValue('Hello there');
    await chat();
    change();
    await expect(send.mock.calls[0]![2]()).resolves.toBe(wanted);
  });

  it('still sends when another user\'s link is written during the check', async () => {
    vi.mocked(getViewerWelcomeMessage).mockImplementation(() => {
      notifyTwitchChannelLinksChanged('someone-else');
      return Promise.resolve('Hello there');
    });
    await chat();
    await expect(send.mock.calls[0]![2]()).resolves.toBe(true);
  });

  it.each([
    ['the check refuses it', () => vi.mocked(getViewerWelcomeMessage).mockResolvedValueOnce('Edited')],
    ['the check fails', () => vi.mocked(getViewerWelcomeMessage).mockRejectedValueOnce(new Error('db down'))],
  ])('gives the claim back and tries again when %s', async (_case, arrange) => {
    arrange();
    await chat().catch(() => {});
    expect(releaseViewerWelcome).toHaveBeenCalledExactlyOnceWith(streamerId, 'v1', stream, 'claim-1');
    vi.advanceTimersByTime(5_000);
    await chat().catch(() => {});
    expect(claimViewerWelcome).toHaveBeenCalledTimes(2);
    // The second attempt posted: it gave nothing back.
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![1]).toBe('Hello there');
    expect(releaseViewerWelcome).toHaveBeenCalledOnce();
  });

  it('gives the claim back when the send fails before asking the check', async () => {
    send.mockRejectedValueOnce(new Error('not connected'));
    await expect(chat()).rejects.toThrow('not connected');
    expect(releaseViewerWelcome).toHaveBeenCalledOnce();
  });

  it('keeps the claim once a line has been posted, even if the next one fails', async () => {
    send.mockImplementationOnce((_channel, _message, _stillWanted, onSent: () => void) => {
      onSent();
      return Promise.reject(new Error('send timed out'));
    });
    await expect(chat()).rejects.toThrow('send timed out');
    vi.advanceTimersByTime(5_000);
    await chat();
    expect(releaseViewerWelcome).not.toHaveBeenCalled();
    expect(claimViewerWelcome).toHaveBeenCalledOnce();
  });

  it.each([
    ['fails after the check passed', () => Promise.reject(new Error('not connected'))],
    ['is dropped after the check passed', () => Promise.resolve()],
  ])('gives the claim back when the send %s with nothing posted', async (_case, finish) => {
    send.mockImplementationOnce(async (_channel, _message, stillWanted: () => Promise<boolean>) => {
      await stillWanted();
      return finish();
    });
    await chat().catch(() => {});
    expect(releaseViewerWelcome).toHaveBeenCalledOnce();
  });

  it('keeps the new stream\'s handled viewers when an old stream\'s welcome is given back', async () => {
    let drop: () => void = () => {};
    send.mockImplementationOnce(() => new Promise<void>((resolve) => { drop = resolve; }));
    const old = chat('v1');
    await vi.advanceTimersByTimeAsync(5_000);
    vi.mocked(getChannelStreamStart).mockReturnValue(new Date('2026-12-24T12:00:00Z'));
    await chat('v2');
    drop();
    await old;
    vi.advanceTimersByTime(5_000);
    await chat('v2');
    expect(claimViewerWelcome).toHaveBeenCalledTimes(2);
  });

  it('leaves the welcome used, and logs, when giving the claim back fails', async () => {
    vi.mocked(getViewerWelcomeMessage).mockResolvedValue('Edited');
    vi.mocked(releaseViewerWelcome).mockRejectedValue(new Error('db down'));
    await expect(chat()).resolves.toBeUndefined();
    vi.advanceTimersByTime(5_000);
    await chat();
    expect(log.error).toHaveBeenCalledOnce();
    expect(claimViewerWelcome).toHaveBeenCalledOnce();
  });

  it('leaves the viewer dealt with when another claim holds the welcome by the time it is given back', async () => {
    vi.mocked(getViewerWelcomeMessage).mockResolvedValue('Edited');
    vi.mocked(releaseViewerWelcome).mockResolvedValue(false);
    await chat();
    vi.advanceTimersByTime(5_000);
    await chat();
    expect(claimViewerWelcome).toHaveBeenCalledOnce();
  });
});
