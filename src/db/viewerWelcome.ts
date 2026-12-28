// Custom welcome messages (#1513): the message each viewer set with channel points
// (`viewer_welcome_message`), the streamer's switch and reward (`streamer.welcome_*`) and each account's reward
// (`welcome_reward_account`). A pure DB layer:
// the viewer-id cache is invalidated by the wrappers in viewerWelcomeWrites.ts.
import { randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { fromBit } from './utils';

/** Who last changed a stored welcome message. */
export type ViewerWelcomeEditor = 'viewer' | 'streamer';

/** One viewer's stored welcome message. */
export interface ViewerWelcome {
  twitchUserId: string;
  twitchLogin: string;
  displayName: string;
  message: string;
  updatedBy: ViewerWelcomeEditor;
  updatedAt: Date;
}

/** A welcome message as a channel point redemption sets it. */
export interface RedeemedViewerWelcome {
  twitchUserId: string;
  twitchLogin: string;
  displayName: string;
  message: string;
  /** When the viewer redeemed the reward. */
  redeemedAt: Date;
}

/** A streamer's welcome message settings. */
export interface ViewerWelcomeSettings {
  enabled: boolean;
  /** Twitch reward UUID of the welcome reward, or null when none has been created. */
  rewardId: string | null;
}

/** A streamer's settings as a redemption is assessed against them. */
export interface ViewerWelcomeState extends ViewerWelcomeSettings {
  /** Twitch user ID of the connected account, or null while disconnected. */
  connectedAccountId: string | null;
  /** False while the connected account hasn't taken the welcomes over yet, so none can be stored or posted. */
  ownsWelcomes: boolean;
  /** Twitch user ID of the account the welcomes and reward belong to, kept through a disconnect. */
  welcomeAccountId: string | null;
}

/** A welcome reward the bot showed and hasn't confirmed hiding. */
export interface LiveWelcomeReward {
  /** Twitch user ID of the account the reward is on. */
  accountId: string;
  /** Twitch reward UUID. */
  rewardId: string;
}

/** A claimed welcome: what to post, and the token that gives this claim back. */
export interface ViewerWelcomeClaim {
  message: string;
  token: string;
}

/**
 * Stores the message from a redemption. An existing row changes only when this redemption is newer than the
 * one that set it, so a redemption replayed or delivered out of order never brings back an older message.
 * When the viewer was last welcomed is kept. The streamer row stays locked while storing, so a change of
 * account can't retire welcomes in between and leave this one behind.
 * @param streamerId - The streamer's `streamer.id`.
 * @param welcome - The viewer, their message and when they redeemed it.
 * @param accountId - Twitch user ID of the channel it was redeemed in.
 * @returns False when the streamer has since moved to another account, so nothing was stored.
 */
export async function saveRedeemedViewerWelcome(streamerId: number, welcome: RedeemedViewerWelcome, accountId: string): Promise<boolean> {
  // With the new_row alias a bare column name is ambiguous, so old values are read through the table name.
  // MySQL applies the assignments left to right, so set_redeemed_at_ms must stay last: every condition reads the old value.
  const newer = 'new_row.set_redeemed_at_ms > viewer_welcome_message.set_redeemed_at_ms';
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT twitch_user_id, welcome_twitch_user_id FROM streamer WHERE id = ? FOR SHARE',
      [streamerId],
    );
    const row = rows[0];
    if (!row || [row.twitch_user_id, row.welcome_twitch_user_id].some((id) => id !== null && id !== accountId)) return false;
    await conn.execute(
      `INSERT INTO viewer_welcome_message (streamer_id, twitch_user_id, twitch_login, display_name, message, set_redeemed_at_ms)
     VALUES (?, ?, ?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       twitch_login = IF(${newer}, new_row.twitch_login, viewer_welcome_message.twitch_login),
       display_name = IF(${newer}, new_row.display_name, viewer_welcome_message.display_name),
       message = IF(${newer}, new_row.message, viewer_welcome_message.message),
       updated_by = IF(${newer}, 'viewer', viewer_welcome_message.updated_by),
       updated_at = IF(${newer}, CURRENT_TIMESTAMP, viewer_welcome_message.updated_at),
       set_redeemed_at_ms = GREATEST(viewer_welcome_message.set_redeemed_at_ms, new_row.set_redeemed_at_ms)`,
    [streamerId, welcome.twitchUserId, welcome.twitchLogin, welcome.displayName, welcome.message, welcome.redeemedAt.getTime()],
    );
    return true;
  });
}

