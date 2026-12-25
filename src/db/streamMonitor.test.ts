import { describe, it, expect, vi, beforeEach } from 'vitest';

// `withTransaction` is reimplemented here (rather than via `importOriginal`) so this
// test doesn't pull in pool.ts's real `../shared/config` import chain, which throws
// in a test environment with no DISCORD_TOKEN etc. set. The logic mirrors pool.ts's
// real implementation exactly, driven by the same mocked `getPool()`.
vi.mock('./pool', () => {
  const getPool = vi.fn();
  return {
    getPool,
    withTransaction: async (work: (conn: unknown) => Promise<unknown>) => {
      const conn = await getPool().getConnection();
      try {
        await conn.beginTransaction();
        const result = await work(conn);
        await conn.commit();
        return result;
      } catch (err) {
        await conn.rollback().catch(() => {});
        throw err;
      } finally {
        conn.release();
      }
    },
  };
});
vi.mock('mysql2/promise', () => ({ default: {} }));

import { getPool } from './pool';
import {
  getStreamGroupsForGuild,
  addStreamGroup,
  updateStreamGroup,
  getStreamersForGuild,
  getAllStreamersWithGroups,
  getAllStreamerIds,
  addStreamer,
  removeStreamer,
  moveStreamerToGroup,
  removeStreamGroupAndStreamers,
  setStreamerLive,
  clearStreamerLive,
} from './streamMonitor';
import { makeMockConnection, makeMockPool } from '../test-utils/mockMysqlPool';

const GUILD_ID = 'guild-1';

/** Builds a fake mysql pool whose `execute`/`query` resolve to the given rows. */
function makePool(rows: unknown[] = []) {
  return makeMockPool({ rows });
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ─── getStreamGroupsForGuild ───────────────────────────────────────────────────

describe('getStreamGroupsForGuild', () => {
  it('returns empty array when no rows', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getStreamGroupsForGuild(GUILD_ID)).toEqual([]);
  });

  it('scopes the query to guildId', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getStreamGroupsForGuild(GUILD_ID);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('guild_id = ?');
    expect(params).toEqual([GUILD_ID]);
  });

  it('maps multi_twitch as numeric 1 → true and coerces guild_id to string', async () => {
    const row = { id: 1, guild_id: 1n, name: 'G', discord_channel: '123', live_message: 'live', new_game_message: 'game', multi_twitch: 1, delete_old_posts: 0 };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [group] = await getStreamGroupsForGuild(GUILD_ID);
    expect(group!.multi_twitch).toBe(true);
    expect(group!.delete_old_posts).toBe(false);
    expect(group!.guild_id).toBe('1');
  });

  it('maps multi_twitch as Buffer 0x01 → true', async () => {
    const row = { id: 1, guild_id: GUILD_ID, name: 'G', discord_channel: '123', live_message: 'l', new_game_message: 'g', multi_twitch: Buffer.from([1]), delete_old_posts: Buffer.from([0]) };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [group] = await getStreamGroupsForGuild(GUILD_ID);
    expect(group!.multi_twitch).toBe(true);
    expect(group!.delete_old_posts).toBe(false);
  });

  it('coerces discord_channel to string', async () => {
    const row = { id: 1, guild_id: GUILD_ID, name: 'G', discord_channel: 99999n, live_message: 'l', new_game_message: 'g', multi_twitch: 0, delete_old_posts: 0 };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [group] = await getStreamGroupsForGuild(GUILD_ID);
    expect(group!.discord_channel).toBe('99999');
  });

  it('maps multiple rows', async () => {
    const rows = [
      { id: 1, guild_id: GUILD_ID, name: 'A', discord_channel: '1', live_message: '', new_game_message: '', multi_twitch: 0, delete_old_posts: 0 },
      { id: 2, guild_id: GUILD_ID, name: 'B', discord_channel: '2', live_message: '', new_game_message: '', multi_twitch: 1, delete_old_posts: 1 },
    ];
    vi.mocked(getPool).mockReturnValue(makePool(rows) as any);
    const result = await getStreamGroupsForGuild(GUILD_ID);
    expect(result).toHaveLength(2);
    expect(result[1]!.id).toBe(2);
    expect(result[1]!.multi_twitch).toBe(true);
  });
});

