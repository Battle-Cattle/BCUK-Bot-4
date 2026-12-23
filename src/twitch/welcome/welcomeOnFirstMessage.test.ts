import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../db', () => ({ claimViewerWelcome: vi.fn(), hasViewerWelcome: vi.fn() }));
vi.mock('../monitor/twitchMonitor', () => ({ getChannelStreamStart: vi.fn(), isChannelInOfflineGrace: vi.fn() }));
vi.mock('../../shared/config', () => ({ GLOBAL_COOLDOWN_MS: 3000 }));

import { claimViewerWelcome, hasViewerWelcome } from '../../db';
import { getChannelStreamStart, isChannelInOfflineGrace } from '../monitor/twitchMonitor';
import { registerWelcomeTwitchRuntime, welcomeOnFirstMessage } from './welcomeOnFirstMessage';

const send = vi.fn();
const stream = new Date('2026-12-23T12:00:00Z');
let streamerId = 0;
let channel = '';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-23T13:00:00Z') });
  vi.resetAllMocks();
  // A fresh streamer and channel per test keeps the module's memory out of the next one.
  streamerId += 1;
  channel = `channel${streamerId}`;
  registerWelcomeTwitchRuntime({ send });
  vi.mocked(hasViewerWelcome).mockResolvedValue(true);
  vi.mocked(getChannelStreamStart).mockReturnValue(stream);
  vi.mocked(claimViewerWelcome).mockResolvedValue('Hello there');
});

afterEach(() => {
  vi.useRealTimers();
});

const chat = (viewer = 'v1') => welcomeOnFirstMessage(channel, streamerId, viewer);

describe('welcomeOnFirstMessage', () => {
  it('posts the message once per stream', async () => {
    await chat();
    vi.advanceTimersByTime(10_000);
    await chat();
    expect(claimViewerWelcome).toHaveBeenCalledExactlyOnceWith(streamerId, 'v1', stream);
    expect(send).toHaveBeenCalledExactlyOnceWith(channel, 'Hello there');
  });

  it('welcomes again when a new stream starts', async () => {
    await chat();
    vi.advanceTimersByTime(10_000);
    vi.mocked(getChannelStreamStart).mockReturnValue(new Date('2026-12-24T12:00:00Z'));
    await chat();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does nothing for a channel with no streamer', async () => {
    await welcomeOnFirstMessage(channel, null, 'v1');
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
    let finish: (message: string | null) => void = () => {};
    vi.mocked(claimViewerWelcome).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const slow = chat('v1');
    await vi.advanceTimersByTimeAsync(5_000);
    await chat('v2');
    finish(null);
    await slow;
    await chat('v3');
    expect(claimViewerWelcome).toHaveBeenCalledTimes(2);
  });

  it('does not free a gap that could be another viewer\'s when the clock ticked while it was reserved', async () => {
    let time = 100_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time++);
    let finish: (message: string | null) => void = () => {};
    vi.mocked(claimViewerWelcome).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const slow = chat('v1');
    await vi.advanceTimersByTimeAsync(0);
    // Five seconds after the reservation as it would be dated if the start time were read after it.
    clock.mockReturnValue(105_000);
    await chat('v2');
    finish(null);
    await slow;
    await chat('v3');
    // Neither v2 nor v3 claims: the first gap was dated no later than its reservation, so it stands.
    expect(claimViewerWelcome).toHaveBeenCalledTimes(1);
    clock.mockRestore();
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
    expect(claimViewerWelcome).toHaveBeenLastCalledWith(streamerId, 'v2', stream);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('tries the claim again after it fails', async () => {
    vi.mocked(claimViewerWelcome).mockRejectedValueOnce(new Error('db down'));
    await expect(chat()).rejects.toThrow('db down');
    vi.advanceTimersByTime(5_000);
    await chat();
    expect(send).toHaveBeenCalledOnce();
  });
});
