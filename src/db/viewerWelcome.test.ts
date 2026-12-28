import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn(), withTransaction: vi.fn() }));
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool, withTransaction } from './pool';
import {
  saveRedeemedViewerWelcome, listViewerWelcomes, updateViewerWelcomeMessage, deleteViewerWelcome,
  claimViewerWelcome, isViewerWelcomeUsed, releaseViewerWelcome, markWelcomeRewardShown, markWelcomeRewardHidden, markWelcomeRewardLive, listLiveWelcomeRewards, adoptViewerWelcomeAccount, listEnabledViewerWelcomeKeys, getViewerWelcomeSettings, enableViewerWelcomes, disableViewerWelcomes,
} from './viewerWelcome';
import { makeMockPool, type MockPool } from '../test-utils/mockMysqlPool';

let pool: MockPool;

beforeEach(() => {
  vi.clearAllMocks();
  pool = makeMockPool();
  vi.mocked(getPool).mockReturnValue(pool as never);
});

/** The redemption stored by the save tests. */
const REDEEMED = { twitchUserId: '42', twitchLogin: 'v', displayName: 'V', message: 'hi', redeemedAt: new Date(0) };

/**
 * Makes the next transaction read `rows` as the locked streamer row.
 * @param rows - The rows the lock returns.
 * @returns The transaction connection's `execute` mock.
 */
function lockedRow(rows: unknown[]) {
  const execute = vi.fn().mockResolvedValue([rows, []]);
  vi.mocked(withTransaction).mockImplementation((work) => work({ execute } as never));
  return execute;
}

