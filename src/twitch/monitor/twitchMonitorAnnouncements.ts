import { createLogger } from '../../shared/logger';
import type { EmbedBuilder } from '@discordjs/builders';
import type { TextChannel } from 'discord.js';

const log = createLogger('TwitchMonitor');
import { getDiscordClient } from '../../discord/discordClientStore';
import { getTextChannel, tryDeleteDiscordMessage, tryEditDiscordMessage } from '../../discord/discordUtils';
import { setStreamerLive, clearStreamerLive, DbStreamerFull } from '../../db';
import { TwitchStream } from '../twitchApi';
import { LiveState, makeLiveState } from './twitchMonitorTypes';
import { buildEmbed, renderAnnouncementContent, templateVars, type AnnouncementContent } from './twitchMonitorEmbed';
import { updateMultitwitch } from './twitchMonitorMultitwitch';
import { createMutationQueue } from '../../shared/mutationQueue';
import { withTimeout } from '../twitchSendQueue';
import { rememberUndeleted } from './twitchMonitorStaleMessages';

// `setStreamerLive` performs an unconditional row UPDATE with no ordering guarantee against
// another in-flight call for the same streamer — a stale, timed-out withLoginLock operation's
// write could otherwise land after a newer operation's, silently overwriting fresher message/game
// state with stale data. Serializing writes per streamer ID guarantees a write can't start until
// any earlier one has fully completed, and re-checking `isCurrent` immediately before writing
// (inside the queued operation, not just before enqueueing) catches a stale write that reaches its
// turn only after a newer operation has since taken over.
const persistQueue = createMutationQueue();

/** Bounds each queued {@link persistStreamerLive} write so a stalled DB call can't wedge {@link persistQueue} for that streamer forever. */
const PERSIST_TIMEOUT_MS = 10_000;

/**
 * Writes `streamerId`'s live status to the DB, serialized per streamer ID via {@link persistQueue}
 * so overlapping writes for the same streamer can't complete out of order. No-ops if `isCurrent`
 * reports superseded by the time this write reaches the front of the queue. A write that fails or times out marks
 * `state` as `unsaved`, for {@link saveAnnouncement} to try again.
 * @param state - Live state of the streamer being written.
 * @param message - Discord message and channel ids of the live announcement.
 * @param gameName - Current game name to record.
 * @param isCurrent - False once the write is out of date.
 * @param onLateGone - Called when the write timed out and later finds that the row no longer exists.
 * @returns Resolves to false when the streamer's row no longer exists, and true once the write has completed or been
 *   skipped as stale. Rejects if the write fails or times out.
 */
async function persistStreamerLive(
  state: LiveState, message: { id: string; channelId: string }, gameName: string, isCurrent: () => boolean,
  onLateGone?: () => Promise<void>,
): Promise<boolean> {
  const { streamerId } = state;
  return persistQueue.run(String(streamerId), async () => {
    if (!isCurrent()) return true;
    const write = setStreamerLive(streamerId, message.id, message.channelId, gameName);
    try {
      const stored = await withTimeout(write, PERSIST_TIMEOUT_MS, 'Persist streamer live status');
      state.unsaved = false;
      // Left set when the row has gone: the caller's discard reads it to decide whether the row ever held the post.
      if (stored) state.unstored = false;
      return stored;
    } catch (err) {
      state.unsaved = true;
      // A write that outlasts the wait can still find the row gone, and its post then has to come down. If it stored the
      // message instead, the row now holds it; `unsaved` stays, as a newer write may have failed since.
      void write.then(async (stored) => {
        if (!stored) await onLateGone?.();
        else if (state.messageId === message.id) state.unstored = false;
      })
        .catch((lateErr: unknown) => log.debug(`Late live-status write failed for streamer ${streamerId}:`, lateErr));
      throw err;
    }
  });
}

/**
 * Deletes a message that a superseded caller sent after a newer same-login operation took over
 * (see `withLoginLock`: a timeout stops waiting on an operation but doesn't cancel it). The message
 * is never recorded anywhere, so left in place it would be an orphaned duplicate of whatever the
 * newer operation posted (or a stale "now live" post if it found the stream offline). Best-effort:
 * a failed delete is logged, not thrown.
 * @param msg - The sent message's location.
 * @param login - Streamer login, for logging.
 * @returns Resolves once the delete has been attempted.
 */
