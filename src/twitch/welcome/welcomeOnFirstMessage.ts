// Posts a viewer's custom welcome (#1513) on their first chat message of each stream. The database claim is what
// makes it once per stream; everything before it is there so ordinary chat costs no query.
import { claimViewerWelcome, hasViewerWelcome } from '../../db';
import { getChannelStreamStart, isChannelInOfflineGrace } from '../monitor/twitchMonitor';
import { createRuntimeRegistry } from '../../shared/runtimeRegistry';
import { createCooldownGate } from '../../commands/cooldownGate';
import type { TwitchSendRuntime } from '../../commands/twitchRuntime';

/** The least time between two welcome claims in one channel, so a rush of chatters can't fill the shared send queue. */
const CHANNEL_GAP_MS = 5_000;

const welcomeRuntime = createRuntimeRegistry<TwitchSendRuntime>();
const channelGate = createCooldownGate(CHANNEL_GAP_MS);
/** Whose reservation each channel's gap currently is, so an attempt only releases its own. */
const latestReservation = new Map<string, symbol>();
/** Viewers already dealt with in each streamer's current stream, which is identified by its start time. */
const welcomed = new Map<number, { stream: number; viewers: Set<string> }>();

/**
 * Stores the Twitch chat runtime that posts welcomes. Call once from index.ts.
 * @param runtime - Twitch runtime whose `send` posts chat messages.
 */
export function registerWelcomeTwitchRuntime(runtime: TwitchSendRuntime): void {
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
 * Posts the sender's welcome message if this is their first message of the channel's live stream. Does nothing
 * while the channel is offline, when welcomes are off or when the viewer has no message. A viewer held back by
 * the channel gap is welcomed on a later message. A send that fails is not tried again that stream.
 * @param channel - Normalized Twitch channel the message arrived in.
 * @param streamerId - The channel's `streamer.id`, or null when it isn't linked to a streamer.
 * @param twitchUserId - Twitch user ID of the sender.
 * @returns A promise that resolves once any welcome has been sent.
 * @throws If the claim or the send fails.
 */
export async function welcomeOnFirstMessage(channel: string, streamerId: number | null, twitchUserId: string): Promise<void> {
  if (streamerId === null || !(await hasViewerWelcome(streamerId, twitchUserId))) return;
  const startedAt = isChannelInOfflineGrace(channel) ? null : getChannelStreamStart(channel);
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
    message = await claimViewerWelcome(streamerId, twitchUserId, startedAt);
  } catch (err) {
    viewers.delete(twitchUserId);
    throw err;
  }
  if (message === null) {
    // Nothing to post, typically a viewer welcomed before a restart, so the next viewer needn't wait.
    // A later viewer may have reserved the gap while the claim ran, and theirs is left alone.
    if (latestReservation.get(channel) === reservation) channelGate.forget(channel);
    return;
  }
  await runtime.send(channel, message);
}