/**
 * Lists a page of a streamer's stored welcome messages for the web panel, newest change first.
 * @param streamerId - The streamer's `streamer.id`.
 * @param limit - Most messages to return; a whole number.
 * @param offset - Messages to skip, newest first; a whole number.
 * @returns Each viewer with their message and who changed it last.
 */
export async function listViewerWelcomes(streamerId: number, limit: number, offset: number): Promise<ViewerWelcome[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT twitch_user_id, twitch_login, display_name, message, updated_by, updated_at
     FROM viewer_welcome_message WHERE streamer_id = ? AND message IS NOT NULL ORDER BY updated_at DESC, twitch_user_id
     LIMIT ${Math.trunc(limit)} OFFSET ${Math.trunc(offset)}`,
    [streamerId],
  );
  return rows.map((r) => ({
    twitchUserId: String(r.twitch_user_id),
    twitchLogin: String(r.twitch_login),
    displayName: String(r.display_name),
    message: String(r.message),
    updatedBy: r.updated_by as ViewerWelcomeEditor,
    updatedAt: r.updated_at as Date,
  }));
}

/**
 * Replaces a viewer's message on the streamer's behalf, if it is still the one the streamer was shown.
 * @param streamerId - The streamer's `streamer.id`; another streamer's row is never touched.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param message - The new message, already validated.
 * @param shown - The message being replaced, as the streamer saw it.
 * @returns False when the viewer's message is no longer that one, or there is none.
 */
export async function updateViewerWelcomeMessage(streamerId: number, twitchUserId: string, message: string, shown: string): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE viewer_welcome_message SET message = ?, updated_by = 'streamer', updated_at = CURRENT_TIMESTAMP
     WHERE streamer_id = ? AND twitch_user_id = ? AND message = ? COLLATE utf8mb4_bin`,
    [message, streamerId, twitchUserId, shown],
  );
  return result.affectedRows > 0;
}

/**
 * Removes a viewer's message, if it is still the one the streamer was shown. The row stays with a NULL message, so that replaying the redemption that set
 * it doesn't bring it back, and the viewer's welcome for the current stream stays used up.
 * @param streamerId - The streamer's `streamer.id`; another streamer's row is never touched.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param shown - The message being removed, as the streamer saw it.
 * @returns False when the viewer's message is no longer that one, or there is none.
 */
export async function deleteViewerWelcome(streamerId: number, twitchUserId: string, shown: string): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE viewer_welcome_message SET message = NULL, updated_by = 'streamer', updated_at = CURRENT_TIMESTAMP
     WHERE streamer_id = ? AND twitch_user_id = ? AND message = ? COLLATE utf8mb4_bin`,
    [streamerId, twitchUserId, shown],
  );
  return result.affectedRows > 0;
}

// SQL: the streamer's welcomes belong to the connected account. While an account change hasn't retired them
// yet, nothing is claimed or posted. A disconnected streamer has no account to disagree with.
const WELCOMES_OF_CONNECTED_ACCOUNT = '(s.twitch_user_id IS NULL OR s.twitch_user_id = s.welcome_twitch_user_id)';

/**
 * Reads what a viewer's welcome says right now, to check a claimed one just before it is posted.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @returns The message, or null when there is none, welcomes are off or they belong to another account.
 */
export async function getViewerWelcomeMessage(streamerId: number, twitchUserId: string): Promise<string | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT w.message FROM viewer_welcome_message w JOIN streamer s ON s.id = w.streamer_id
     WHERE w.streamer_id = ? AND w.twitch_user_id = ? AND w.message IS NOT NULL AND s.welcome_enabled = 1
       AND ${WELCOMES_OF_CONNECTED_ACCOUNT}`,
    [streamerId, twitchUserId],
  );
  return rows[0] ? String(rows[0].message) : null;
}

/**
 * Drops the fraction of a stream's start: the column holds whole seconds, so it would never compare equal.
 * @param streamStartedAt - When the stream began.
 * @returns The start as stored.
 */
function wholeSeconds(streamStartedAt: Date): Date {
  return new Date(Math.floor(streamStartedAt.getTime() / 1000) * 1000);
}