describe('saveRedeemedViewerWelcome', () => {
  it.each([
    [[]],
    [[{ twitch_user_id: 'other', welcome_twitch_user_id: 'acct' }]],
    [[{ twitch_user_id: null, welcome_twitch_user_id: 'other' }]],
  ])('stores nothing once the channel is no longer the streamer\'s: %j', async (rows) => {
    const execute = lockedRow(rows);
    await expect(saveRedeemedViewerWelcome(5, REDEEMED, 'acct')).resolves.toBe(false);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('upserts, assigning set_redeemed_at last so every condition reads the old value', async () => {
    const execute = lockedRow([{ twitch_user_id: 'acct', welcome_twitch_user_id: 'acct' }]);
    await expect(saveRedeemedViewerWelcome(5, REDEEMED, 'acct')).resolves.toBe(true);
    expect(execute.mock.calls[0]![0]).toContain('FOR SHARE');
    const [sql, params] = execute.mock.calls[1]! as [string, unknown[]];
    expect(sql.lastIndexOf('set_redeemed_at_ms =')).toBeGreaterThan(sql.indexOf('updated_at = IF'));
    // A bare column beside the new_row alias is ambiguous to MySQL, which a mocked pool can't show.
    const updates = sql.slice(sql.indexOf('ON DUPLICATE KEY UPDATE') + 'ON DUPLICATE KEY UPDATE'.length);
    expect(updates.replace(/^\s*\w+ =/gm, '')).not.toMatch(/(?<![.\w])(twitch_login|display_name|message|updated_by|updated_at|set_redeemed_at_ms)\b/);
    expect(params).toEqual([5, '42', 'v', 'V', 'hi', 0]);
  });
});

describe('listViewerWelcomes', () => {
  it('maps the rows of one streamer', async () => {
    const updatedAt = new Date(0);
    pool.execute.mockResolvedValue([[{ twitch_user_id: '42', twitch_login: 'v', display_name: 'V', message: 'hi', updated_by: 'viewer', updated_at: updatedAt }], []]);
    await expect(listViewerWelcomes(5, 10, 20)).resolves.toEqual([
      { twitchUserId: '42', twitchLogin: 'v', displayName: 'V', message: 'hi', updatedBy: 'viewer', updatedAt },
    ]);
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('LIMIT 10 OFFSET 20'), [5]);
  });
});

describe('streamer edits', () => {
  it.each([[1, true], [0, false]])('report whether a row of that streamer changed (%i)', async (affectedRows, changed) => {
    pool.execute.mockResolvedValue([{ affectedRows }, []]);
    await expect(updateViewerWelcomeMessage(5, '42', 'new', 'old')).resolves.toBe(changed);
    await expect(deleteViewerWelcome(5, '42', 'old')).resolves.toBe(changed);
    expect(pool.execute.mock.calls[0]![1]).toEqual(['new', 5, '42', 'old']);
    expect(pool.execute.mock.calls[1]![1]).toEqual([5, '42', 'old']);
  });
});

describe('adoptViewerWelcomeAccount', () => {
  /**
   * Runs the adoption against a streamer row holding `stored`.
   * @param stored - The account the welcomes belong to, or undefined for no such streamer.
   * @param token - The account the row's token belongs to.
   * @returns The result and the statements run.
   */
  async function adopt(stored: string | null | undefined, token: string | null = 'new') {
    const execute = vi.fn().mockResolvedValue([stored === undefined ? [] : [{ twitch_user_id: token, welcome_twitch_user_id: stored, welcome_reward_id: 'rwd', welcome_enabled: 1 }], []]);
    vi.mocked(withTransaction).mockImplementation((work) => work({ execute } as never));
    const retired = await adoptViewerWelcomeAccount(5, 'new');
    return { retired, statements: execute.mock.calls.map((c) => String(c[0]).split(' ').slice(0, 2).join(' ')) };
  }

  it('deletes another account\'s welcomes and switches them off', async () => {
    await expect(adopt('old')).resolves.toEqual({
      retired: true,
      statements: ['SELECT twitch_user_id,', 'DELETE FROM', 'INSERT INTO', 'UPDATE streamer', 'UPDATE redemption_handled', 'UPDATE streamer'],
    });
  });

  it('only records the first account connected', async () => {
    await expect(adopt(null)).resolves.toEqual({ retired: false, statements: ['SELECT twitch_user_id,', 'UPDATE streamer'] });
  });

  it.each(['other', null])('retires nothing once the token is no longer that account\'s (%s)', async (token) => {
    await expect(adopt('old', token)).resolves.toEqual({ retired: false, statements: ['SELECT twitch_user_id,'] });
  });

  it.each(['new', undefined])('changes nothing for the same account or an unknown streamer (%s)', async (stored) => {
    await expect(adopt(stored)).resolves.toEqual({ retired: false, statements: ['SELECT twitch_user_id,'] });
  });
});

describe('claimViewerWelcome', () => {
  const stream = new Date('2026-01-01T10:00:00.750Z');

  /** The transaction's connection, apart from the pool so a query outside the transaction shows. */
  let conn: MockPool;
  beforeEach(() => {
    conn = makeMockPool();
    vi.mocked(withTransaction).mockImplementation((work) => work(conn as never));
  });

  it('claims and reads in one transaction, comparing the start time in whole seconds', async () => {
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]).mockResolvedValueOnce([[{ message: 'hi' }], []]);
    await expect(claimViewerWelcome(5, '42', stream, 'acct')).resolves.toEqual({ message: 'hi', token: expect.any(String) });
    const whole = new Date('2026-01-01T10:00:00.000Z');
    expect(conn.execute.mock.calls[0]![0]).toContain('s.welcome_enabled = 1');
    expect(conn.execute.mock.calls[0]![1]).toEqual([whole, expect.any(String), 5, '42', whole, 'acct']);
    expect(pool.execute).not.toHaveBeenCalled();
  });

  it('returns null without reading the message when the claim is refused', async () => {
    conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    await expect(claimViewerWelcome(5, '42', stream, 'acct')).resolves.toBeNull();
    expect(conn.execute).toHaveBeenCalledOnce();
  });

  it('rejects inside the transaction when the read fails, so the claim rolls back', async () => {
    conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]).mockRejectedValueOnce(new Error('lost'));
    await expect(claimViewerWelcome(5, '42', stream, 'acct')).rejects.toThrow('lost');
  });
});

describe('isViewerWelcomeUsed', () => {
  it.each([[[{ 1: 1 }], true], [[], false]])('reports whether a row matches the whole-second start: %j', async (rows, used) => {
    pool.execute.mockResolvedValue([rows, []]);
    await expect(isViewerWelcomeUsed(5, '42', new Date('2026-01-01T10:00:00.750Z'))).resolves.toBe(used);
    expect(pool.execute.mock.calls[0]![1]).toEqual([5, '42', new Date('2026-01-01T10:00:00.000Z')]);
  });
});

