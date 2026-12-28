import { createMutationQueue } from '../shared/mutationQueue';
import { withTimeout } from '../shared/withTimeout';
import { sleep } from '../shared/sleep';

/**
 * Twitch's chat message rate limits (dev.twitch.tv/docs/irc/#rate-limits), per bot account,
 * shared across every channel the bot posts to — not one allowance per channel:
 *
 * - A single rolling 30s window counts every outgoing message, whether the bot is privileged
 *   (moderator/VIP/broadcaster) in the target channel or not — privileged sends still add to
 *   the same count non-privileged sends do.
 * - A non-privileged send is blocked once that count reaches 20 in the window.
 * - A privileged send is *not* blocked by that 20 threshold — it still adds to the same count,
 *   but keeps being allowed until the count reaches the higher ceiling of 100.
 * - Separately, a non-privileged send is capped at 1 message per second *per channel*
 *   (privileged sends are exempt), regardless of how much room the 30s window has left.
 *
 * One consequence: a burst of privileged sends can push the shared 30s count past 20, which
 * then blocks a *non*-privileged send to a completely different channel even though that
 * channel's own per-second floor is untouched — the count is shared account-wide, not scoped
 * to either channel.
 */
const WINDOW_MS = 30_000;

/** Blocks a non-privileged send once the shared 30s count reaches this. */
const NON_PRIVILEGED_LIMIT = 20;

/** Blocks a privileged send once the shared 30s count reaches this — privileged sends aren't blocked by {@link NON_PRIVILEGED_LIMIT}. */
const PRIVILEGED_LIMIT = 100;

/** Minimum spacing between two non-privileged sends to the same channel, independent of the shared 30s count. */
const NON_PRIVILEGED_CHANNEL_FLOOR_MS = 1_000;

/**
 * Caps how many times {@link throttledTwitchSend} re-checks `isPrivileged` before giving up and
 * proceeding with whichever status it last observed. Without this bound, a status that keeps
 * flipping between every check (e.g. the bot's per-channel USERSTATE-derived privilege churning
 * during a busy Shared Chat session) would spin the recheck loop forever — since that loop runs
 * *before* {@link SEND_TIMEOUT_MS} ever applies (that only bounds the final `send()` call), an
 * unbounded loop would never call `send()` at all, and would wedge {@link globalQueue}'s single
 * `'global'` lane for every later send, across every channel and feature, with no error and
 * nothing to log.
 */
const MAX_PRIVILEGE_RECHECKS = 5;

/**
 * Bounds how long a queued `send()` callback may run before {@link throttledTwitchSend} gives up
 * on it and frees {@link globalQueue} for the next send. This guards the callback in general —
 * for the current sole caller, `sendRawChatMessage()`'s underlying `ChatClient#irc.say()` is a
 * synchronous, fire-and-forget IRC write with no ack/flush promise, so this specific call always
 * settles on the same tick and the timeout never actually fires for it; a genuinely stalled
 * socket write on that path shows up only as Twitch never receiving the message, not as a
 * logged timeout. If a caller is ever added whose `send()` can itself hang (e.g. one that awaits
 * a real network round-trip), this is what stops it from wedging every later send, across every
 * channel and feature, forever.
 */
const SEND_TIMEOUT_MS = 10_000;

/** Timestamps (epoch ms) of every send — privileged or not — counted in the current rolling window. */
let sentTimestamps: number[] = [];

/** Per-channel timestamp of the most recent non-privileged send, for {@link NON_PRIVILEGED_CHANNEL_FLOOR_MS}. */
const lastNonPrivilegedSendAtByChannel = new Map<string, number>();

// Twitch's rate limit is per-account, not per-channel, so every send — regardless of target
// channel — contends for the same shared count. A single global queue serializes them; this
// also guarantees sends are never reordered relative to each other, including across channels.
const globalQueue = createMutationQueue<'global'>();

/**
 * Drops entries older than the rolling window from {@link sentTimestamps} (mutated in place).
 * @param now - Current time in epoch ms.
 */
function pruneExpired(now: number): void {
  let oldest = sentTimestamps[0];
  while (oldest !== undefined && now - oldest >= WINDOW_MS) {
    sentTimestamps.shift();
    oldest = sentTimestamps[0];
  }
}

/**
 * Waits until the shared 30s window has room for one more send under `limit`, pruning expired
 * entries first and re-checking after however long the oldest remaining entry takes to age out.
 * @param limit - Maximum sends allowed in the window for this send's privilege level.
 */
async function waitForWindowRoom(limit: number): Promise<void> {
  for (;;) {
    const now = Date.now();
    pruneExpired(now);
    const oldest = sentTimestamps[0];
    if (sentTimestamps.length < limit || oldest === undefined) return;
    await sleep(WINDOW_MS - (now - oldest));
  }
}

/**
 * Waits, if needed, so a non-privileged send to `channel` respects {@link NON_PRIVILEGED_CHANNEL_FLOOR_MS}.
 * @param channel - Twitch channel name the message is about to be sent to.
 */
async function waitForChannelFloor(channel: string): Promise<void> {
  const last = lastNonPrivilegedSendAtByChannel.get(channel);
  if (last === undefined) return;
  const elapsed = Date.now() - last;
  if (elapsed < NON_PRIVILEGED_CHANNEL_FLOOR_MS) await sleep(NON_PRIVILEGED_CHANNEL_FLOOR_MS - elapsed);
}

