import { Router, type Request, type Response } from 'express';
import { createLogger } from '../../shared/logger';
import { createMutationQueue } from '../../shared/mutationQueue';
import { VAPID_PUBLIC_KEY, WEB_PUSH_ENABLED } from '../../shared/config';
import {
  upsertPushSubscription,
  deleteUserPushSubscription,
  countPushSubscriptionsForUser,
  hashPushEndpoint,
} from '../../db';
import { deriveVapidKeyId } from '../../push/vapidKeyId';
import { sendOwnerPush } from '../../push/ownerPushSender';
import { csrfProtection } from '../csrf';
import { requireOwnerJson } from '../middleware';
import { validateSubscribeBody, validateUnsubscribeBody, userAgentLabel } from './pushSubscriptionValidation';

// Owner push subscription routes (#1251, part 4/7), mounted under `/api` behind `requireAuthJson`. Only the bot owner can
// subscribe a browser: there is no access level and no guild context, as the owner is global (`requireOwnerJson`).
//
// The per-user queue and the /test cooldown are in memory, which is fine because production runs exactly one bot process
// (see "Single instance only" in the root CLAUDE.md). A change that assumes more than one instance needs a design decision.

const log = createLogger('PushSubscriptions');
const router = Router();

/** Most subscriptions (browsers) one owner may have under the current VAPID key. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
/** How long a subscribe waits for its turn plus its database work before giving up, in milliseconds. */
const SUBSCRIBE_TIMEOUT_MS = 5_000;
/** Minimum time between two test notifications from one user, in milliseconds. */
export const PUSH_TEST_COOLDOWN_MS = 30_000;

/** Serialises each user's subscribes, so the cap check and the insert can't interleave with another subscribe. */
const subscribeQueue = createMutationQueue();
/** When each user's last test notification was claimed (epoch milliseconds), by Discord snowflake. */
const lastTestAt = new Map<string, number>();

/**
 * Answers a JSON error in the shape the other `/api` routes use.
 * @param res - Express response.
 * @param status - HTTP status to answer with.
 * @param error - Stable machine-readable error code.
 * @param extra - Further fields to include in the body.
 */
function sendError(res: Response, status: number, error: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ ok: false, error, ...extra });
}

/**
 * Gets the signed-in user's Discord id. `requireAuthJson` has already run, so a user is always present; the 401 is a fallback.
 * @param req - Express request.
 * @param res - Express response, used for the fallback 401.
 * @returns Discord snowflake of the session user, or null when the response has been sent.
 */
function sessionDiscordId(req: Request, res: Response): string | null {
  const discordId = req.session.user?.discordId ?? null;
  if (!discordId) sendError(res, 401, 'unauthenticated');
  return discordId;
}

/**
 * Answers 503 `push_disabled` when Web Push isn't configured.
 * @param res - Express response.
 * @returns True when it answered, so the handler should stop.
 */
function refuseIfPushDisabled(res: Response): boolean {
  if (WEB_PUSH_ENABLED) return false;
  sendError(res, 503, 'push_disabled');
  return true;
}

/**
 * Short, non-reversible tag for log lines: the endpoint URL is a capability URL and never logged.
 * @param endpointHash - SHA-256 hex of the endpoint.
 * @returns The first 12 characters of the hash.
 */
function shortHash(endpointHash: string): string {
  return endpointHash.slice(0, 12);
}

/**
 * GET /push/config — whether Web Push is on and the public key the browser must subscribe with. Never includes the private
 * key or the VAPID subject.
 * @param _req - Express request (unused).
 * @param res - Express response; `{ ok: true, enabled, publicKey }`, with `publicKey` null when push is off.
 */
router.get('/push/config', requireOwnerJson, (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, enabled: WEB_PUSH_ENABLED, publicKey: WEB_PUSH_ENABLED ? VAPID_PUBLIC_KEY : null });
});

/**
 * Stores a subscription unless the user is already at the cap, counting and inserting as one step for that user.
 * @param discordId - Discord snowflake of the subscribing owner.
 * @param subscription - The validated subscription.
 * @param label - Short browser label, or null.
 * @param endpointHash - SHA-256 hex of the endpoint.
 * @returns `stored`, or `limit` when the owner already has the maximum under the current key.
 */
async function storeSubscription(
  discordId: string,
  subscription: { endpoint: string; p256dh: string; auth: string },
  label: string | null,
  endpointHash: string,
): Promise<'stored' | 'limit'> {
  const vapidKeyId = deriveVapidKeyId(VAPID_PUBLIC_KEY);
  const others = await countPushSubscriptionsForUser(discordId, vapidKeyId, endpointHash);
  if (others >= MAX_PUSH_SUBSCRIPTIONS_PER_USER) return 'limit';
  await upsertPushSubscription(discordId, { ...subscription, vapidKeyId, userAgentLabel: label });
  return 'stored';
}

/**
 * POST /push/subscribe — stores the browser's push subscription for the signed-in owner. Re-subscribing an endpoint
 * replaces its keys; an endpoint another user held moves to this owner.
 * @param req - Express request; body is `PushSubscription.toJSON()` plus `applicationServerKey`.
 * @param res - Express response; `{ ok: true }`, or 400 `invalid_subscription` / `unsupported_push_service`, 409
 *   `key_mismatch` / `subscription_limit`, 503 `push_disabled`, or 500 `server_error`.
 */
