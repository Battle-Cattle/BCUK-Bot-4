// Posts a viewer's custom welcome (#1513) on their first chat message of each stream. The database claim is what
// makes it once per stream; everything before it is there so ordinary chat costs no query.
import {
  claimViewerWelcome, getViewerWelcomeMessage, hasViewerWelcome, isViewerWelcomeUsed, releaseViewerWelcome,
} from '../../db';
import type { ViewerWelcomeClaim } from '../../db';
import { getChannelStreamStart, isChannelInOfflineGrace } from '../monitor/twitchMonitor';
import { createRuntimeRegistry } from '../../shared/runtimeRegistry';
import { createLogger } from '../../shared/logger';
import { twitchChannelLinkChangedSince, twitchChannelLinksGeneration } from '../../shared/twitchChannelLinkEvents';
import { createCooldownGate } from '../../commands/cooldownGate';
import { resolveDiscordIdForTwitchChannel, resolveStreamerIdForDiscordId } from '../twitchChannelResolution';

/** The least time between two welcome claims in one channel, so a rush of chatters can't fill the shared send queue. */
const CHANNEL_GAP_MS = 5_000;

/** The chat send a welcome needs: one that can still drop the message in the send queue, and says when it goes out. */
export interface WelcomeSendRuntime {
  send: (channel: string, message: string, stillWanted: () => Promise<boolean>, onSent: () => void) => Promise<void>;
}

const log = createLogger('Welcome');
const welcomeRuntime = createRuntimeRegistry<WelcomeSendRuntime>();
const channelGate = createCooldownGate(CHANNEL_GAP_MS);
/** Whose reservation each channel's gap currently is, so an attempt only releases its own. */
const latestReservation = new Map<string, symbol>();
/** Viewers already dealt with in each streamer's current stream, which is identified by its start time. */
const welcomed = new Map<number, { stream: number; viewers: Set<string> }>();

/**
 * Stores the Twitch chat runtime that posts welcomes. Call once from index.ts.
 * @param runtime - Twitch runtime whose `send` posts chat messages.
 */
export function registerWelcomeTwitchRuntime(runtime: WelcomeSendRuntime): void {
  welcomeRuntime.register(runtime);
}

/**
 * Gets the set of viewers already dealt with in a stream, starting an empty one when the stream has changed.
 * @param streamerId - The streamer's `streamer.id`.
 * @param stream - The current stream's start time in epoch ms.
 * @returns The set, to read and add to.
 */
function viewersWelcomed(streamerId: number, stream: number): Set<string> {
  let entry = welcomed.get(streamerId);
  if (entry?.stream !== stream) {
    entry = { stream, viewers: new Set() };
    welcomed.set(streamerId, entry);
  }
  return entry.viewers;
}

/**
 * Reads the start of the channel's live stream, treating the offline grace period as not live.
 * @param channel - Normalized Twitch channel.
 * @returns The stream's start time, or null when there is no stream to welcome into.
 */
function liveStreamStart(channel: string): Date | null {
  return isChannelInOfflineGrace(channel) ? null : getChannelStreamStart(channel);
}

/**
 * Reports whether a claimed welcome should still be posted, asked as it leaves the send queue.
 * @param channel - Normalized Twitch channel it was claimed for.
 * @param streamerId - The streamer whose welcome it is.
 * @param twitchUserId - Twitch user ID of the viewer.
 * @param claimed - The message text and the start of the stream it was claimed for.
 * @returns False once the message was changed, removed or switched off, the channel was relinked or the stream ended.
 */
async function isStillWanted(
  channel: string, streamerId: number, twitchUserId: string, claimed: { message: string; startedAt: Date },
): Promise<boolean> {
  const links = twitchChannelLinksGeneration();
  const discordId = await resolveDiscordIdForTwitchChannel(channel);
  if ((await resolveStreamerIdForDiscordId(discordId)) !== streamerId) return false;
  // Read after the lookups above, so a withdrawal made while they ran is still honoured.
  if ((await getViewerWelcomeMessage(streamerId, twitchUserId)) !== claimed.message) return false;
  // Last, so nothing is awaited between seeing the stream live and sending.
  // A relink made while anything above was awaited rejects too. A null ID resolves to no streamer, so was refused above.
  return !twitchChannelLinkChangedSince(discordId!, links) && liveStreamStart(channel)?.getTime() === claimed.startedAt.getTime();
}

/** A claimed welcome on its way to chat. */
interface ClaimedWelcome {
  channel: string;
  streamerId: number;
  twitchUserId: string;
  message: string;
  /** Start of the stream it was claimed for. */
  startedAt: Date;
  /** The claim's token, which gives it back. */
  token: string;
}