/**
 * Waits out both of `privileged`'s rate-limit constraints for `channel` — the shared 30s window
 * (at the privileged or non-privileged ceiling) and, if non-privileged, the per-channel floor.
 * @param privileged - Whether the send is currently classified as moderator/VIP/broadcaster.
 * @param channel - Normalized Twitch channel the send is targeting.
 * @returns Resolves once both applicable constraints are satisfied.
 */
async function waitForRateLimit(privileged: boolean, channel: string): Promise<void> {
  await waitForWindowRoom(privileged ? PRIVILEGED_LIMIT : NON_PRIVILEGED_LIMIT);
  if (!privileged) await waitForChannelFloor(channel);
}

/**
 * Runs the caller's last-moment check. Privilege can change while it is awaited, so a changed status waits out
 * that status's limits and asks again, the answer before the wait being stale by then. Bounded by
 * {@link MAX_PRIVILEGE_RECHECKS}; a status still changing after that drops the send.
 * @param channel - Normalized Twitch channel the send is targeting.
 * @param isPrivileged - See {@link throttledTwitchSend}.
 * @param privileged - The status the limits have been waited out for.
 * @param stillWanted - The caller's check.
 * @returns The status to account the send under, or null when it is not to be sent.
 */
async function checkStillWanted(
  channel: string, isPrivileged: () => boolean, privileged: boolean, stillWanted: () => Promise<boolean>,
): Promise<boolean | null> {
  let waitedFor = privileged;
  for (let attempt = 0; attempt < MAX_PRIVILEGE_RECHECKS; attempt++) {
    if (!(await withTimeout(stillWanted(), SEND_TIMEOUT_MS, 'Twitch send check'))) return null;
    const current = isPrivileged();
    if (current === waitedFor) return current;
    waitedFor = current;
    await waitForRateLimit(current, channel);
  }
  return null;
}

/** Re-exported so existing importers of `withTimeout` from this module keep working unchanged. */
export { withTimeout };

/**
 * Runs `send` for `channel`, waiting as needed for Twitch's global per-account rate limit to
 * have room first (see the module doc for exactly how the shared window and per-channel floor
 * interact). Calls are serialized on a single global queue, so they always run in the order
 * they were enqueued, regardless of which channel each one targets.
 * @param channel - Normalized Twitch channel name the send is targeting.
 * @param isPrivileged - Resolves whether the bot currently has moderator/VIP/broadcaster status
 *   in `channel`. Called right before the window/floor checks (not at enqueue time), since this
 *   call may have been waiting behind others — the same reason `send` rechecks the connection
 *   itself rather than trusting a snapshot taken before it was queued. Re-checked again after
 *   each wait and the checks re-run under the refreshed status if it changed, since the wait
 *   itself (up to the full 30s window) is another window for status to change again — bounded by
 *   {@link MAX_PRIVILEGE_RECHECKS} so a status that never stops changing can't spin this forever.
 * @param send - Performs the actual send, bounded by {@link SEND_TIMEOUT_MS} so a stalled send
 *   can't wedge the queue forever. Rejecting (including via that timeout) doesn't affect the
 *   timing of later queued sends.
 * @param stillWanted - Optional check made once the send's turn has come, before it is counted against
 *   either limit; resolving false skips `send`. Bounded by {@link SEND_TIMEOUT_MS} too, and a check that
 *   times out or rejects never sends.
 * @returns True once `send` has run, false if `stillWanted` skipped it; rejects with whatever either
 *   callback rejected with, including a timeout error if it didn't settle in time.
 */
export async function throttledTwitchSend(
  channel: string, isPrivileged: () => boolean, send: () => Promise<void>, stillWanted?: () => Promise<boolean>,
): Promise<boolean> {
  return globalQueue.run('global', async () => {
    let privileged = isPrivileged();
    for (let attempt = 0; attempt < MAX_PRIVILEGE_RECHECKS; attempt++) {
      await waitForRateLimit(privileged, channel);

      // The wait above can itself take a while (up to the full 30s window), so status may have
      // changed again while waiting. Loop under the refreshed status until a pass finds it
      // unchanged from what it started with — i.e. nothing to re-wait for. Gives up after
      // MAX_PRIVILEGE_RECHECKS and proceeds with the last-observed status rather than waiting
      // forever — see the constant's doc for why an unbounded loop here is unsafe.
      const recheck = isPrivileged();
      if (recheck === privileged) break;
      privileged = recheck;

      // A change caught on the very last allowed attempt would otherwise fall out of the loop
      // without ever waiting under this newest status's own limit/floor — apply it once here so
      // giving up on rechecking can't also skip the rate limit for whichever status we settle on.
      if (attempt === MAX_PRIVILEGE_RECHECKS - 1) await waitForRateLimit(privileged, channel);
    }

    if (stillWanted) {
      const checked = await checkStillWanted(channel, isPrivileged, privileged, stillWanted);
      if (checked === null) return false;
      privileged = checked;
    }

    const sentAt = Date.now();
    sentTimestamps.push(sentAt);
    if (!privileged) lastNonPrivilegedSendAtByChannel.set(channel, sentAt);

    await withTimeout(send(), SEND_TIMEOUT_MS, 'Twitch send');
    return true;
  });
}

/**
 * Test-only: clears all rate-limit state so each test starts from a clean slate.
 * @internal
 */
export function __resetTwitchSendQueueForTests(): void {
  sentTimestamps = [];
  lastNonPrivilegedSendAtByChannel.clear();
}