/**
 * Reports whether a viewer's welcome for a stream has already been claimed. Once true it stays true for that
 * stream, so it tells a used welcome apart from a claim refused because welcomes were off or the message gone.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param streamStartedAt - When the stream began.
 * @returns True when this stream's welcome, or a later one's, has been claimed.
 */
export async function isViewerWelcomeUsed(streamerId: number, twitchUserId: string, streamStartedAt: Date): Promise<boolean> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT 1 FROM viewer_welcome_message
     WHERE streamer_id = ? AND twitch_user_id = ? AND last_welcomed_stream_started_at >= ?`,
    [streamerId, twitchUserId, wholeSeconds(streamStartedAt)],
  );
  return rows.length > 0;
}

/**
 * Claims the one welcome a viewer gets per stream. The conditional UPDATE lets only one caller win, so a chat
 * message delivered twice can't post two welcomes. Only a later stream than the last one welcomed can claim,
 * so a start time that goes backwards never welcomes twice. The claim and the read share a transaction, so a failed
 * read leaves the welcome unclaimed.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param streamStartedAt - When the current stream began; it identifies the stream.
 * @param channelId - Twitch user ID of the channel the viewer chatted in. Only its own welcomes are claimed, which
 * covers a streamer renamed to a new channel but not yet reconnected.
 * @returns The claim, or null when there is no message, welcomes are off, they belong to another account or this
 * stream's is already claimed.
 */
export async function claimViewerWelcome(
  streamerId: number, twitchUserId: string, streamStartedAt: Date, channelId: string | null,
): Promise<ViewerWelcomeClaim | null> {
  const stream = wholeSeconds(streamStartedAt);
  const token = randomUUID();
  return withTransaction(async (conn) => {
    const [result] = await conn.execute<mysql.ResultSetHeader>(
      `UPDATE viewer_welcome_message SET last_welcomed_stream_started_at = ?, welcome_claim_token = ?
       WHERE streamer_id = ? AND twitch_user_id = ? AND message IS NOT NULL
         AND (last_welcomed_stream_started_at IS NULL OR last_welcomed_stream_started_at < ?)
         AND EXISTS (SELECT 1 FROM streamer s WHERE s.id = viewer_welcome_message.streamer_id AND s.welcome_enabled = 1
           AND s.welcome_twitch_user_id = ? AND ${WELCOMES_OF_CONNECTED_ACCOUNT})`,
      [stream, token, streamerId, twitchUserId, stream, channelId],
    );
    if (result.affectedRows !== 1) return null;
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT message FROM viewer_welcome_message WHERE streamer_id = ? AND twitch_user_id = ?',
      [streamerId, twitchUserId],
    );
    // The UPDATE's row lock is held until commit, so the message it matched is still there.
    return { message: String(rows[0]!.message), token };
  });
}

/**
 * Gives back a claimed welcome that was never posted, so the viewer can still be welcomed this stream. The stored
 * start goes back to just before this one, which still refuses any earlier stream. A claim made since, of this
 * stream or a later one, is left alone, even when the row was deleted and created again in between.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param streamStartedAt - The start the welcome was claimed for.
 * @param token - The claim's token.
 * @returns True when this claim was given back.
 */
export async function releaseViewerWelcome(
  streamerId: number, twitchUserId: string, streamStartedAt: Date, token: string,
): Promise<boolean> {
  const stream = wholeSeconds(streamStartedAt);
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE viewer_welcome_message SET last_welcomed_stream_started_at = ?, welcome_claim_token = NULL
     WHERE streamer_id = ? AND twitch_user_id = ? AND welcome_claim_token = ?`,
    [new Date(stream.getTime() - 1000), streamerId, twitchUserId, token],
  );
  return result.affectedRows > 0;
}

/**
 * Lists every viewer who has a message with a streamer who has welcomes switched on, to fill the cache.
 * @returns One entry per viewer and streamer.
 */