async function discardSupersededMessage(msg: { id: string; channelId: string }, login: string): Promise<void> {
  log.warn(`Announcement for ${login} was superseded while sending — deleting unrecorded message ${msg.id}`);
  try {
    await tryDeleteDiscordMessage(msg.channelId, msg.id);
  } catch (err) {
    log.error(`Failed to delete superseded announcement ${msg.id} for ${login}:`, err);
  }
}

/**
 * Takes down a post made for a streamer whose row was removed while it was being sent: nothing stored refers to it, and
 * the restart that follows the removal drops the in-memory reference.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param key - The removed streamer's key in `liveStates`.
 * @param msg - The sent message's location.
 * @param login - Streamer login, for logging.
 * @returns Resolves once the delete has been attempted.
 */
async function discardRemovedStreamerPost(
  liveStates: Map<string, LiveState>, key: string, msg: { id: string; channelId: string }, login: string,
): Promise<void> {
  log.warn(`${login} was removed while its announcement was sending — deleting message ${msg.id}`);
  liveStates.delete(key);
  // Without a client the delete does nothing and reports success.
  if (!getDiscordClient()) {
    rememberUndeleted(msg.channelId, msg.id);
    return;
  }
  try {
    await tryDeleteDiscordMessage(msg.channelId, msg.id);
  } catch {
    // Already logged by tryDeleteDiscordMessage.
    rememberUndeleted(msg.channelId, msg.id);
  }
}

/**
 * Builds the step for a write that finds the streamer's row gone: the post comes down only if the row never held it.
 * That is read when the step runs, as an earlier write that timed out may have succeeded since the caller started.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param state - Live state of the announcement.
 * @param message - The post's location.
 * @returns The step, which resolves once the post has been dealt with.
 */
function discardIfUnstored(
  liveStates: Map<string, LiveState>, state: LiveState, message: { id: string; channelId: string },
): () => Promise<void> {
  return async () => {
    if (state.unstored) await discardRemovedStreamerPost(liveStates, String(state.streamerId), message, state.login);
  };
}

/**
 * Posts a new "now live" announcement message for a streamer and records the
 * resulting message location in both the in-memory live-state map and the DB.
 * No-ops (storing a state with null message fields) if the Discord client isn't ready.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param streamerData - The streamer's DB row id and stream group.
 * @param stream - The live Twitch stream data.
 * @param isCurrent - See `withLoginLock` in twitchMonitorPoll.ts; checked after each `await` so a
 *   caller superseded by a newer same-login operation stops instead of mutating `liveStates` or
 *   writing to the DB with stale context. A Discord message sent before staleness is detected is
 *   deleted again (see {@link discardSupersededMessage}) rather than left as a duplicate.
 * @returns Resolves once the announcement is posted (or skipped) and state is updated.
 */
export async function postAnnouncement(
  liveStates: Map<string, LiveState>,
  streamerData: Pick<DbStreamerFull, 'id' | 'group'>,
  stream: TwitchStream,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  // Key by DB row id so each streamer×group pair has independent state
  const key = String(streamerData.id);
  const group = streamerData.group;

  const discordClient = getDiscordClient();
  if (!discordClient) {
    liveStates.set(key, makeLiveState(streamerData, stream, null, null));
    return;
  }

  const vars = templateVars(stream.user_login, stream);
  const message = renderAnnouncementContent(group.live_message, vars);
  const embed = buildEmbed(stream);

  try {
    const channel = await getTextChannel(discordClient, group.discord_channel);
    if (!isCurrent()) return; // superseded while resolving the channel — don't post using stale context
    if (!channel) {
      log.error(`Channel ${group.discord_channel} not found or not text-based`);
      return;
    }
    const textChannel = channel as TextChannel;
    const msg = await textChannel.send({ ...message, embeds: [embed] });
    if (!isCurrent()) { // superseded while sending — don't record this message, and don't leave it as a duplicate
      await discardSupersededMessage(msg, stream.user_login);
      return;
    }

    const state: LiveState = { ...makeLiveState(streamerData, stream, msg.id, msg.channelId), unstored: true };
    liveStates.set(key, state);

    if (!await persistStreamerLive(state, msg, stream.game_name, isCurrent)) {
      await discardRemovedStreamerPost(liveStates, key, msg, stream.user_login);
    }
    if (!isCurrent()) return;
    await updateMultitwitch(group.id, liveStates);
  } catch (err) {
    log.error(`Failed to post announcement for ${stream.user_login}:`, err);
  }
}

