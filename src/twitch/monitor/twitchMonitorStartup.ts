import { createLogger } from '../../shared/logger';
import { getDiscordClient } from '../../discord/discordClientStore';

const log = createLogger('TwitchMonitor');
import { getTextChannel, tryDeleteDiscordMessage, tryEditDiscordMessage } from '../../discord/discordUtils';
import { setStreamerLive, clearStreamerLive, DbStreamerFull } from '../../db';
import { getStreams, TwitchStream } from '../twitchApi';
import { LiveState, makeLiveState } from './twitchMonitorTypes';
import { buildEmbed, renderAnnouncementContent, templateVars } from './twitchMonitorEmbed';
import { updateMultitwitch } from './twitchMonitorMultitwitch';
import { postAnnouncement } from './twitchMonitorAnnouncements';
import { rememberUndeleted, claimMessage, takeOwedDelete } from './twitchMonitorStaleMessages';
import { withLoginLock } from './twitchMonitorLoginLock';
import { nextSnapshot, applyAnswers } from './twitchMonitorSnapshots';
import { setTwitchChannelLive } from '../../shared/statusStore';

/**
 * Tries to edit the streamer's existing startup-time "now live" message in place
 * (used when the bot restarts while a streamer is already live and previously
 * posted). Returns false — without throwing — if the client isn't ready, the
 * streamer has no recorded message/channel, the channel isn't text-based, or the
 * edit fails with a Discord not-found error (message/channel deleted while the
 * bot was down); the caller falls back to {@link postAnnouncement} in that case.
 * Any other error is logged (once here, and again inside
 * {@link tryEditDiscordMessage} for the underlying Discord failure) and rethrown.
 * Also returns false, without recording any state, if `isCurrent` reports this call was
 * superseded while awaiting (the caller's {@link postAnnouncement} then bails out the same way).
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param streamer - Full streamer record (including its stream group) from the database.
 * @param liveStream - The current live Twitch stream data.
 * @param isCurrent - See {@link withLoginLock}; checked after each `await` before recording state.
 * @returns Whether the stored message was edited and recorded as live.
 */
export async function tryEditStartupMessage(
  liveStates: Map<string, LiveState>,
  streamer: DbStreamerFull,
  liveStream: TwitchStream,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const discordClient = getDiscordClient();
  if (!discordClient) return false;
  if (!streamer.discord_channel_id || !streamer.discord_message_id) return false;
  try {
    const channel = await getTextChannel(discordClient, streamer.discord_channel_id);
    if (!channel || !isCurrent()) return false;
    const vars = templateVars(liveStream.user_login, liveStream);
    const message = renderAnnouncementContent(streamer.group.live_message, vars);
    const embed = buildEmbed(liveStream);
    const edited = await tryEditDiscordMessage(discordClient, streamer.discord_channel_id, streamer.discord_message_id, { ...message, embeds: [embed] });
    if (!edited || !isCurrent()) return false;
    liveStates.set(String(streamer.id), makeLiveState(streamer, liveStream, streamer.discord_message_id, streamer.discord_channel_id));
    await setStreamerLive(streamer.id, streamer.discord_message_id, streamer.discord_channel_id, liveStream.game_name);
    return true;
  } catch (err) {
    log.error(`Failed to edit startup message for ${streamer.twitch_name ?? 'unknown'}:`, err);
    throw err;
  }
}

/**
 * Drops a stored message from the record when it is in a channel the streamer's group no longer posts to, and queues it
 * for deletion, so that the group's text never goes to another channel's audience.
 * @param streamer - Streamer record.
 * @returns The record, without a message ID when the stored message was in a former channel.
 */
function withoutFormerChannelMessage(streamer: DbStreamerFull): DbStreamerFull {
  const { discord_channel_id: channelId, discord_message_id: messageId } = streamer;
  if (!channelId || !messageId || channelId === streamer.group.discord_channel) return streamer;
  rememberUndeleted(channelId, messageId);
  return { ...streamer, discord_message_id: null, discord_channel_id: null };
}

