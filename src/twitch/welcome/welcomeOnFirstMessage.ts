// Posts a viewer's custom welcome (#1513) on their first chat message of each stream. The database claim is what
// makes it once per stream; everything before it is there so ordinary chat costs no query.
import { claimViewerWelcome, getViewerWelcomeMessage, hasViewerWelcome, isViewerWelcomeUsed } from '../../db';
import { getChannelStreamStart, isChannelInOfflineGrace } from '../monitor/twitchMonitor';
import { createRuntimeRegistry } from '../../shared/runtimeRegistry';
import { twitchChannelLinksGeneration } from '../../shared/twitchChannelLinkEvents';
import { createCooldownGate } from '../../commands/cooldownGate';
import { resolveDiscordIdForTwitchChannel, resolveStreamerIdForDiscordId } from '../twitchChannelResolution';

/** The least time between two welcome claims in one channel, so a rush of chatters can't fill the shared send queue. */
const CHANNEL_GAP_MS = 5_000;

/** The chat send a welcome needs: one that can still drop the message when it leaves the send queue. */
export interface WelcomeSendRuntime {
  send: (channel: string, message: string, stillWanted: () => Promise<boolean>) => Promise<void>;
}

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
  if ((await resolveStreamerIdForDiscordId(await resolveDiscordIdForTwitchChannel(channel))) !== streamerId) return false;
  // Read after the lookups above, so a withdrawal made while they ran is still honoured.
  if ((await getViewerWelcomeMessage(streamerId, twitchUserId)) !== claimed.message) return false;
  // Last, so nothing is awaited between seeing the stream live and sending.
  // A relink made while anything above was awaited rejects too.
  return links === twitchChannelLinksGeneration() && liveStreamStart(channel)?.getTime() === claimed.startedAt.getTime();
}

/**
 * Posts the sender's welcome message if this is their first message of the channel's live stream. Does nothing
 * while the channel is offline, when welcomes are off or when the viewer has no message. A viewer held back by
 * the channel gap is welcomed on a later message, as is one whose claim found welcomes off or no message.
 * A claimed welcome is dropped if, by the time it leaves the send queue, that stream has ended or the message
 * has been changed, removed or switched off, or the channel relinked. A send that fails is not tried again that stream.
 * @param channel - Normalized Twitch channel the message arrived in.
 * @param streamerId - The channel's `streamer.id`, or null when it isn't linked to a streamer.
 * @param twitchUserId - Twitch user ID of the sender.
 * @returns A promise that resolves once any welcome has been sent.
 * @throws If the claim or the send fails.
 * @param channelId - Twitch user ID of the channel the message was sent in.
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
  let message: string | null;
  try {
    message = await claimViewerWelcome(streamerId, twitchUserId, startedAt, channelId);
  } catch (err) {
    viewers.delete(twitchUserId);
    throw err;
  }
  if (message === null) {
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
  await runtime.send(channel, message, () => isStillWanted(channel, streamerId, twitchUserId, { message, startedAt }));
}