/**
 * Sends a fresh announcement message and records its location on `state`. Shared by
 * `editAnnouncement`'s delete-and-repost and edit-fallback-repost branches.
 * @param ctx - See {@link PublishContext}. `isCurrent` is checked after sending so a superseded caller doesn't record a
 *   sent message's id against state a newer operation now owns (the message is deleted again instead, see
 *   {@link discardSupersededMessage}).
 * @returns Resolves to true once the message is sent and `state` is updated, or false when the caller was superseded
 *   while sending and the message was deleted again.
 */
async function repost(ctx: PublishContext): Promise<boolean> {
  const { textChannel, message, embed, state, isCurrent, onPublished } = ctx;
  const msg = await textChannel.send({ ...message, embeds: [embed] });
  if (!isCurrent()) {
    await discardSupersededMessage(msg, state.login);
    return false;
  }
  state.messageId = msg.id;
  state.channelId = msg.channelId;
  state.unstored = true;
  onPublished();
  return true;
}

/** Shared context for {@link publishByDeleteAndRepost}/{@link publishByEditWithFallback}. */
interface PublishContext {
  textChannel: TextChannel;
  message: AnnouncementContent;
  embed: EmbedBuilder;
  state: LiveState;
  isCurrent: () => boolean;
  /** Records on `state` the game and title the announcement now shows. */
  onPublished: () => void;
  /** Stores the announcement `state` now names, taking a new post down again if the streamer has been removed. */
  persist: () => Promise<void>;
}

/**
 * Deletes a replaced announcement, keeping a failed delete to be retried on later polls.
 * @param channelId - Discord channel holding the message.
 * @param messageId - ID of the message.
 * @param login - Streamer login, for logging.
 * @returns Resolves once the delete has been attempted.
 */
async function deleteReplaced(channelId: string, messageId: string, login: string): Promise<void> {
  // Without a client the delete does nothing and reports success.
  if (!getDiscordClient()) {
    rememberUndeleted(channelId, messageId);
    return;
  }
  try {
    await tryDeleteDiscordMessage(channelId, messageId);
  } catch (err) {
    log.error(`Failed to delete old announcement for ${login}, will retry:`, err);
    rememberUndeleted(channelId, messageId);
  }
}

/**
 * Publishes via post-new-then-delete-old, for `editAnnouncement`'s `delete_old_posts` branch. The new message is stored
 * before the old one is deleted, so losing the login lock during the delete can't leave the old ID stored. If the store
 * itself fails, the old message is still deleted.
 * @param ctx - See {@link PublishContext}.
 * @returns `true` if the repost succeeded and the caller wasn't superseded partway through
 *   (the old message's deletion is best-effort and doesn't affect this — see
 *   {@link editAnnouncement}'s doc). `false` if superseded before the repost could be recorded.
 */
async function publishByDeleteAndRepost(ctx: PublishContext): Promise<boolean> {
  const { state, isCurrent, persist } = ctx;
  const staleMessageId = state.messageId!;
  const staleChannelId = state.channelId!;
  if (!await repost(ctx)) return false;
  try {
    await persist();
  } finally {
    await deleteReplaced(staleChannelId, staleMessageId, state.login);
  }
  return isCurrent();
}

/**
 * Publishes via in-place edit, falling back to a fresh repost if the original message is gone,
 * for `editAnnouncement`'s non-`delete_old_posts` branch. Repairing an embed a group refresh moved ahead edits the embed
 * alone, so the text keeps whatever was last announced (a game change, say); a repost still carries `message`.
 * @param ctx - See {@link PublishContext}, plus the Discord client the edit attempt needs.
 * @returns `true` if the edit (or fallback repost) succeeded and the caller wasn't superseded
 *   partway through. `false` otherwise.
 */
