// Sends alerts to the bot owner: a Discord DM through the runtime registered from `index.ts`, and, when Web Push is
// configured, a push notification to the owner's subscribed browsers (`ownerAlertPush.ts`). The
// health watcher that decides when a component's failure or recovery is worth a DM lives in
// `ownerAlertWatcher.ts`.
import { createLogger } from '../shared/logger';
import { createRuntimeRegistry } from '../shared/runtimeRegistry';
import { findOwnerUser } from '../db';
import { ownerPushEnabled } from '../push/ownerPushSender';
import { shareAlertText, sendAlertAsPush } from './ownerAlertPush';

const log = createLogger('OwnerAlerts');

/** Runtime hook injected from `index.ts`, mirroring every other `registerXRuntime` pattern in this codebase (see `twitchRuntime.ts`'s `createRuntimeRegistry`) — avoids a circular import back into `index.ts`/`discordBot.ts`. */
interface OwnerAlertRuntime {
  /**
   * Sends `message` to the bot owner as a Discord DM.
   * @param discordId - The owner's Discord user id to DM.
   * @param message - The alert text to send, or a function returning it. The runtime must call a function
   *   exactly once, as late as possible, after any waiting it does itself (e.g. fetching the Discord user), so
   *   the text reflects the state at the moment of sending. A function returns null to drop the alert as no
   *   longer relevant, and then nothing is sent.
   * @returns Resolves true once the DM has been sent, or false if the message function returned null;
   *   rejects if delivery fails.
   */
  send: (discordId: string, message: string | (() => string | null)) => Promise<boolean>;
  /**
   * Waits until {@link send} can deliver — alerts can be raised during startup (e.g. Twitch
   * reporting a missing bot token) before Discord has finished connecting. Omitted means "always
   * ready".
   * @returns Resolves once ready; rejects if the runtime doesn't become ready in time.
   */
  waitUntilReady?: () => Promise<void>;
}

const runtimeRegistry = createRuntimeRegistry<OwnerAlertRuntime>();

/**
 * Registers the runtime used to DM the bot owner. Call once from `index.ts` after the
 * Discord bot is ready.
 * @param runtime - The {@link OwnerAlertRuntime} to store.
 * @returns void.
 */
export function registerOwnerAlertRuntime(runtime: OwnerAlertRuntime): void {
  runtimeRegistry.register(runtime);
}

/**
 * Caches the last successfully resolved owner Discord ID, so a `findOwnerUser()` failure (e.g.
 * the DB itself being down — the very case the health watcher most needs to alert about) doesn't also
 * prevent the alert from being sent. Cleared to `null` whenever a successful lookup confirms
 * there's no owner row (rather than left stale) — see {@link resolveOwnerDiscordId}.
 */
let cachedOwnerDiscordId: string | null = null;

/**
 * Resolves the Discord ID to DM: a fresh `findOwnerUser()` lookup when it succeeds (also
 * refreshing {@link cachedOwnerDiscordId}), falling back to the last cached ID only if the
 * lookup itself throws (e.g. the DB is down — exactly the case the health watcher needs to still be
 * able to alert about). A successful lookup that finds no owner row is authoritative — it clears
 * the cache and returns null, rather than falling back to a possibly-stale cached ID for an
 * owner that may have just been removed. Returns null (and logs) if there's no cached ID yet to
 * fall back to on a failed lookup.
 * @returns The Discord id to DM, or null if none is available.
 */
export async function resolveOwnerDiscordId(): Promise<string | null> {
  try {
    const owner = await findOwnerUser();
    if (owner) {
      cachedOwnerDiscordId = owner.discord_id;
      return owner.discord_id;
    }
    cachedOwnerDiscordId = null;
    return null;
  } catch (err) {
    log.error('Failed to resolve owner user — falling back to cached ID if any:', err);
    if (!cachedOwnerDiscordId) {
      log.warn('No cached owner ID available — skipping alert.');
      return null;
    }
    return cachedOwnerDiscordId;
  }
}

