import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./users', () => ({
  upsertUserRecord: vi.fn(),
  setTwitchBotEnabledRecord: vi.fn(),
  deleteUnlinkedUserRecord: vi.fn(),
}));
vi.mock('./customCommandCache', () => ({ invalidateCustomCommandLookupCache: vi.fn() }));
vi.mock('./advancedCommandCache', () => ({ invalidateAdvancedCommandLookupCache: vi.fn() }));
vi.mock('./timerCommandCache', () => ({ invalidateTimerCommandCache: vi.fn() }));
vi.mock('../shared/twitchChannelLinkEvents', () => ({ notifyTwitchChannelLinksChanged: vi.fn() }));
vi.mock('./guildInfoEvents', () => ({ notifyGuildInfoChanged: vi.fn() }));

import { upsertUserRecord, setTwitchBotEnabledRecord, deleteUnlinkedUserRecord } from './users';
import { invalidateCustomCommandLookupCache } from './customCommandCache';
import { invalidateAdvancedCommandLookupCache } from './advancedCommandCache';
import { invalidateTimerCommandCache } from './timerCommandCache';
import { notifyGuildInfoChanged } from './guildInfoEvents';
import { notifyTwitchChannelLinksChanged } from '../shared/twitchChannelLinkEvents';
import { upsertUser, updateTwitchBotEnabled, deleteUnlinkedUser } from './userWrites';

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(upsertUserRecord).mockResolvedValue(false);
  vi.mocked(setTwitchBotEnabledRecord).mockResolvedValue(undefined);
});

// ─── channel link listeners ──────────────────────────────────────────────────

describe('a write that can relink a Twitch channel', () => {
  it.each(['alice_chan', null])('tells link listeners when upsertUser sets the Twitch name to %s', async (twitchName) => {
    vi.mocked(upsertUserRecord).mockResolvedValue(true);
    await upsertUser('1', 'Alice', twitchName);
    expect(notifyTwitchChannelLinksChanged).toHaveBeenCalledExactlyOnceWith('1');
  });

  it('tells link listeners when a user\'s Twitch bot is switched', async () => {
    await updateTwitchBotEnabled('1', false);
    expect(notifyTwitchChannelLinksChanged).toHaveBeenCalledExactlyOnceWith('1');
  });

  it('tells link listeners when a user is deleted', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockResolvedValue(true);
    await deleteUnlinkedUser('1');
    expect(notifyTwitchChannelLinksChanged).toHaveBeenCalledExactlyOnceWith('1');
  });
});

// ─── upsertUser ───────────────────────────────────────────────────────────────

describe('upsertUser', () => {
  it('calls invalidateCustomCommandLookupCache when twitchName is a non-null string', async () => {
    vi.mocked(upsertUserRecord).mockResolvedValue(true);
    await upsertUser('1', 'Alice', 'alice_chan');
    expect(invalidateCustomCommandLookupCache).toHaveBeenCalledOnce();
  });

  it('calls invalidateCustomCommandLookupCache when twitchName is explicitly null', async () => {
    vi.mocked(upsertUserRecord).mockResolvedValue(true);
    await upsertUser('1', 'Alice', null);
    expect(invalidateCustomCommandLookupCache).toHaveBeenCalledOnce();
  });

  it('does NOT call invalidateCustomCommandLookupCache when twitchName is omitted (undefined)', async () => {
    vi.mocked(upsertUserRecord).mockResolvedValue(false);
    await upsertUser('1', 'Alice');
    expect(invalidateCustomCommandLookupCache).not.toHaveBeenCalled();
  });

  it('propagates errors from upsertUserRecord without calling invalidate', async () => {
    vi.mocked(upsertUserRecord).mockRejectedValue(new Error('DB error'));
    await expect(upsertUser('1', 'Alice', 'alice')).rejects.toThrow('DB error');
    expect(invalidateCustomCommandLookupCache).not.toHaveBeenCalled();
  });
});

// ─── deleteUnlinkedUser ───────────────────────────────────────────────────────

describe('deleteUnlinkedUser', () => {
  it('returns the record-layer result and invalidates the custom-command cache', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockResolvedValue(true);
    await expect(deleteUnlinkedUser('1')).resolves.toBe(true);
    expect(deleteUnlinkedUserRecord).toHaveBeenCalledWith('1');
    expect(invalidateCustomCommandLookupCache).toHaveBeenCalledOnce();
  });

  it('passes through false when the row was not deleted', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockResolvedValue(false);
    await expect(deleteUnlinkedUser('1')).resolves.toBe(false);
  });

  it('propagates errors without invalidating', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockRejectedValue(new Error('DB error'));
    await expect(deleteUnlinkedUser('1')).rejects.toThrow('DB error');
    expect(invalidateCustomCommandLookupCache).not.toHaveBeenCalled();
  });
});

// ─── updateTwitchBotEnabled ───────────────────────────────────────────────────