// ─── addStreamGroup ───────────────────────────────────────────────────────────

describe('addStreamGroup', () => {
  it('includes guildId as the first INSERT param', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await addStreamGroup({ guildId: GUILD_ID, name: 'G', discordChannel: '123', liveMessage: 'l', newGameMessage: 'g', multiTwitch: true, deleteOldPosts: false });
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params[0]).toBe(GUILD_ID);
    expect(params).toContain(1);  // multiTwitch
    expect(params).toContain(0);  // deleteOldPosts
  });

  it('includes all fields in the INSERT params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await addStreamGroup({ guildId: GUILD_ID, name: 'MyGroup', discordChannel: 'chan1', liveMessage: 'is live', newGameMessage: 'new game', multiTwitch: false, deleteOldPosts: true });
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params).toContain('MyGroup');
    expect(params).toContain('chan1');
    expect(params).toContain('is live');
    expect(params).toContain('new game');
  });

  // Regression coverage: stream_group has no unique constraint on (guild_id, name), so a
  // retried/double-submitted "add group" request must be guarded at the application layer
  // instead. The INSERT...SELECT...WHERE NOT EXISTS form runs as one statement so a concurrent
  // duplicate can't race between a separate existence check and a separate insert.
  it('uses an INSERT...SELECT...WHERE NOT EXISTS guarded on guild_id and name', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    await addStreamGroup({ guildId: GUILD_ID, name: 'MyGroup', discordChannel: 'chan1', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('WHERE NOT EXISTS');
    expect(sql).toContain('guild_id = ?');
    expect(sql).toContain('AND name = ?');
    // The guard params (guildId, name) must be the last two bound values, after the SELECT list.
    expect(params.slice(-2)).toEqual([GUILD_ID, 'MyGroup']);
  });

  it('returns true when a row was inserted', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await addStreamGroup({ guildId: GUILD_ID, name: 'MyGroup', discordChannel: 'chan1', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    expect(result).toBe(true);
  });

  it('returns false without inserting when a group with that name already exists for the guild', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await addStreamGroup({ guildId: GUILD_ID, name: 'MyGroup', discordChannel: 'chan1', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    expect(result).toBe(false);
  });

  // Forward-compatible defense-in-depth: harmless today (no such constraint exists yet), but
  // if one is ever added, a duplicate-key error from a race the WHERE NOT EXISTS guard didn't
  // catch (e.g. under READ COMMITTED, see the function's own doc comment) should read as
  // "already exists" rather than propagate as an unhandled DB error.
  it('returns false instead of throwing when the insert rejects with ER_DUP_ENTRY', async () => {
    const dupError = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
    const pool = { execute: vi.fn().mockRejectedValue(dupError) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await addStreamGroup({ guildId: GUILD_ID, name: 'MyGroup', discordChannel: 'chan1', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    expect(result).toBe(false);
  });

  it('rethrows a non-duplicate-key error', async () => {
    const pool = { execute: vi.fn().mockRejectedValue(new Error('connection lost')) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(addStreamGroup({ guildId: GUILD_ID, name: 'MyGroup', discordChannel: 'chan1', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false }))
      .rejects.toThrow('connection lost');
  });
});

// ─── updateStreamGroup ────────────────────────────────────────────────────────

describe('updateStreamGroup', () => {
  it('includes the id and guildId as the last WHERE params', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    await updateStreamGroup({ id: 42, guildId: GUILD_ID, name: 'G', discordChannel: 'c', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params[params.length - 2]).toBe(42);
    expect(params[params.length - 1]).toBe(GUILD_ID);
  });

  it('uses UPDATE and scopes the WHERE to guild_id', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    await updateStreamGroup({ id: 1, guildId: GUILD_ID, name: 'G', discordChannel: 'c', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    const sql = (pool.execute.mock.calls[0]![0] as string).toLowerCase();
    expect(sql).toContain('update');
    expect(sql).toContain('guild_id=?');
  });

  it('returns true when a row was updated', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await updateStreamGroup({ id: 1, guildId: GUILD_ID, name: 'G', discordChannel: 'c', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    expect(result).toBe(true);
  });

  it('returns false when the group did not belong to guildId (no row updated)', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await updateStreamGroup({ id: 1, guildId: GUILD_ID, name: 'G', discordChannel: 'c', liveMessage: 'l', newGameMessage: 'g', multiTwitch: false, deleteOldPosts: false });
    expect(result).toBe(false);
  });
});

// ─── removeStreamGroupAndStreamers ────────────────────────────────────────────

/** Pool mock whose getConnection() returns a fake transactional connection. */
function makeTransactionalPool(streamerAffectedRows: number, groupAffectedRows: number) {
  const connection = makeMockConnection({
    execute: vi.fn()
      .mockResolvedValueOnce([[{ id: 4 }], []])
      .mockResolvedValueOnce([{ affectedRows: streamerAffectedRows }, []])
      .mockResolvedValueOnce([{ affectedRows: groupAffectedRows }, []]),
  });
  return makeMockPool({ connection });
}

describe('removeStreamGroupAndStreamers', () => {
  it('removes nothing when the group has a member the caller did not list', async () => {
    const pool = makeTransactionalPool(2, 1);
    vi.mocked(getPool).mockReturnValue(pool as any);

    expect(await removeStreamGroupAndStreamers(7, GUILD_ID, [9])).toBe(false);
    expect(pool._conn.execute).toHaveBeenCalledOnce();
  });

  it('deletes streamers then the group within a single transaction, returning true when the group was deleted', async () => {
    const pool = makeTransactionalPool(3, 1);
    vi.mocked(getPool).mockReturnValue(pool as any);

    const result = await removeStreamGroupAndStreamers(7, GUILD_ID, [4]);

    expect(pool._conn.beginTransaction).toHaveBeenCalledOnce();
    expect(pool._conn.execute).toHaveBeenCalledTimes(3);
    const [streamerSql, streamerParams] = pool._conn.execute.mock.calls[1] as [string, unknown[]];
    expect(streamerSql.toLowerCase()).toContain('delete');
    expect(streamerParams).toEqual([7, GUILD_ID]);
    const [groupSql, groupParams] = pool._conn.execute.mock.calls[2] as [string, unknown[]];
    expect(groupSql.toLowerCase()).toContain('delete');
    expect(groupParams).toEqual([7, GUILD_ID]);
    expect(pool._conn.commit).toHaveBeenCalledOnce();
    expect(pool._conn.release).toHaveBeenCalledOnce();
    expect(result).toBe(true);
  });

  it('returns false and still commits when the group did not belong to guildId (no row deleted)', async () => {
    const pool = makeTransactionalPool(0, 0);
    vi.mocked(getPool).mockReturnValue(pool as any);

    const result = await removeStreamGroupAndStreamers(7, GUILD_ID, [4]);

    expect(pool._conn.commit).toHaveBeenCalledOnce();
    expect(result).toBe(false);
  });

  it('rolls back and releases the connection when a delete throws', async () => {
    const conn = makeMockConnection({ execute: vi.fn().mockRejectedValue(new Error('DB down')) });
    vi.mocked(getPool).mockReturnValue({ getConnection: vi.fn().mockResolvedValue(conn) } as any);

    await expect(removeStreamGroupAndStreamers(7, GUILD_ID, [4])).rejects.toThrow('DB down');
    expect(conn.rollback).toHaveBeenCalledOnce();
    expect(conn.commit).not.toHaveBeenCalled();
    expect(conn.release).toHaveBeenCalledOnce();
  });
});

// ─── getStreamersForGuild ──────────────────────────────────────────────────────

describe('getAllStreamerIds', () => {
  it('selects every streamer row\'s id and discord_id, coercing discord_id to string', async () => {
    const pool = makePool([{ id: 1, discord_id: 123n }, { id: 2, discord_id: '456' }]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await getAllStreamerIds()).toEqual([{ id: 1, discordId: '123' }, { id: 2, discordId: '456' }]);
    const [sql] = pool.execute.mock.calls[0] as [string];
    expect(sql).toBe('SELECT id, discord_id FROM streamer');
  });
});

describe('getStreamersForGuild', () => {
  it('returns empty array when no rows', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getStreamersForGuild(GUILD_ID)).toEqual([]);
  });

  it('scopes the query to guild_id via the joined stream_group', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getStreamersForGuild(GUILD_ID);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('g.guild_id = ?');
    expect(params).toEqual([GUILD_ID]);
  });

  it('maps rows and coerces discord_id to string', async () => {
    const row = { id: 1, discord_id: 123n, group_id: 5, twitch_name: 'alice', discord_name: 'Alice', group_name: 'Group A' };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getStreamersForGuild(GUILD_ID);
    expect(s!.discord_id).toBe('123');
    expect(s!.twitch_name).toBe('alice');
    expect(s!.group_name).toBe('Group A');
  });

  it('maps null twitch_name and discord_name to null', async () => {
    const row = { id: 2, discord_id: '456', group_id: 1, twitch_name: null, discord_name: null, group_name: 'G' };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getStreamersForGuild(GUILD_ID);
    expect(s!.twitch_name).toBeNull();
    expect(s!.discord_name).toBeNull();
  });
});

// ─── getAllStreamersWithGroups ─────────────────────────────────────────────────

describe('getAllStreamersWithGroups', () => {
  it('returns empty array when no rows', async () => {
    vi.mocked(getPool).mockReturnValue(makePool([]) as any);
    expect(await getAllStreamersWithGroups()).toEqual([]);
  });

  it('is not scoped to any single guild (used by the cross-guild monitor)', async () => {
    const pool = makePool([]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await getAllStreamersWithGroups();
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[] | undefined];
    expect(sql).not.toContain('WHERE');
    expect(params ?? []).toEqual([]);
  });

  it('builds nested group object from flat row, including guild_id', async () => {
    const row = {
      id: 1, discord_id: '111', group_id: 2, twitch_name: 'alice',
      discord_message_id: 'msg1', discord_channel_id: 'chan1', live_game: 'Minecraft',
      guild_id: GUILD_ID, group_name: 'Streamers', discord_channel: 'ch', live_message: 'live', new_game_message: 'newgame',
      multi_twitch: 1, delete_old_posts: 0,
    };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllStreamersWithGroups();
    expect(s!.live_game).toBe('Minecraft');
    expect(s!.discord_message_id).toBe('msg1');
    expect(s!.group.id).toBe(2);
    expect(s!.group.guild_id).toBe(GUILD_ID);
    expect(s!.group.multi_twitch).toBe(true);
    expect(s!.group.delete_old_posts).toBe(false);
  });

  it('coerces discord_channel_id to string when set', async () => {
    const row = {
      id: 1, discord_id: '1', group_id: 1, twitch_name: 'bob',
      discord_message_id: null, discord_channel_id: 99999n, live_game: null,
      guild_id: GUILD_ID, group_name: 'G', discord_channel: 'c', live_message: 'l', new_game_message: 'g',
      multi_twitch: 0, delete_old_posts: 0,
    };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllStreamersWithGroups();
    expect(s!.discord_channel_id).toBe('99999');
  });

  it('maps null discord_channel_id to null', async () => {
    const row = {
      id: 1, discord_id: '1', group_id: 1, twitch_name: 'bob',
      discord_message_id: null, discord_channel_id: null, live_game: null,
      guild_id: GUILD_ID, group_name: 'G', discord_channel: 'c', live_message: 'l', new_game_message: 'g',
      multi_twitch: 0, delete_old_posts: 0,
    };
    vi.mocked(getPool).mockReturnValue(makePool([row]) as any);
    const [s] = await getAllStreamersWithGroups();
    expect(s!.discord_channel_id).toBeNull();
  });
});

// ─── addStreamer / removeStreamer ─────────────────────────────────────────────

describe('addStreamer', () => {
  it('inserts atomically via INSERT...SELECT scoped to groupId and guildId', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    await addStreamer('user1', 3, GUILD_ID);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO streamer');
    expect(sql).toContain('SELECT');
    expect(params).toEqual(['user1', 3, 3, GUILD_ID]);
  });

  it('throws when the group does not belong to guildId (no row inserted)', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(addStreamer('user1', 3, GUILD_ID)).rejects.toThrow('does not belong to guild');
  });
});

describe('moveStreamerToGroup (#1008)', () => {
  it('updates only group_id, requiring both the current and the target group to be in guildId', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await moveStreamerToGroup(5, 9, GUILD_ID)).toBe(true);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/^UPDATE streamer s/);
    expect(sql).toContain('SET s.group_id = dest.id');
    expect(sql).toContain('cur.guild_id = ?');
    expect(sql).toContain('dest.guild_id = ?');
    expect(sql).not.toMatch(/DELETE/);
    expect(params).toEqual([9, 5, GUILD_ID, GUILD_ID]);
  });

  it('returns false when the streamer or the target group is outside guildId', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await moveStreamerToGroup(5, 9, GUILD_ID)).toBe(false);
  });
});