/**
 * Gives the streamer record the announcement this process has already recorded for that row. A post that outlasted a
 * restart's teardown wait records its message after the record was loaded, so the loaded ID is stale or missing. A
 * message in a channel the streamer's group no longer posts to, recorded or loaded, is not taken over (see
 * {@link withoutFormerChannelMessage}).
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param streamer - Streamer record as loaded from the database.
 * @returns The record, pointing at the message to reuse when there is one.
 */
function withRecordedMessage(liveStates: Map<string, LiveState>, streamer: DbStreamerFull): DbStreamerFull {
  const recorded = liveStates.get(String(streamer.id));
  if (!recorded?.messageId || !recorded.channelId) return withoutFormerChannelMessage(streamer);
  if (recorded.channelId !== streamer.group.discord_channel) {
    // Dropped from the live states, or the retry would take the message to still be in use.
    liveStates.delete(String(streamer.id));
    rememberUndeleted(recorded.channelId, recorded.messageId);
    // Loaded after that post was saved, the record names it too, in the same former channel.
    return withoutFormerChannelMessage(streamer);
  }
  const { discord_channel_id: oldChannel, discord_message_id: oldMessage } = streamer;
  // Nothing else refers to an older stored message once the recorded one replaces it.
  if (oldChannel && oldMessage && oldMessage !== recorded.messageId) rememberUndeleted(oldChannel, oldMessage);
  return { ...streamer, discord_message_id: recorded.messageId, discord_channel_id: recorded.channelId };
}

/**
 * Carries the streamer's stored announcement over to this run: edits it, or tracks it unedited when Discord can't be
 * reached or the edit fails.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param streamer - Streamer record holding a stored message and channel ID.
 * @param liveStream - The current live Twitch stream data.
 * @param groupsWithChanges - Accumulator of stream group IDs whose MultiTwitch state needs refreshing.
 * @param isCurrent - See {@link withLoginLock}.
 * @returns False when the stored message can't be edited and a new one is needed.
 */
async function reuseStoredMessage(
  liveStates: Map<string, LiveState>,
  streamer: DbStreamerFull,
  liveStream: TwitchStream,
  groupsWithChanges: Set<number>,
  isCurrent: () => boolean,
): Promise<boolean> {
  const track = () => liveStates.set(
    String(streamer.id), makeLiveState(streamer, liveStream, streamer.discord_message_id, streamer.discord_channel_id),
  );
  if (!getDiscordClient()) {
    track();
    return true;
  }
  try {
    if (!await tryEditStartupMessage(liveStates, streamer, liveStream, isCurrent)) return false;
    groupsWithChanges.add(streamer.group.id);
  } catch {
    // Edit failed (already logged): post nothing for this streamer, but still track the stored message as live (as the
    // no-client branch above does) so later polls edit it via editAnnouncement instead of posting a duplicate and
    // orphaning the original.
    if (isCurrent()) track();
  }
  return true;
}

/**
 * Handles a streamer found to already be live at bot startup: if a previous
 * announcement message is recorded, tries to edit it in place via
 * {@link reuseStoredMessage}; otherwise (or if the edit isn't possible)
 * falls back to posting a fresh announcement via {@link postAnnouncement}. If the edit
 * throws a non-not-found error, no new announcement is posted; the stored message is
 * tracked in `liveStates` so subsequent polls keep editing it.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id.
 * @param streamer - Full streamer record (including its stream group) from the database.
 * @param liveStream - The current live Twitch stream data.
 * @param groupsWithChanges - Accumulator of stream group IDs whose MultiTwitch state needs refreshing.
 * @param isCurrent - See {@link withLoginLock}; passed to the edit/post helpers and checked before
 *   recording state after an `await`, so a run that outlived its lock timeout can't overwrite the
 *   state a newer operation for this login already set.
 * @returns Resolves once the streamer's announcement has been reconciled.
 */