/**
 * Gives back the claim of a welcome none of which was posted, so a later message tries it again. A failure is
 * logged, not thrown, leaving the welcome used.
 * @param welcome - The welcome that was not sent.
 */
async function giveBack({ streamerId, twitchUserId, startedAt, token }: ClaimedWelcome): Promise<void> {
  try {
    // Forgotten below even when nothing matched: the row may have been deleted, and if another claim holds it
    // instead, the next message's claim finds that.
    await releaseViewerWelcome(streamerId, twitchUserId, startedAt, token);
    // Read directly: viewersWelcomed() would start the old stream's set over if a new one has begun.
    const entry = welcomed.get(streamerId);
    if (entry?.stream === startedAt.getTime()) entry.viewers.delete(twitchUserId);
  } catch (err) {
    log.error(`Could not release the welcome claim for viewer ${twitchUserId} of streamer ${streamerId}:`, err);
  }
}

/**
 * Posts a claimed welcome, giving the claim back when it is dropped or fails with nothing posted.
 * @param runtime - Chat runtime that sends it.
 * @param welcome - The claimed welcome.
 * @throws If the check or the send fails.
 */
async function sendClaimed(runtime: WelcomeSendRuntime, welcome: ClaimedWelcome): Promise<void> {
  const { channel, streamerId, twitchUserId, message, startedAt } = welcome;
  // A long message goes out in several lines, so one posted line is enough to keep the claim.
  // An object, as the compiler doesn't see the callback's assignment to a local.
  const posted = { any: false };
  try {
    await runtime.send(
      channel, message, () => isStillWanted(channel, streamerId, twitchUserId, { message, startedAt }), () => { posted.any = true; },
    );
  } finally {
    if (!posted.any) await giveBack(welcome);
  }
}

/**
 * Posts the sender's welcome message if this is their first message of the channel's live stream. Does nothing
 * while the channel is offline, when welcomes are off or when the viewer has no message. A viewer held back by
 * the channel gap is welcomed on a later message, as is one whose claim found welcomes off or no message.
 * A claimed welcome is dropped if, by the time it leaves the send queue, that stream has ended or the message
 * has been changed, removed or switched off, or the channel relinked. A welcome dropped or failed with nothing
 * posted gives its claim back and is tried on a later message. One partly posted is not tried again that stream.
 * @param channel - Normalized Twitch channel the message arrived in.
 * @param streamerId - The channel's `streamer.id`, or null when it isn't linked to a streamer.
 * @param twitchUserId - Twitch user ID of the sender.
 * @param channelId - Twitch user ID of the channel the message was sent in.
 * @returns A promise that resolves once any welcome has been sent.
 * @throws If the claim or the send fails.
 */
export async function welcomeOnFirstMessage(
  channel: string, streamerId: number | null, twitchUserId: string, channelId: string | null,
): Promise<void> {
  if (streamerId === null || !(await hasViewerWelcome(streamerId, twitchUserId))) return;
  const startedAt = liveStreamStart(channel);
  const runtime = welcomeRuntime.get();
  if (!startedAt || !runtime) return;
  const viewers = viewersWelcomed(streamerId, startedAt.getTime());
  if (viewers.has(twitchUserId) || !channelGate.tryClaim(channel)) return;
  // Added before the claim is awaited, so a second message from the viewer doesn't use up the channel gap.
  viewers.add(twitchUserId);
  const reservation = Symbol(twitchUserId);
  latestReservation.set(channel, reservation);
  let claim: ViewerWelcomeClaim | null;
  try {
    claim = await claimViewerWelcome(streamerId, twitchUserId, startedAt, channelId);
  } catch (err) {
    viewers.delete(twitchUserId);
    throw err;
  }
  if (claim === null) {
    // Nothing to post, typically a viewer welcomed before a restart, so the next viewer needn't wait.
    // A later viewer may have reserved the gap while the claim ran, and theirs is left alone.
    if (latestReservation.get(channel) === reservation) channelGate.forget(channel);
    // Welcomes switched off or the message removed, not a welcome already used: try again on a later message.
    // A failed read leaves it unknown, so that too is tried again.
    let used = false;
    try {
      used = await isViewerWelcomeUsed(streamerId, twitchUserId, startedAt);
    } finally {
      if (!used) viewers.delete(twitchUserId);
    }
    return;
  }
  await sendClaimed(runtime, { channel, streamerId, twitchUserId, startedAt, ...claim });
}