describe('removeStreamer', () => {
  it('deletes by id, scoped to guildId via the joined group, returning true when deleted', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 1 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    const result = await removeStreamer(5, GUILD_ID);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([5, GUILD_ID]);
    expect(sql).toContain('g.guild_id = ?');
    expect(result).toBe(true);
  });

  it('returns false when the streamer\'s group did not belong to guildId', async () => {
    const pool = { execute: vi.fn().mockResolvedValue([{ affectedRows: 0 }, []]) };
    vi.mocked(getPool).mockReturnValue(pool as any);
    expect(await removeStreamer(5, GUILD_ID)).toBe(false);
  });
});

// ─── setStreamerLive / clearStreamerLive ──────────────────────────────────────

describe('setStreamerLive', () => {
  it('updates with messageId, channelId, game, and id', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await setStreamerLive(1, 'msg42', 'chan99', 'Fortnite');
    const params: unknown[] = pool.execute.mock.calls[0]![1];
    expect(params).toContain('msg42');
    expect(params).toContain('chan99');
    expect(params).toContain('Fortnite');
    expect(params).toContain(1);
  });

  it.each([[1, true], [0, false]])('reports whether the row is still there (%i matched)', async (affectedRows, expected) => {
    const pool = makePool();
    pool.execute.mockResolvedValue([{ affectedRows }]);
    vi.mocked(getPool).mockReturnValue(pool as any);
    await expect(setStreamerLive(1, 'msg42', 'chan99', 'Fortnite')).resolves.toBe(expected);
  });
});

describe('clearStreamerLive', () => {
  it('executes UPDATE guarded on the expected message id, with id and expected message id as params', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await clearStreamerLive(7, 'msg42');
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql.toLowerCase()).toContain('update');
    expect(sql).toContain('discord_message_id=?');
    expect(params).toEqual([7, 'msg42']);
  });

  it('guards on discord_message_id IS NULL when expectedMessageId is null', async () => {
    const pool = makePool();
    vi.mocked(getPool).mockReturnValue(pool as any);
    await clearStreamerLive(7, null);
    const [sql, params] = pool.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('discord_message_id IS NULL');
    expect(params).toEqual([7]);
  });
});