describe('cache keys and settings', () => {
  it('lists only the keys of streamers with welcomes on', async () => {
    pool.execute.mockResolvedValue([[{ streamer_id: 5, twitch_user_id: '42' }], []]);
    await expect(listEnabledViewerWelcomeKeys()).resolves.toEqual([{ streamerId: 5, twitchUserId: '42' }]);
    expect(pool.execute.mock.calls[0]![0]).toContain('welcome_enabled = 1');
  });

  it.each([
    [[{ welcome_enabled: 1, welcome_reward_id: 'r', twitch_user_id: 'acct', welcome_twitch_user_id: null }], { enabled: true, rewardId: 'r', connectedAccountId: 'acct', ownsWelcomes: false, welcomeAccountId: null }],
    [[{ welcome_enabled: 0, welcome_reward_id: null, twitch_user_id: null, welcome_twitch_user_id: null }], { enabled: false, rewardId: null, connectedAccountId: null, ownsWelcomes: true, welcomeAccountId: null }],
    [[], null],
  ])('reads the settings from %j', async (rows, expected) => {
    pool.execute.mockResolvedValue([rows, []]);
    await expect(getViewerWelcomeSettings(5)).resolves.toEqual(expected);
  });

  it.each([[1, true], [0, false]])('switches on only for the account that owns the welcomes (%i row)', async (affectedRows, enabled) => {
    const execute = vi.fn().mockResolvedValue([{ affectedRows }, []]);
    vi.mocked(withTransaction).mockImplementation((work) => work({ execute } as never));
    await expect(enableViewerWelcomes(5, 'r', 'acct')).resolves.toBe(enabled);
    expect(execute).toHaveBeenCalledWith(expect.stringContaining('AND welcome_twitch_user_id = ?'), ['r', 5, 'acct', 'acct']);
    // The reward is remembered only once it is stored on the streamer.
    const remembered = execute.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO welcome_reward_account'));
    expect(remembered.map((c) => c[1])).toEqual(enabled ? [[5, 'acct', 'r', 0]] : []);
  });

  it('switches off and leaves the reward ID alone', async () => {
    pool.execute.mockResolvedValue([{}, []]);
    await disableViewerWelcomes(5);
    expect(pool.execute).toHaveBeenCalledWith('UPDATE streamer SET welcome_enabled = 0 WHERE id = ?', [5]);
  });
});

describe('welcome reward records', () => {
  it.each([[1, true], [0, false]])('marks a reward shown only when the switch and account still match (%i row)', async (affectedRows, marked) => {
    pool.execute.mockResolvedValue([{ affectedRows }, []]);
    await expect(markWelcomeRewardShown(5, 'acct', 'r')).resolves.toBe(marked);
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('SET a.maybe_live = 1'), [5, 'acct', 'r']);
  });

  it('marks one hidden on that streamer\'s account and reward only', async () => {
    pool.execute.mockResolvedValue([{}, []]);
    await markWelcomeRewardHidden(5, 'acct', 'r');
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('SET maybe_live = 0'), [5, 'acct', 'r']);
  });

  it('marks one live on that streamer\'s account and reward only', async () => {
    pool.execute.mockResolvedValue([{}, []]);
    await markWelcomeRewardLive(5, 'acct', 'r');
    expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('SET maybe_live = 1'), [5, 'acct', 'r']);
  });

  it('lists the rewards that may still be live', async () => {
    pool.execute.mockResolvedValue([[{ twitch_user_id: 'acct', reward_id: 'r' }], []]);
    await expect(listLiveWelcomeRewards(5)).resolves.toEqual([{ accountId: 'acct', rewardId: 'r' }]);
  });
});

describe('releaseViewerWelcome', () => {
  it.each([[1, true], [0, false]])('moves the claim back to just before the stream, only where it still holds this claim (%i row)', async (affectedRows, given) => {
    pool.execute.mockResolvedValue([{ affectedRows }, []]);
    await expect(releaseViewerWelcome(5, '42', new Date('2026-01-01T10:00:00.750Z'), 'tok')).resolves.toBe(given);
    expect(pool.execute.mock.calls[0]![1]).toEqual([new Date('2026-01-01T09:59:59.000Z'), 5, '42', 'tok']);
  });
});