async function publishByEditWithFallback(ctx: PublishContext & { discordClient: NonNullable<ReturnType<typeof getDiscordClient>> }): Promise<boolean> {
  const { discordClient, message, embed, state, isCurrent, onPublished, persist } = ctx;
  const { game_name: game, title } = state.currentStream;
  const repairOnly = !state.textStale && state.embedAhead && game === state.currentGame && title === state.title;
  const edit = repairOnly ? { embeds: [embed] } : { ...message, embeds: [embed] };
  const edited = await tryEditDiscordMessage(discordClient, state.channelId!, state.messageId!, edit);
  if (!isCurrent()) return false;
  if (edited) onPublished();
  else if (!await repost(ctx)) return false;
  await persist();
  return isCurrent();
}

/**
 * Resolves `state`'s Discord channel and applies the edit/repost, per `editAnnouncement`'s
 * delete-and-repost vs. edit-in-place-with-fallback-repost rules. Split out from
 * `editAnnouncement` to keep each function's branching (and return-point count) manageable.
 * @param params - Bundles the Discord client, live state, rendered content/embed, which template
 *   was rendered, the `isCurrent` staleness check (see {@link editAnnouncement}), `onPublished` and `persist`.
 * @returns `true` if the new state was published and stored and the caller wasn't superseded at any
 *   checkpoint. `false` otherwise (channel missing, or superseded partway through — see
 *   {@link editAnnouncement}'s doc for what "superseded" means for in-flight Discord calls that
 *   already can't be undone).
 */
async function publishEditedAnnouncement(params: Omit<PublishContext, 'textChannel'> & {
  discordClient: NonNullable<ReturnType<typeof getDiscordClient>>;
  templateKey: 'live_message' | 'new_game_message';
}): Promise<boolean> {
  const { discordClient, templateKey, ...published } = params;
  const { state, isCurrent } = published;
  const channel = await getTextChannel(discordClient, state.channelId!);
  if (!isCurrent() || !channel) return false;
  const ctx: PublishContext = { ...published, textChannel: channel as TextChannel };

  if (state.group.delete_old_posts && templateKey === 'new_game_message') {
    return publishByDeleteAndRepost(ctx);
  }
  return publishByEditWithFallback({ ...ctx, discordClient });
}

/**
 * Updates an existing "now live" announcement to reflect a new game/title.
 * Delete+repost (when the group has `delete_old_posts` enabled) is reserved
 * for actual game changes (`templateKey === 'new_game_message'`) — title-only
 * changes are always edited in place so a burst of Twitch `channel.update`
 * notifications during stream start-up can't repeatedly delete and repost the
 * announcement. If the previously-announced message is gone, falls back to
 * posting a fresh one instead of silently failing on every subsequent call.
 * The new game and title are recorded on `state` only once published, so that a failed
 * publish still differs from the stream and is tried again on a later poll.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param state - Current live state for the streamer being updated.
 * @param stream - The updated Twitch stream data.
 * @param templateKey - Which group template to render: 'live_message' or 'new_game_message'.
 * @param isCurrent - See `withLoginLock` in twitchMonitorPoll.ts; checked after each `await` so a
 *   caller superseded by a newer same-login operation stops instead of editing/reposting or
 *   writing to the DB with stale context.
 * @returns Resolves once the announcement is edited or reposted and state is updated.
 */
export async function editAnnouncement(
  liveStates: Map<string, LiveState>,
  state: LiveState,
  stream: TwitchStream,
  templateKey: 'live_message' | 'new_game_message',
  isCurrent: () => boolean = () => true,
): Promise<void> {
  state.currentStream = stream;

  const discordClient = getDiscordClient();
  if (!discordClient || !state.messageId || !state.channelId) return;

  const group = state.group;
  const vars = templateVars(state.login, stream);
  const message = renderAnnouncementContent(
    templateKey === 'new_game_message' ? group.new_game_message : group.live_message,
    vars,
  );
  const embed = buildEmbed(stream);

  const onPublished = () => {
    state.currentGame = stream.game_name;
    state.title = stream.title;
    state.embedAhead = false;
    state.textStale = false;
  };
  const persist = async () => {
    const stored = { id: state.messageId!, channelId: state.channelId! };
    if (!state.unstored) {
      // An edited message the row holds is the streamer's existing post, so it stays up even when the row has gone.
      await persistStreamerLive(state, stored, stream.game_name, isCurrent);
      return;
    }
    const discard = discardIfUnstored(liveStates, state, stored);
    // A message just sent is stored even if the caller has since been superseded, as long as it is still the post.
    const stillThePost = () => state.messageId === stored.id;
    if (!await persistStreamerLive(state, stored, stream.game_name, stillThePost, discard)) await discard();
  };
  try {
    const published = await publishEditedAnnouncement({ discordClient, state, message, embed, templateKey, isCurrent, onPublished, persist });
    if (!published) return;
    await updateMultitwitch(group.id, liveStates);
  } catch (err) {
    log.error(`Failed to edit announcement for ${state.login}:`, err);
  }
}