export async function listEnabledViewerWelcomeKeys(): Promise<{ streamerId: number; twitchUserId: string }[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT w.streamer_id, w.twitch_user_id FROM viewer_welcome_message w
     JOIN streamer s ON s.id = w.streamer_id WHERE s.welcome_enabled = 1 AND w.message IS NOT NULL`,
  );
  return rows.map((r) => ({ streamerId: Number(r.streamer_id), twitchUserId: String(r.twitch_user_id) }));
}

/**
 * Reads a streamer's welcome message settings.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns The switch, reward and connected account, or null when no streamer has that ID.
 */
export async function getViewerWelcomeSettings(streamerId: number): Promise<ViewerWelcomeState | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT welcome_enabled, welcome_reward_id, twitch_user_id, welcome_twitch_user_id FROM streamer WHERE id = ?',
    [streamerId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    enabled: fromBit(row.welcome_enabled),
    rewardId: row.welcome_reward_id === null ? null : String(row.welcome_reward_id),
    connectedAccountId: row.twitch_user_id === null ? null : String(row.twitch_user_id),
    ownsWelcomes: row.twitch_user_id === null || row.twitch_user_id === row.welcome_twitch_user_id,
    welcomeAccountId: row.welcome_twitch_user_id === null ? null : String(row.welcome_twitch_user_id),
  };
}

/**
 * Switches welcomes on with their reward, only while the streamer's connected account is the one given and owns
 * the welcomes, so a change of account meanwhile can't bring another channel's reward back. The reward is also
 * remembered as that account's, not yet shown when it is a new one.
 * @param streamerId - The streamer's `streamer.id`.
 * @param rewardId - Twitch reward UUID of the welcome reward, created for that account.
 * @param accountId - Twitch user ID of the account the reward belongs to.
 * @returns False when the streamer is on another account or it hasn't taken the welcomes over, so nothing changed.
 */
export async function enableViewerWelcomes(streamerId: number, rewardId: string, accountId: string): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [result] = await conn.execute<mysql.ResultSetHeader>(
      `UPDATE streamer SET welcome_enabled = 1, welcome_reward_id = ?
       WHERE id = ? AND twitch_user_id = ? AND welcome_twitch_user_id = ?`,
      [rewardId, streamerId, accountId, accountId],
    );
    // Matched rows are counted, so saving the same settings again still reports true.
    if (result.affectedRows === 0) return false;
    await rememberReward(conn, streamerId, { accountId, rewardId }, false);
    return true;
  });
}

/**
 * Records an account's welcome reward. What is known about the same reward already is kept.
 * @param conn - The transaction to write in.
 * @param streamerId - The streamer's `streamer.id`.
 * @param reward - The account and its reward.
 * @param maybeLive - Whether a reward not recorded before may be showing.
 */
async function rememberReward(
  conn: mysql.PoolConnection, streamerId: number, reward: LiveWelcomeReward, maybeLive: boolean,
): Promise<void> {
  // MySQL applies the assignments left to right, so reward_id must stay last: the condition reads the old value.
  await conn.execute(
    `INSERT INTO welcome_reward_account (streamer_id, twitch_user_id, reward_id, maybe_live)
     VALUES (?, ?, ?, ?) AS new_row
     ON DUPLICATE KEY UPDATE
       maybe_live = IF(welcome_reward_account.reward_id = new_row.reward_id, welcome_reward_account.maybe_live, new_row.maybe_live),
       reward_id = new_row.reward_id`,
    [streamerId, reward.accountId, reward.rewardId, maybeLive ? 1 : 0],
  );
}

/**
 * Records that the welcome reward is about to be shown, only while welcomes are on with it on the connected account.
 * @param streamerId - The streamer's `streamer.id`.
 * @param accountId - Twitch user ID of the account the reward is on.
 * @param rewardId - Twitch reward UUID.
 * @returns False when the switch, reward or account has changed, so it must not be shown.
 */
export async function markWelcomeRewardShown(streamerId: number, accountId: string, rewardId: string): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE welcome_reward_account a JOIN streamer s ON s.id = a.streamer_id SET a.maybe_live = 1
     WHERE a.streamer_id = ? AND a.twitch_user_id = ? AND a.reward_id = ? AND s.welcome_enabled = 1
       AND s.twitch_user_id = a.twitch_user_id AND s.welcome_twitch_user_id = a.twitch_user_id
       AND s.welcome_reward_id = a.reward_id`,
    [streamerId, accountId, rewardId],
  );
  return result.affectedRows > 0;
}

/**
 * Records that a welcome reward was found enabled on Twitch, whatever the switch says.
 * @param streamerId - The streamer's `streamer.id`; another streamer's row is never touched.
 * @param accountId - Twitch user ID of the account the reward is on.
 * @param rewardId - Twitch reward UUID; a reward since replaced is left alone.
 */