describe('updateTwitchBotEnabled', () => {
  it('always calls invalidateCustomCommandLookupCache on success', async () => {
    await updateTwitchBotEnabled('1', true);
    expect(invalidateCustomCommandLookupCache).toHaveBeenCalledOnce();
  });

  it('also calls invalidate when disabling', async () => {
    await updateTwitchBotEnabled('1', false);
    expect(invalidateCustomCommandLookupCache).toHaveBeenCalledOnce();
  });

  it('propagates errors from setTwitchBotEnabledRecord', async () => {
    vi.mocked(setTwitchBotEnabledRecord).mockRejectedValue(new Error('DB error'));
    await expect(updateTwitchBotEnabled('1', true)).rejects.toThrow('DB error');
    expect(invalidateCustomCommandLookupCache).not.toHaveBeenCalled();
  });
});

describe('advanced command cache invalidation', () => {
  it('invalidates the advanced command cache alongside the custom command cache on a Twitch name change', async () => {
    vi.mocked(upsertUserRecord).mockResolvedValue(true);
    await upsertUser('1', 'Alice', 'alice_chan');
    expect(invalidateAdvancedCommandLookupCache).toHaveBeenCalledOnce();
  });

  it('does not invalidate the advanced command cache when the Twitch name is untouched', async () => {
    await upsertUser('1', 'Alice');
    expect(invalidateAdvancedCommandLookupCache).not.toHaveBeenCalled();
  });

  it('invalidates the advanced command cache when the Twitch bot is toggled or a user deleted', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockResolvedValue(true);
    await updateTwitchBotEnabled('1', true);
    await deleteUnlinkedUser('1');
    expect(invalidateAdvancedCommandLookupCache).toHaveBeenCalledTimes(2);
  });
});

describe('timer command cache invalidation', () => {
  it('invalidates the timer command cache on a Twitch name change, including a Twitch unlink (null)', async () => {
    vi.mocked(upsertUserRecord).mockResolvedValue(true);
    await upsertUser('1', 'Alice', 'alice_chan');
    await upsertUser('1', 'Alice', null);
    expect(invalidateTimerCommandCache).toHaveBeenCalledTimes(2);
  });

  it('does not invalidate the timer command cache when the Twitch name is untouched', async () => {
    await upsertUser('1', 'Alice');
    expect(invalidateTimerCommandCache).not.toHaveBeenCalled();
  });

  it('invalidates the timer command cache when the Twitch bot is toggled or a user deleted', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockResolvedValue(true);
    await updateTwitchBotEnabled('1', false);
    await deleteUnlinkedUser('1');
    expect(invalidateTimerCommandCache).toHaveBeenCalledTimes(2);
  });

  it('does not invalidate the timer command cache when disabling the Twitch bot fails', async () => {
    vi.mocked(setTwitchBotEnabledRecord).mockRejectedValue(new Error('DB error'));
    await expect(updateTwitchBotEnabled('1', false)).rejects.toThrow('DB error');
    expect(invalidateTimerCommandCache).not.toHaveBeenCalled();
  });
});

// ─── guild-info notifications ───────────────────────────────────────────────────

describe('guild-info notifications (a user can belong to several guilds, so these name no guild)', () => {
  it('upsertUser notifies every guild when a twitchName was provided, and not when it was omitted', async () => {
    vi.mocked(upsertUserRecord).mockResolvedValue(true);
    await upsertUser('1', 'Alice', 'alice_chan');
    expect(notifyGuildInfoChanged).toHaveBeenCalledExactlyOnceWith(null);

    vi.clearAllMocks();
    vi.mocked(upsertUserRecord).mockResolvedValue(false);
    await upsertUser('1', 'Alice');
    expect(notifyGuildInfoChanged).not.toHaveBeenCalled();
  });

  it('upsertUser does not notify when the write fails', async () => {
    vi.mocked(upsertUserRecord).mockRejectedValue(new Error('DB error'));
    await expect(upsertUser('1', 'Alice', 'alice')).rejects.toThrow('DB error');
    expect(notifyGuildInfoChanged).not.toHaveBeenCalled();
  });

  it('updateTwitchBotEnabled notifies every guild after the write, and not when it fails', async () => {
    await updateTwitchBotEnabled('1', true);
    expect(notifyGuildInfoChanged).toHaveBeenCalledExactlyOnceWith(null);

    vi.clearAllMocks();
    vi.mocked(setTwitchBotEnabledRecord).mockRejectedValue(new Error('DB error'));
    await expect(updateTwitchBotEnabled('1', false)).rejects.toThrow('DB error');
    expect(notifyGuildInfoChanged).not.toHaveBeenCalled();
  });

  it('deleteUnlinkedUser does not notify: the user has no membership, so no guild\'s members change', async () => {
    vi.mocked(deleteUnlinkedUserRecord).mockResolvedValue(true);
    await deleteUnlinkedUser('1');
    expect(notifyGuildInfoChanged).not.toHaveBeenCalled();
  });
});