export async function handleLiveStreamerOnStartup(
  liveStates: Map<string, LiveState>,
  streamer: DbStreamerFull,
  liveStream: TwitchStream,
  groupsWithChanges: Set<number>,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const { discord_channel_id: channelId, discord_message_id: messageId } = streamer;
  if (messageId && channelId) {
    const settleOwed = takeOwedDelete(channelId, messageId);
    // A retry left over from before a restart must not delete the message being adopted here.
    const pendingDelete = claimMessage(messageId);
    const deleted = pendingDelete ? await pendingDelete : false;
    const reused = !deleted && isCurrent() // false once the wait outlived the lock
      && await reuseStoredMessage(liveStates, streamer, liveStream, groupsWithChanges, isCurrent);
    // Claiming took an owed delete off the retry list. A run that lost its lock may not have adopted the message, so it
    // is put back; the retry leaves alone one a live state is using.
    settleOwed?.(deleted || isCurrent());
    if (reused || !isCurrent()) return;
  }
  await postAnnouncement(liveStates, streamer, liveStream, isCurrent);
}

/**
 * Handles a streamer found to be offline at bot startup despite having a
 * recorded live announcement: deletes the stale Discord message (best-effort)
 * and clears the streamer's live state in the DB. `liveStates` is empty at
 * startup, so {@link deleteAnnouncement}'s in-memory-map path can't be reused —
 * the cleanup is done directly here instead.
 * @param streamer - Full streamer record (including its stream group) from the database.
 * @param groupsWithChanges - Accumulator of stream group IDs whose MultiTwitch state needs refreshing.
 * @param isCurrent - See {@link withLoginLock}; checked after the delete so a run that outlived its
 *   lock timeout doesn't clear live state a newer operation for this login has since recorded.
 * @returns Resolves once the stale announcement is cleaned up (or skipped on delete failure).
 */
export async function handleOfflineStreamerOnStartup(
  streamer: DbStreamerFull,
  groupsWithChanges: Set<number>,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  // Stream ended while bot was offline — liveStates is empty at startup so
  // deleteAnnouncement() would early-return without clearing DB state. Do it directly.
  if (streamer.discord_channel_id && streamer.discord_message_id) {
    try {
      await tryDeleteDiscordMessage(streamer.discord_channel_id, streamer.discord_message_id);
    } catch {
      // Delete failed (already logged) — skip DB clear to avoid orphaning the announcement, and retry on later polls:
      // the stored ID is overwritten if the stream goes live again first.
      rememberUndeleted(streamer.discord_channel_id, streamer.discord_message_id);
      return;
    }
  }
  if (!isCurrent()) return;
  await clearStreamerLive(streamer.id, streamer.discord_message_id);
  groupsWithChanges.add(streamer.group.id);
}

/** The number of the last startup live-check to have started. */
let latestRun = 0;
/** The number of the newest startup live-check to have had an answer. */
let answeredRun = 0;
/** What the last startup live-check to have started is watching: an older one must act on nothing else. */
let watched: { logins: ReadonlyMap<string, string>; streamers: DbStreamerFull[] } = { logins: new Map(), streamers: [] };

/**
 * Forgets what the last startup live-check was watching, for a restart to call before it reloads: until its own check
 * starts, and for good if it fails first, an older check's answer acts on nothing.
 */
export function forgetWatched(): void {
  watched = { logins: new Map(), streamers: [] };
}

/**
 * Narrows a check's answer to what the newest check watches. An answer a restart overtook is reconciled against the
 * newest records, so it can't post for a removed streamer or into a channel a group has left, or record a removed
 * login's stats.
 * @param loginToUserId - The logins this check asked about, by lowercased Twitch login.
 * @returns The logins still watched under the same user ID, and the newest check's streamer records.
 */
function stillWatched(loginToUserId: ReadonlyMap<string, string>): { logins: Map<string, string>; streamers: DbStreamerFull[] } {
  return {
    logins: new Map([...loginToUserId].filter(([login, userId]) => watched.logins.get(login) === userId)),
    streamers: watched.streamers,
  };
}