export async function markWelcomeRewardLive(streamerId: number, accountId: string, rewardId: string): Promise<void> {
  await getPool().execute(
    'UPDATE welcome_reward_account SET maybe_live = 1 WHERE streamer_id = ? AND twitch_user_id = ? AND reward_id = ?',
    [streamerId, accountId, rewardId],
  );
}

/**
 * Records that a welcome reward can no longer be redeemed: it was hidden, is gone, or the streamer says so.
 * @param streamerId - The streamer's `streamer.id`; another streamer's row is never touched.
 * @param accountId - Twitch user ID of the account the reward is on.
 * @param rewardId - Twitch reward UUID; a reward since replaced is left alone.
 */
export async function markWelcomeRewardHidden(streamerId: number, accountId: string, rewardId: string): Promise<void> {
  await getPool().execute(
    'UPDATE welcome_reward_account SET maybe_live = 0 WHERE streamer_id = ? AND twitch_user_id = ? AND reward_id = ?',
    [streamerId, accountId, rewardId],
  );
}

/**
 * Lists the streamer's welcome rewards that may still be redeemable, on any account.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Each account with its reward.
 */
export async function listLiveWelcomeRewards(streamerId: number): Promise<LiveWelcomeReward[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT twitch_user_id, reward_id FROM welcome_reward_account WHERE streamer_id = ? AND maybe_live = 1 ORDER BY twitch_user_id',
    [streamerId],
  );
  return rows.map((r) => ({ accountId: String(r.twitch_user_id), rewardId: String(r.reward_id) }));
}

/**
 * Switches welcomes off. The reward ID is kept, so switching them on again reuses the reward.
 * @param streamerId - The streamer's `streamer.id`.
 */
export async function disableViewerWelcomes(streamerId: number): Promise<void> {
  await getPool().execute('UPDATE streamer SET welcome_enabled = 0 WHERE id = ?', [streamerId]);
}

/**
 * Records which Twitch account a streamer's welcomes belong to. When they belonged to another one, that
 * channel's welcomes are deleted and welcomes are switched off. Its reward is remembered as that account's, the
 * new account's remembered one (if any) takes its place, and unfinished accepted redemptions are turned into
 * refunds so a replay can't bring a deleted welcome back. Does nothing unless the row's token is still that
 * account's, so a connection since replaced or disconnected can't retire anything.
 * @param streamerId - The streamer's `streamer.id`.
 * @param twitchUserId - Twitch user ID of the account being connected.
 * @returns True when another account's welcomes were retired.
 */
export async function adoptViewerWelcomeAccount(streamerId: number, twitchUserId: string): Promise<boolean> {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      'SELECT twitch_user_id, welcome_twitch_user_id, welcome_reward_id, welcome_enabled FROM streamer WHERE id = ? FOR UPDATE',
      [streamerId],
    );
    const row = rows[0];
    if (row?.twitch_user_id !== twitchUserId || row.welcome_twitch_user_id === twitchUserId) return false;
    const changed = row.welcome_twitch_user_id !== null;
    if (changed) {
      await conn.execute('DELETE FROM viewer_welcome_message WHERE streamer_id = ?', [streamerId]);
      if (row.welcome_reward_id !== null) {
        const outgoing = { accountId: String(row.welcome_twitch_user_id), rewardId: String(row.welcome_reward_id) };
        await rememberReward(conn, streamerId, outgoing, fromBit(row.welcome_enabled));
      }
      await conn.execute(
        `UPDATE streamer SET welcome_enabled = 0, welcome_reward_id =
           (SELECT reward_id FROM welcome_reward_account WHERE streamer_id = ? AND twitch_user_id = ?)
         WHERE id = ?`,
        [streamerId, twitchUserId, streamerId],
      );
      await conn.execute(
        `UPDATE redemption_handled SET welcome_verdict = 'refunded'
         WHERE streamer_id = ? AND welcome_verdict = 'accepted' AND handled_at IS NULL`,
        [streamerId],
      );
    }
    await conn.execute('UPDATE streamer SET welcome_twitch_user_id = ? WHERE id = ?', [twitchUserId, streamerId]);
    return changed;
  });
}