/**
 * Waits for `runtime` to be ready (see {@link OwnerAlertRuntime.waitUntilReady}), resolves the
 * owner's Discord ID, then — as the last step before the caller sends — confirms the alert is
 * still relevant, so a component that recovered during either wait doesn't get a stale DM. Logs
 * the reason whenever it gives up.
 * @param runtime - The registered owner-alert runtime.
 * @param message - The alert text, used only for logging.
 * @param isStillRelevant - Optional staleness check, run after both waits.
 * @returns The owner's Discord ID to DM, or null if the alert shouldn't be sent.
 */
async function resolveAlertRecipient(runtime: OwnerAlertRuntime, message: string, isStillRelevant?: () => boolean): Promise<string | null> {
  try {
    await runtime.waitUntilReady?.();
  } catch (err) {
    log.error('Owner-alert runtime never became ready — skipping alert:', message, err);
    return null;
  }
  const discordId = await resolveOwnerDiscordId();
  if (discordId && isStillRelevant && !isStillRelevant()) {
    log.info('Owner alert no longer relevant — skipping:', message);
    return null;
  }
  return discordId;
}

/**
 * Prepares the message for the runtime. With a relevance check the message becomes a function that runs the
 * check at the moment the runtime builds the text, and returns null (drop) if it no longer holds.
 * @param message - The alert text, or a function returning it.
 * @param isStillRelevant - Optional staleness check.
 * @returns What to hand the runtime: `message` itself if there is no check and it is already a string or function.
 */
function deferMessage(message: string | (() => string), isStillRelevant?: () => boolean): string | (() => string | null) {
  if (!isStillRelevant) return message;
  return () => {
    if (!isStillRelevant()) return null;
    return typeof message === 'string' ? message : message();
  };
}

/**
 * Sends the alert as a Discord DM, first waiting for the runtime to be ready (see {@link resolveAlertRecipient}). Never
 * throws — a failed DM is logged and swallowed so it can never crash the process (see {@link registerOwnerAlertRuntime}).
 * @param message - The alert text, or a function the runtime calls after its last wait.
 * @param isStillRelevant - Optional check run immediately before sending; false drops the alert as stale.
 * @returns Whether the DM was delivered — false if no runtime is registered, it never became ready, the alert went
 *   stale, the owner ID couldn't be resolved, or the send failed.
 */
async function sendAlertAsDm(message: string | (() => string), isStillRelevant?: () => boolean): Promise<boolean> {
  const runtime = runtimeRegistry.get();
  const label = typeof message === 'string' ? message : '(deferred alert text)';
  if (!runtime) {
    log.warn('No owner-alert runtime registered — skipping alert:', label);
    return false;
  }
  const discordId = await resolveAlertRecipient(runtime, label, isStillRelevant);
  if (!discordId) return false;
  try {
    // The runtime calls a function after its own last wait, just before sending. The relevance check is wrapped
    // into it, so it runs at that same moment and not only before the runtime's wait.
    const sent = await runtime.send(discordId, deferMessage(message, isStillRelevant));
    if (!sent) log.info('Owner alert no longer relevant — skipping:', label);
    return sent;
  } catch (err) {
    log.error('Failed to send owner alert DM:', err);
    return false;
  }
}

/**
 * Sends an alert on both channels at once: the Discord DM, and the push notification when Web Push is configured. The DM
 * is the one that counts: the result is the DM's, so the watcher's retry and catch-up bookkeeping still follow whether
 * the owner got the DM. Push is an extra way to hear about it while Discord is down, and a failure or a hang there changes
 * nothing. Each channel checks relevance at its own send time. A text function is built once and shared by default, so one
 * with side effects is run a single time; with `shareText` false each channel builds its own, as it would alone.
 * @param message - The alert text, or a function building it.
 * @param isStillRelevant - Optional staleness check, run by each channel just before it sends.
 * @param component - Component the alert is about, if known; push uses it to group notifications.
 * @param mode - `waitForPush`: also wait for the push attempt to finish, so the process isn't torn down under it
 *   (true), or leave it running on its own (false). `shareText`: build a text function once for every channel (true) or
 *   once per channel (false).
 * @returns Whether the Discord DM was delivered. Never rejects.
 */
