// A start or restart that fails is retried until it succeeds (#1730). The real startup live-check runs here, so that the
// announcements stored before a restart are followed through the failure.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../shared/statusStore', () => ({ setTwitchChannelLive: vi.fn(), markTwitchChannelsLiveChecked: vi.fn() }));
vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn(() => ({})) }));
vi.mock('../../discord/discordUtils', () => ({
  getTextChannel: vi.fn(),
  tryDeleteDiscordMessage: vi.fn().mockResolvedValue(undefined),
  tryEditDiscordMessage: vi.fn().mockResolvedValue(true),
}));
vi.mock('../../db', () => ({
  getAllStreamersWithGroups: vi.fn(),
  setStreamerLive: vi.fn().mockResolvedValue(true),
  clearStreamerLive: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../twitchApi', () => ({ getUsers: vi.fn(), getStreams: vi.fn() }));

import { startTwitchMonitor, restartTwitchMonitor, stopTwitchMonitor, triggerImmediateLiveCheck } from './twitchMonitor';
import { getAllStreamersWithGroups } from '../../db';
import { getUsers, getStreams } from '../twitchApi';
import { getTextChannel, tryDeleteDiscordMessage, tryEditDiscordMessage } from '../../discord/discordUtils';
import { onStreamStatsUpdated } from './streamStatsStore';
import { getHealthSnapshot } from '../../shared/healthStore';
import { deriveComponentOks } from '../../discord/ownerAlertHealth';

const streamer = {
  id: 5, discord_id: 'd5', twitch_name: 'alice', discord_message_id: 'old-msg', discord_channel_id: '111', live_game: 'Chess',
  group: {
    id: 1, name: 'Main', discord_channel: '111', live_message: 'live', new_game_message: 'game',
    multi_twitch: false, delete_old_posts: false, guild_id: 'guild-1',
  },
};
const stream = {
  user_id: 'u1', user_login: 'alice', game_name: 'Chess', title: 'hello',
  thumbnail_url: 'https://example.com/{width}x{height}.jpg', type: 'live',
};

/**
 * The monitor's entry as the owner-alert watcher sees it.
 * @returns The derived ok flag and error message.
 */
const monitorHealth = () => deriveComponentOks(getHealthSnapshot()).get('monitor');

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.mocked(getAllStreamersWithGroups).mockResolvedValue([streamer] as never);
  vi.mocked(getUsers).mockResolvedValue([{ login: 'alice', id: 'u1' }]);
  vi.mocked(getStreams).mockResolvedValue([stream] as never);
});

afterEach(async () => {
  await stopTwitchMonitor();
  vi.useRealTimers();
});

describe('a monitor start that fails (#1730)', () => {
  it.each([
    ['boot', () => startTwitchMonitor()],
    ['restart', () => restartTwitchMonitor()],
  ])('reports the monitor unhealthy after a failed %s, then retries and polls', async (_case, begin) => {
    vi.mocked(getUsers).mockRejectedValueOnce(new Error('Helix down'));

    await expect(begin()).rejects.toThrow('Helix down');
    expect(monitorHealth()).toEqual({ ok: false, error: 'Monitor failed to start: Helix down' });
    expect(getStreams).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(getStreams).toHaveBeenCalledTimes(1); // the startup live-check
    // Healthy before the first interval poll, which comes after the owner alert's grace period.
    expect(monitorHealth()).toEqual({ ok: true, error: null });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(getStreams).toHaveBeenCalledTimes(2);
    expect(monitorHealth()).toEqual({ ok: true, error: null });
  });

  it('does not tick the stats listeners, which would take a channel with no reading to be live', async () => {
    const listener = vi.fn();
    onStreamStatsUpdated(listener);
    vi.mocked(getUsers).mockRejectedValueOnce(new Error('Helix down'));

    await expect(startTwitchMonitor()).rejects.toThrow('Helix down');

    expect(listener).not.toHaveBeenCalled();
  });

  it('backs off between repeated failures', async () => {
    vi.mocked(getAllStreamersWithGroups).mockRejectedValue(new Error('DB down'));
    await expect(startTwitchMonitor()).rejects.toThrow('DB down');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(getAllStreamersWithGroups).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getAllStreamersWithGroups).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(getAllStreamersWithGroups).toHaveBeenCalledTimes(3);
  });

  it('stops retrying once the monitor is stopped', async () => {
    vi.mocked(getUsers).mockRejectedValue(new Error('Helix down'));
    await expect(startTwitchMonitor()).rejects.toThrow('Helix down');

    await stopTwitchMonitor();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not schedule a retry for an attempt that fails after a stop', async () => {
    let fail!: (err: Error) => void;
    vi.mocked(getUsers).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const start = expect(startTwitchMonitor()).rejects.toThrow('Helix down');
    await vi.advanceTimersByTimeAsync(0);

    await stopTwitchMonitor();
    fail(new Error('Helix down'));
    await start;

    expect(vi.getTimerCount()).toBe(0);
  });

  it('deletes the stored post on retry when the stream ended and the startup live-check had failed', async () => {
    vi.mocked(getStreams).mockRejectedValueOnce(new Error('API down')).mockResolvedValue([]);
    await expect(startTwitchMonitor()).rejects.toThrow('API down');
    expect(tryDeleteDiscordMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);

    expect(tryDeleteDiscordMessage).toHaveBeenCalledWith('111', 'old-msg');
  });

  it('is replaced by a restart that succeeds while a retry is waiting', async () => {
    vi.mocked(getUsers).mockRejectedValueOnce(new Error('Helix down'));
    await expect(startTwitchMonitor()).rejects.toThrow('Helix down');

    await restartTwitchMonitor();

    expect(vi.getTimerCount()).toBe(1); // the poll timer alone
  });

  it('posts no second announcement when the startup live-check fails, and edits the stored one on retry', async () => {
    vi.mocked(getStreams).mockRejectedValueOnce(new Error('API down'));
    await expect(startTwitchMonitor()).rejects.toThrow('API down');

    // An EventSub stream.online arriving before the retry must not announce beside the stored post.
    await triggerImmediateLiveCheck('alice');
    expect(getStreams).toHaveBeenCalledTimes(1);
    expect(getTextChannel).not.toHaveBeenCalled();

    const send = vi.fn();
    vi.mocked(getTextChannel).mockResolvedValue({ send } as never);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(tryEditDiscordMessage).toHaveBeenCalledWith(expect.anything(), '111', 'old-msg', expect.anything());
    expect(send).not.toHaveBeenCalled();
  });

  it('stays unhealthy after a retried start that resolves no configured streamer', async () => {
    vi.mocked(getUsers).mockRejectedValueOnce(new Error('Helix down')).mockResolvedValue([]);
    await expect(startTwitchMonitor()).rejects.toThrow('Helix down');

    await vi.advanceTimersByTimeAsync(5_000);

    expect(monitorHealth()?.ok).toBe(false);
  });

  it('counts a tick with no streamers configured as a successful poll', async () => {
    vi.mocked(getAllStreamersWithGroups).mockRejectedValueOnce(new Error('DB down')).mockResolvedValue([]);
    vi.mocked(getUsers).mockResolvedValue([]);
    await expect(startTwitchMonitor()).rejects.toThrow('DB down');

    await vi.advanceTimersByTimeAsync(65_000);

    expect(monitorHealth()).toEqual({ ok: true, error: null });
  });
});
