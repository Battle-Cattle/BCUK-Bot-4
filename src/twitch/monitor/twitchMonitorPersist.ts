// Keeps the streamer's row in step with a published announcement: one write at a time per streamer, what to do when a
// write fails or outlasts its wait, and when a post comes down because the row has gone.
import { createLogger } from '../../shared/logger';
import { getDiscordClient } from '../../discord/discordClientStore';
import { tryDeleteDiscordMessage } from '../../discord/discordUtils';
import { setStreamerLive } from '../../db';
import { createMutationQueue } from '../../shared/mutationQueue';
import { withTimeout } from '../twitchSendQueue';
import { rememberUndeleted } from './twitchMonitorStaleMessages';
import type { LiveState } from './twitchMonitorTypes';

const log = createLogger('TwitchMonitor');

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
      // Only for the message just written: a newer operation may have moved the state on while the write was out.
      if (stored && state.messageId === message.id) state.unstored = false;
      return stored;
    } catch (err) {
      state.unsaved = true;
      // A write that outlasts the wait can still find the row gone, and its post then has to come down. If it stored the
      // message instead, the row now holds it; `unsaved` stays, as a newer write may have failed since.
      void write.then(async (stored) => {
        if (!stored) await onLateGone?.();
        else if (state.messageId === message.id) state.unstored = false;
        // This write may have landed over the newer message's, so a later poll writes that one again.
        else state.unsaved = true;
      })
        .catch((lateErr: unknown) => log.debug(`Late live-status write failed for streamer ${streamerId}:`, lateErr));
      throw err;
    }
  });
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
 * Stores a newly posted announcement, taking it down again if the streamer's row has gone.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param state - Live state naming the post.
 * @param isCurrent - See `withLoginLock`; false once a newer operation has superseded this one.
 * @returns Resolves once stored, discarded or skipped as stale. Rejects if the write fails or times out.
 */
export async function storeNewPost(
  liveStates: Map<string, LiveState>, state: LiveState, isCurrent: () => boolean,
): Promise<void> {
  // Only called for a state that names the message just sent.
  const message = { id: state.messageId!, channelId: state.channelId! };
  if (!await persistStreamerLive(state, message, state.currentStream.game_name, isCurrent)) {
    await discardRemovedStreamerPost(liveStates, String(state.streamerId), message, state.login);
  }
}

/**
 * Stores the announcement `state` names after an edit or a repost. A message just sent is taken down again if the
 * streamer's row has gone; one the row already holds stays up.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param state - Live state naming the post.
 * @param gameName - Game the post now shows.
 * @param isCurrent - See `withLoginLock`; false once a newer operation has superseded this one.
 * @returns Resolves once stored, discarded or skipped as stale. Rejects if the write fails or times out.
 */
export async function storeEditedPost(
  liveStates: Map<string, LiveState>, state: LiveState, gameName: string, isCurrent: () => boolean,
): Promise<void> {
  // Read before the first await: a newer operation may move the state to another message.
  const stored = { id: state.messageId!, channelId: state.channelId! };
  if (!state.unstored) {
    // An edited message the row holds is the streamer's existing post, so it stays up even when the row has gone.
    await persistStreamerLive(state, stored, gameName, isCurrent);
    return;
  }
  const discard = discardIfUnstored(liveStates, state, stored);
  // A message just sent is stored even if the caller has since been superseded, as long as it is still the post.
  const stillThePost = () => state.messageId === stored.id;
  if (!await persistStreamerLive(state, stored, gameName, stillThePost, discard)) await discard();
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