async function dispatchOwnerAlert(
  message: string | (() => string),
  isStillRelevant: (() => boolean) | undefined,
  component: string | undefined,
  mode: { waitForPush: boolean; shareText: boolean },
): Promise<boolean> {
  if (!ownerPushEnabled()) return sendAlertAsDm(message, isStillRelevant);
  const text = typeof message === 'string' || !mode.shareText ? message : shareAlertText(message);
  // Never rejects (sendAlertAsPush catches), so leaving it running can't surface as an unhandled rejection.
  const push = sendAlertAsPush(typeof text === 'string' ? () => text : text, isStillRelevant, component);
  const dm = sendAlertAsDm(text, isStillRelevant);
  if (mode.waitForPush) await push;
  return dm;
}

/**
 * Sends an alert to the bot owner: as a Discord DM and, when Web Push is configured, as a push notification too, so it
 * still arrives while Discord is down. The push goes out at once and doesn't wait for Discord; the result is the DM's.
 * @param message - The alert text to send, or a function returning it, which each channel calls after its own waits
 *   (once in total; the result is shared), so the text can reflect the state at send time.
 * @param isStillRelevant - Optional check run immediately before each channel sends; if it returns false the alert is
 *   dropped as stale on that channel (e.g. a "down" alert for a component that recovered while the send waited).
 * @param component - Component the alert is about, if known; push notifications for one component replace each other.
 * @param options - `shareText: false` makes each channel build a text function itself instead of sharing one build; only
 *   for a function with no side effects, whose result is the same whichever channel calls it (default: shared).
 * @returns Whether the Discord DM was actually delivered — false if it could not be, whatever push did. Never throws.
 */
export async function sendOwnerAlert(
  message: string | (() => string),
  isStillRelevant?: () => boolean,
  component?: string,
  options?: { shareText?: boolean },
): Promise<boolean> {
  return dispatchOwnerAlert(message, isStillRelevant, component, { waitForPush: false, shareText: options?.shareText ?? true });
}

/**
 * Sends a "shutting down" DM to the owner. Call as the first thing `index.ts`'s `shutdown()`
 * does once alerting itself has been turned off (see `stopOwnerAlertWatcher` in `ownerAlertWatcher.ts`) but before
 * any component — including the Discord client this DM itself needs — actually disconnects.
 * Pairs with {@link announceStartup}, sent once the next boot finishes: together they give an
 * explicit before/after pair for a deliberate restart, rather than leaving the owner to
 * reconstruct one from the edge-triggered component alerts (`ownerAlertWatcher.ts`), which lose all memory of a
 * "down" DM the instant the process that sent it exits. Sent as a push notification too when Web Push is configured, and
 * waits for the DM and the push both to finish, so a quick push can't let `shutdown()` disconnect Discord mid-DM.
 * @returns Resolves once every channel's attempt has settled, whether delivered or not — never throws.
 */
export async function announceShutdown(): Promise<void> {
  // Waits for every channel: `shutdown()` disconnects Discord right after this, which would cut off a DM still sending.
  await dispatchOwnerAlert('🟡 Shutting down for a restart.', undefined, undefined, { waitForPush: true, shareText: true });
}

/**
 * Sends a "back online" DM to the owner. Call once every step of `index.ts`'s `main()` has
 * completed. Pairs with {@link announceShutdown}.
 * @returns Resolves once the DM attempt has settled, whether delivered or not — never throws.
 */
export async function announceStartup(): Promise<void> {
  await sendOwnerAlert('🟢 Back online.');
}

/**
 * Test-only: forgets the cached owner Discord ID, so each test starts from a clean slate.
 * @internal
 */
export function __resetOwnerAlertsForTests(): void {
  cachedOwnerDiscordId = null;
}