/**
 * Runs the one-time live-status reconciliation performed when the bot starts:
 * fetches current live streams for all tracked streamers, reconciles each
 * streamer's announcement state via {@link handleLiveStreamerOnStartup} or
 * {@link handleOfflineStreamerOnStartup} (each inside that login's {@link withLoginLock}, so it
 * can't race an EventSub-triggered immediate check for the same login), then refreshes MultiTwitch fields for
 * every stream group that changed.
 * @param liveStates - Map of live streamer states, keyed by streamer DB row id (mutated in place).
 * @param loginToUserId - Map of lowercased Twitch login to Twitch user ID for all tracked streamers.
 * @param streamersData - Full streamer records (including stream group) from the database.
 * @returns Resolves once startup reconciliation and MultiTwitch refresh are complete.
 */
export async function performStartupLiveCheck(
  liveStates: Map<string, LiveState>,
  loginToUserId: Map<string, string>,
  streamersData: DbStreamerFull[],
): Promise<void> {
  const userIds = Array.from(loginToUserId.values());
  watched = { logins: loginToUserId, streamers: streamersData };
  if (userIds.length === 0) return;

  let liveStreams: TwitchStream[];
  // Numbered so a check that asked before a restart, and answers after this one, is dropped.
  const snapshot = nextSnapshot();
  const run = ++latestRun;
  try {
    liveStreams = await getStreams(userIds);
  } catch (err) {
    log.error('Startup live-check failed:', err);
    return;
  }

  // Teardown doesn't wait for a boot-time check, so a restart's check can start while it is still reading. An answer older
  // than one already applied is dropped. A newer check that has not answered may yet fail, so it doesn't count.
  if (run < answeredRun) return;
  answeredRun = run;

  const liveByUserId = new Map(
    liveStreams.filter((s) => s.type === 'live').map((s) => [s.user_id, s]),
  );

  const { logins, streamers } = stillWatched(loginToUserId);
  // Logins a later read has already answered are left to it.
  const current = applyAnswers(logins, liveByUserId, snapshot);
  const groupsWithChanges = new Set<number>();

  // Each streamer's reconciliation (a different Discord message/channel) is independent, and
  // handleLiveStreamerOnStartup/handleOfflineStreamerOnStartup already isolate their own
  // errors internally — so these run concurrently instead of one streamer at a time. Each runs
  // behind its login's withLoginLock, the same lock triggerImmediateLiveCheck and the poll loop
  // use: during restartTwitchMonitor an EventSub stream.online can trigger an immediate check
  // while this startup pass is still posting/editing that streamer's announcement, and without
  // the lock both could see no liveStates entry and each post a "now live" message.
  await Promise.allSettled(
    streamers.map(async (streamer) => {
      const loginKey = streamer.twitch_name?.toLowerCase();
      const userId = loginKey ? current.get(loginKey) : undefined;
      if (!loginKey || !userId) return;

      const liveStream = liveByUserId.get(userId);
      // The dashboard's and shared overlay's live flag follows this check straight away, rather
      // than waiting up to a poll interval to be set, or, for a stream that ended while the bot
      // was down or the monitor was restarting, never being cleared (#1013).
      setTwitchChannelLive(loginKey, liveStream !== undefined);

      if (liveStream) {
        await withLoginLock(loginKey, (isCurrent) =>
          handleLiveStreamerOnStartup(liveStates, withRecordedMessage(liveStates, streamer), liveStream, groupsWithChanges, isCurrent));
      } else if (streamer.discord_message_id) {
        await withLoginLock(loginKey, (isCurrent) => handleOfflineStreamerOnStartup(streamer, groupsWithChanges, isCurrent));
      }
    }).map((work) => work.catch((err: unknown) => log.error('Startup reconciliation failed for a streamer:', err))),
  );

  // Each group's MultiTwitch refresh is independent of the others.
  await Promise.allSettled(
    Array.from(groupsWithChanges, (gid) =>
      updateMultitwitch(gid, liveStates).catch((err: unknown) => log.error(`MultiTwitch refresh failed for group ${gid}:`, err))),
  );
}