router.post('/push/subscribe', requireOwnerJson, csrfProtection, async (req, res) => {
  if (refuseIfPushDisabled(res)) return;
  const discordId = sessionDiscordId(req, res);
  if (!discordId) return;
  const parsed = validateSubscribeBody(req.body, VAPID_PUBLIC_KEY);
  if (!parsed.ok) {
    sendError(res, parsed.rejection.status, parsed.rejection.error);
    return;
  }
  const endpointHash = hashPushEndpoint(parsed.value.endpoint);
  const label = userAgentLabel(req.get('user-agent'));
  try {
    // `runMany` bounds the queue wait and the work under one deadline, and keeps the user's slot held until the work
    // settles even after the caller has timed out, so a stalled write can't let a second subscribe pass the cap.
    const outcome = await subscribeQueue.runMany(
      [discordId],
      () => storeSubscription(discordId, parsed.value, label, endpointHash),
      SUBSCRIBE_TIMEOUT_MS,
      'Push subscribe',
    );
    if (outcome === 'limit') {
      sendError(res, 409, 'subscription_limit', { max: MAX_PUSH_SUBSCRIPTIONS_PER_USER });
      return;
    }
    log.info(`Stored push subscription ${shortHash(endpointHash)} for ${discordId}`);
    res.json({ ok: true });
  } catch (err) {
    log.error(`Failed to store push subscription ${shortHash(endpointHash)}:`, err);
    sendError(res, 500, 'server_error');
  }
});

/**
 * POST /push/unsubscribe — removes the signed-in owner's own subscription for an endpoint. A missing row answers success
 * (`removed: false`): the sender may already have dropped it after the push service said it was gone, and the answer must
 * not reveal whether another user holds that endpoint. Works while push is off, so rows can always be cleaned up.
 * @param req - Express request; body is `{ endpoint }`.
 * @param res - Express response; `{ ok: true, removed }`, 400 `invalid_subscription`, or 500 `server_error`.
 */
router.post('/push/unsubscribe', requireOwnerJson, csrfProtection, async (req, res) => {
  const discordId = sessionDiscordId(req, res);
  if (!discordId) return;
  const parsed = validateUnsubscribeBody(req.body);
  if (!parsed.ok) {
    sendError(res, parsed.rejection.status, parsed.rejection.error);
    return;
  }
  const endpointHash = hashPushEndpoint(parsed.value);
  try {
    const removed = await deleteUserPushSubscription(discordId, endpointHash);
    log.info(`Push subscription ${shortHash(endpointHash)} removed for ${discordId}: ${removed}`);
    res.json({ ok: true, removed });
  } catch (err) {
    log.error(`Failed to remove push subscription ${shortHash(endpointHash)}:`, err);
    sendError(res, 500, 'server_error');
  }
});

/**
 * Claims the user's test-notification slot, dropping entries whose window has passed.
 * @param discordId - Discord snowflake of the user.
 * @param now - The current time, in epoch milliseconds.
 * @returns 0 when the slot was claimed, otherwise the milliseconds left until the next test is allowed.
 */
function claimTestSlot(discordId: string, now: number): number {
  for (const [id, at] of lastTestAt) {
    if (now - at >= PUSH_TEST_COOLDOWN_MS) lastTestAt.delete(id);
  }
  const last = lastTestAt.get(discordId);
  if (last !== undefined) return PUSH_TEST_COOLDOWN_MS - (now - last);
  lastTestAt.set(discordId, now);
  return 0;
}

/**
 * POST /push/test — sends a test notification to the owner's subscriptions. Goes straight to the push sender, never through
 * `sendOwnerAlert`, so it sends no Discord DM. The cooldown is claimed before the send and kept even when the send fails.
 * @param req - Express request.
 * @param res - Express response; `{ ok: true, delivered }`, 429 `cooldown` (with `Retry-After`), or 503 `push_disabled`.
 *   `delivered` is true when at least one push service accepted it (it goes to every owner subscription).
 */
router.post('/push/test', requireOwnerJson, csrfProtection, async (req, res) => {
  if (refuseIfPushDisabled(res)) return;
  const discordId = sessionDiscordId(req, res);
  if (!discordId) return;
  const waitMs = claimTestSlot(discordId, Date.now());
  if (waitMs > 0) {
    const retryAfterSeconds = Math.ceil(waitMs / 1000);
    res.set('Retry-After', String(retryAfterSeconds));
    sendError(res, 429, 'cooldown', { retryAfterSeconds });
    return;
  }
  const delivered = await sendOwnerPush({
    title: 'BCUK Bot test',
    body: 'Test notification from the web panel.',
    tag: 'owner-push-test',
    url: '/',
  });
  res.json({ ok: true, delivered });
});

/**
 * Test-only: forgets every user's test-notification cooldown.
 * @internal
 */
export function __resetPushTestCooldownForTests(): void {
  lastTestAt.clear();
}

export default router;