/**
 * Writes an announcement whose earlier write failed to the streamer's row again. A failure is logged and left for the
 * next poll.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param state - Live state of the announcement; nothing happens unless it is `unsaved`.
 * @param isCurrent - See `withLoginLock`; false once a newer operation has superseded this one.
 * @returns Resolves once the write has been tried.
 */
export async function saveAnnouncement(
  liveStates: Map<string, LiveState>,
  state: LiveState,
  isCurrent: () => boolean,
): Promise<void> {
  if (!state.unsaved || !state.messageId || !state.channelId) return;
  const message = { id: state.messageId, channelId: state.channelId };
  // If the row has gone, nothing will ever take down a post it never held. One it did hold stays up, as for any edit.
  const discard = discardIfUnstored(liveStates, state, message);
  try {
    if (!await persistStreamerLive(state, message, state.currentGame, isCurrent, discard)) await discard();
  } catch (err) {
    log.error(`Failed to save announcement for ${state.login}:`, err);
  }
}

/**
 * Removes a streamer's "now live" announcement when they go offline: deletes
 * the Discord message (best-effort) and clears live state from the DB and
 * the in-memory map. DB/state cleanup always runs even if Discord message
 * deletion fails, so a transient Discord API error can't leave the streamer
 * stuck marked as live.
 * @param liveStates - The monitor's in-memory live-state map.
 * @param stateKey - Key of the streamer's entry in `liveStates`.
 * @param isCurrent - See `withLoginLock` in twitchMonitorPoll.ts; checked after each `await` so a
 *   caller superseded by a newer same-login operation (e.g. the streamer came back live again
 *   while this call's own Discord/DB calls were in flight) stops before deleting or clearing
 *   state a newer operation now owns. Defaults to always-current for callers outside a login
 *   lock (e.g. full-monitor shutdown), which don't need this guard.
 */
export async function deleteAnnouncement(
  liveStates: Map<string, LiveState>,
  stateKey: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const state = liveStates.get(stateKey);
  if (!state?.messageId || !state.channelId) {
    liveStates.delete(stateKey);
    return;
  }

  try {
    await tryDeleteDiscordMessage(state.channelId, state.messageId);
  } catch (err) {
    log.error(`Failed to delete announcement message for streamer ${state.streamerId}, continuing cleanup:`, err);
  }
  // Superseded while deleting the Discord message (e.g. its lock timed out and a newer op for
  // this login started) — the message is already gone (or never existed), which is harmless for
  // the newer op's own edit/repost path (tryDeleteDiscordMessage/repost both tolerate a missing
  // message), but clearing DB/map state below would still be this call's, not the newer op's, to do.
  if (!isCurrent()) return;

  // clearStreamerLive's own WHERE guard (matching state.messageId) protects against this call's
  // DB write landing *after* a newer setStreamerLive write, in case isCurrent() itself hasn't
  // flipped false yet by the time this resolves (the two checks race independently) — see its doc
  // comment. The isCurrent() check below still guards the in-memory liveStates/updateMultitwitch
  // step that follows, which has no DB-level guard of its own.
  await clearStreamerLive(state.streamerId, state.messageId);
  if (!isCurrent()) return; // superseded while clearing DB live status — don't delete a newer liveStates entry
  const groupId = state.groupId;
  liveStates.delete(stateKey);
  await updateMultitwitch(groupId, liveStates);
}
