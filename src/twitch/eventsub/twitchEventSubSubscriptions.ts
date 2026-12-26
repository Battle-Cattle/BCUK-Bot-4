import { createLogger } from '../../shared/logger';
import { getAllEventSubStreamers, getEnabledAlertEventTypesBatch, getStreamerById } from '../../db';
import type { DbStreamerEventSub, EventSubConfig, AlertEventType } from '../../db';
import { getUsers } from '../twitchApi';
import { getActiveChannels } from '../twitchChannelMembership';
import { normalizeTwitchChannelName } from '../twitchChannelName';
import { listEventSubSubscriptions, deleteEventSubSubscription } from './twitchApiEventSub';
import { getValidToken } from '../twitchUserTokens';
import { SUBSCRIPTION_GROUPS, isGroupEnabled } from './twitchEventSubSubscriptionGroups';
import { conditionsEqual, ensureSubscription, type SubscribeAttempt } from './twitchEventSubCreate';
import {
  formatSubscribeSummary, newSubscribeTally, recordAttempt, type SubscribeTally,
} from './twitchEventSubSummary';
import type { SubscribeOutcome } from './subscribeOutcome';
import { setStreamerInfo } from './twitchEventSubDispatch';

const log = createLogger('EventSub');

/** True if `condition` identifies `uid` as the broadcaster — every {@link SubSpec} in
 *  `SUBSCRIPTION_GROUPS` sets one of these two fields to the target streamer's uid. Used to
 *  filter `listEventSubSubscriptions`' result down to this streamer's own subscriptions: that
 *  call is scoped by the streamer's *user token*, which Twitch also matches against subscriptions
 *  where the token's user is a moderator (e.g. `channel.follow`'s `moderator_user_id`) rather than
 *  the broadcaster — so without this filter, another broadcaster's subscription (on a channel this
 *  streamer moderates) could be mistaken for this streamer's own and wrongly kept or deleted.
 *  @param condition - A listed subscription's condition object.
 *  @param uid - The streamer's Twitch broadcaster user ID.
 *  @returns True if `broadcaster_user_id` or `to_broadcaster_user_id` equals `uid`. */
function isOwnSubscription(condition: Record<string, string>, uid: string): boolean {
  return condition.broadcaster_user_id === uid || condition.to_broadcaster_user_id === uid;
}

/**
 * Deletes subscriptions that shouldn't be active any more: those whose type isn't in
 * `desired` at all (e.g. the streamer turned off raid alerts), and — for types that were
 * freshly (re)created this round — any *other* existing subscription of that same type, i.e.
 * a duplicate left over from a session whose owning process died without calling
 * `StreamerConnection.stop()` (crash, container restart, redeploy). Twitch eventually revokes
 * an orphaned WebSocket subscription on its own, but not instantaneously — until then it stays
 * "enabled" and delivers notifications alongside the new one, double-firing the type's handler
 * for every event (e.g. `handleRedemption` recording two dashboard entries for one redemption).
 * `createSubscriptionsForStreamer` now proactively deletes a stale subscription (bound to a
 * session id other than the live one) before recreating it, so a type only ends up missing from
 * `created` here on a genuine race (another process/tab recreated it between our list and create
 * calls) — in that rare case it's left untouched, since we can't tell which one Twitch considers
 * the live one without risking deleting the subscription actually receiving events.
 *
 * @param uid - Broadcaster's Twitch user ID; used only for logging here — `existing` is already
 *   filtered down to this streamer's own subscriptions by {@link listOwnSubscriptions}.
 * @param desired - Subscription types that should exist after this call.
 * @param created - Type → subscription id for subscriptions freshly created this round (see
 *   {@link createSubscriptionsForStreamer}); a type present here has any other existing
 *   subscription of that type pruned as a stale duplicate.
 * @param userToken - Broadcaster's valid user token; no-ops if null (no token to authenticate with).
 * @param existing - This streamer's own existing subscriptions, already fetched (and filtered via
 *   {@link isOwnSubscription}) by {@link createSubscriptionsForStreamer} via
 *   {@link listOwnSubscriptions} — reused here instead of re-fetching the same paginated Helix
 *   listing a second time for this same subscribe pass.
 * @returns How many subscriptions this call deleted (failed and already-gone ones aren't counted).
 */
async function deleteStaleSubscriptions(
  uid: string, desired: Set<string>, created: ReadonlyMap<string, string>, userToken: string | null,
  existing: ReadonlyArray<{ id: string; type: string; condition: Record<string, string> }>,
): Promise<number> {
  if (!userToken) return 0;
  // Each deletion is isolated (and run concurrently, since they target different
  // subscriptions) so one failure (e.g. a transient Twitch API error) doesn't abort the rest
  // of the cleanup — leaving a still-undeleted stale duplicate would keep delivering
  // notifications and double-firing the type's handler, the exact failure this cleanup targets.
  const staleSubs = existing.filter((sub) => {
    const keptId = created.get(sub.type);
    const isStaleDuplicate = keptId !== undefined && sub.id !== keptId;
    return !desired.has(sub.type) || isStaleDuplicate;
  });
  const results = await Promise.all(
    staleSubs.map((sub) =>
      deleteEventSubSubscription(sub.id, userToken).then((removed) => removed, (err: unknown) => {
        log.error(`Failed to delete subscription ${sub.id} (${sub.type}) for uid ${uid}:`, err);
        return false;
      })),
  );
  return results.filter(Boolean).length;
}

/** Resolves the broadcaster's Twitch user ID. Uses the stored OAuth ID if available;
 *  falls back to a Helix lookup for raid-only streamers (welcome message and/or
 *  auto-shoutout) who haven't connected OAuth.
 *  @param streamer - The streamer's EventSub DB row (stored `twitch_user_id` and `twitch_name`).
 *  @param config - The streamer's event config; the Helix fallback only runs if a raid feature is enabled.
 *  @returns The Twitch user ID, or null if there's no stored ID and no fallback applies or the lookup fails. */
async function resolveBroadcasterId(streamer: DbStreamerEventSub, config: EventSubConfig | null): Promise<string | null> {
  if (streamer.twitch_user_id) return streamer.twitch_user_id;
  if (!config?.raid_enabled && !config?.raid_shoutout_enabled) return null;
  if (!streamer.twitch_name) return null;
  try {
    const users = await getUsers([streamer.twitch_name]);
    return users[0]?.id ?? null;
  } catch (err) {
    log.error(`Failed to resolve Twitch user ID for ${streamer.twitch_name}:`, err);
    return null;
  }
}

/** Data bundle passed to a StreamerConnection for setting up EventSub subscriptions. */
export interface StreamerEventSubData {
  uid: string;
  token: string | null;
  name: string;
  config: EventSubConfig | null;
  streamerId: number;
  /** Event types with an enabled alerts-overlay config row for this streamer. Defaults to
   *  empty when omitted (e.g. by callers that don't care about the alerts overlay). */
  enabledAlerts?: ReadonlySet<AlertEventType>;
}

/** Desired subscription types alongside the ones freshly created this round, keyed by type,
 *  the tally of what happened to each spec, and this streamer's own
 *  existing subscriptions as already fetched (see {@link createSubscriptionsForStreamer}). */
interface SubscriptionResult {
  desired: Set<string>;
  created: Map<string, string>;
  tally: SubscribeTally;
  ownSubscriptions: Array<{ id: string; type: string; condition: Record<string, string> }>;
}

/**
 * The result for a streamer nothing is subscribed for (bot not in their channel, or no token).
 * @returns A fresh, empty {@link SubscriptionResult}.
 */
function emptySubscriptionResult(): SubscriptionResult {
  return { desired: new Set(), created: new Map(), tally: newSubscribeTally(), ownSubscriptions: [] };
}

/**
 * Makes one spec live on `sessionId`, reusing or replacing whatever Twitch already holds for it.
 * @param sessionId - ID of the live EventSub WebSocket session.
 * @param spec - The subscription wanted.
 * @param token - Streamer's user access token.
 * @param name - Streamer's Twitch login, for logging.
 * @param ownSubscriptions - The streamer's subscriptions as listed at the start of the round.
 * @returns The attempt's outcome, the id of the existing subscription now gone (or null), and
 *   whether this call is what removed it.
 */
async function reconcileSpec(
  sessionId: string,
  spec: Parameters<typeof ensureSubscription>[1],
  token: string,
  name: string,
  ownSubscriptions: Awaited<ReturnType<typeof listOwnSubscriptions>>,
): Promise<{ result: SubscribeAttempt; deletedId: string | null; replaced: boolean }> {
  const match = ownSubscriptions.find(
    (sub) => sub.type === spec.type && conditionsEqual(sub.condition, spec.condition),
  );
  const { result, deleted, replaced } = await ensureSubscription(sessionId, spec, token, name, match);
  return { result, deletedId: deleted && match ? match.id : null, replaced };
}

/**
 * Creates all desired EventSub subscriptions for a single streamer. Before creating each spec,
 * checks whether Twitch already has a subscription matching both its type *and* condition
 * exactly: if it's bound to the live `sessionId` and `enabled`, it's kept as-is (no redundant
 * create call); otherwise — bound to any other session id (a duplicate left over from a dead/prior
 * connection, e.g. after `onError`/`forceReconnect` tore down a socket without a clean close, so
 * Twitch hadn't yet revoked its subscriptions) or bound to the live session but not `enabled`
 * (e.g. `authorization_revoked`) — it's deleted first so the fresh create can't 409 against it and
 * leave the *new* session with no working subscription for that spec.
 * @param sessionId - ID of the live EventSub WebSocket session to bind subscriptions to.
 * @param data - The streamer's uid, token, login, config and enabled alert types.
 * @returns The desired-types set, a type → id map of subscriptions actually created (or
 *   confirmed already-live on this session) this round (a type is absent from `created` on a
 *   genuine race — see {@link deleteStaleSubscriptions} — or when the create 409'd, since Twitch
 *   doesn't return the existing id), the per-spec tally, and this streamer's own existing
 *   subscriptions as fetched at the start of this call (with any id already deleted above removed)
 *   — reused by {@link deleteStaleSubscriptions} instead of it re-fetching the same listing.
 */
async function createSubscriptionsForStreamer(
  sessionId: string, data: StreamerEventSubData,
): Promise<SubscriptionResult> {
  const { uid, token, name, config, enabledAlerts = new Set<AlertEventType>() } = data;
  const normalizedName = normalizeTwitchChannelName(name);
  // getActiveChannels() only ever contains normalized names, so a name that fails
  // normalization can never match — skip immediately rather than falling back to an
  // unnormalized key that would just fail the same `.has()` check anyway.
  if (normalizedName === null || !getActiveChannels().has(normalizedName)) {
    log.info(`Skipping EventSub subscriptions for ${name} — bot not in channel`);
    return emptySubscriptionResult();
  }

  if (!token) return emptySubscriptionResult();
  const desired = new Set<string>();
  const created = new Map<string, string>();
  const tally = newSubscribeTally();

  const ownSubscriptions = await listOwnSubscriptions(token, uid, name);
  // Tracks ids ensureSubscription already deleted this round (a stale-session duplicate deleted
  // before recreating) — excluded from the ownSubscriptions snapshot handed to
  // deleteStaleSubscriptions so it doesn't attempt to delete the same (already-gone) id again.
  const deletedThisRound = new Set<string>();

  for (const group of SUBSCRIPTION_GROUPS) {
    if (!isGroupEnabled(group, config, enabledAlerts)) continue;
    for (const spec of group.specs(uid)) {
      desired.add(spec.type);
      const { result, deletedId, replaced } = await reconcileSpec(sessionId, spec, token, name, ownSubscriptions);
      if (deletedId !== null) deletedThisRound.add(deletedId);
      if (result.kind === 'live' && result.id !== null) created.set(spec.type, result.id);
      recordAttempt(tally, spec.type, result, replaced);
    }
  }

  return {
    desired, created, tally,
    ownSubscriptions: ownSubscriptions.filter((sub) => !deletedThisRound.has(sub.id)),
  };
}

/** Fetches existing EventSub subscriptions and filters out any that Twitch returned only because
 *  this streamer moderates a different broadcaster's channel (see {@link isOwnSubscription}).
 *  Returns an empty array (and logs) on failure — callers treat that the same as "nothing exists
 *  yet" and create fresh. Each returned subscription's `status` is Twitch's own subscription state
 *  (see {@link ensureSubscription}) — callers must not assume a matching type/condition/session is
 *  actually receiving notifications without also checking it.
 *  @param token - Streamer's user access token used for the listing.
 *  @param uid - Streamer's Twitch broadcaster user ID to keep subscriptions for.
 *  @param name - Streamer's Twitch login, used only in the failure log.
 *  @returns The streamer's own subscriptions, or an empty array if the listing failed. */
async function listOwnSubscriptions(
  token: string, uid: string, name: string,
): Promise<Array<{ id: string; type: string; condition: Record<string, string>; sessionId?: string; status?: string }>> {
  try {
    const existing = await listEventSubSubscriptions(token);
    return existing.filter((sub) => isOwnSubscription(sub.condition, uid));
  } catch (err) {
    log.error(`Failed to list existing EventSub subscriptions for ${name}:`, err);
    return [];
  }
}


/**
 * Fetches all streamers from the DB, resolves their broadcaster IDs and valid tokens. Alert-gating
 * state for every streamer is fetched in a single batched query (`getEnabledAlertEventTypesBatch`)
 * up front, rather than one query per streamer, mirroring `getAllEventSubStreamers`'s own
 * bulk-JOIN fetch of `streamer_event_config`. Per-streamer token refresh (`getValidToken`) and
 * broadcaster-ID resolution run concurrently across streamers via `Promise.all` — each streamer
 * is independent, so this doesn't wait on one streamer's token refresh before starting the next.
 * @returns Subscription data for every streamer whose broadcaster ID resolved; others are skipped.
 */
export async function loadStreamersForEventSub(): Promise<StreamerEventSubData[]> {
  const streamers = await getAllEventSubStreamers();
  const alertsByStreamer = await getEnabledAlertEventTypesBatch(streamers.map((s) => s.id));
  const resolved = await Promise.all(streamers.map(async (streamer): Promise<StreamerEventSubData | null> => {
    const token = await getValidToken(streamer);
    const config = streamer.config;
    const uid = await resolveBroadcasterId(streamer, config);
    if (!uid) return null;
    const enabledAlerts = alertsByStreamer.get(streamer.id) ?? new Set<AlertEventType>();
    return { uid, token, name: streamer.twitch_name ?? '', config, streamerId: streamer.id, enabledAlerts };
  }));
  return resolved.filter((r): r is StreamerEventSubData => r !== null);
}

/**
 * Re-reads one streamer's stored EventSub token from the DB and returns a currently-valid one,
 * refreshing (and persisting) it via `getValidToken` if it's expired or about to expire — the same
 * token resolution {@link loadStreamersForEventSub} does at startup/reload. Used by a long-lived
 * `StreamerConnection` before re-subscribing on a fresh session, since the token it was handed at
 * construction/reload time can have expired since (user tokens last ~4h).
 * @param streamerId - DB row id of the streamer.
 * @returns A valid access token, or null if the streamer no longer exists or has no usable token.
 */
export async function fetchValidEventSubToken(streamerId: number): Promise<string | null> {
  const streamer = await getStreamerById(streamerId);
  return streamer ? getValidToken(streamer) : null;
}

/** Creates all subscriptions for one streamer on their dedicated session, updates the
 *  dispatch-side streamer map, cleans up stale subscriptions and logs one summary line for the
 *  pass (see {@link formatSubscribeSummary}). Returns how many specs were
 *  desired, how many are actually live, and how many failed transiently (see
 *  {@link SubscribeOutcome}) — `StreamerConnection` needs all three to tell "nothing wanted" or
 *  "every create failed on auth/scope" (stop: retrying can't help until the user reconnects
 *  Twitch) apart from "creates failed on a transient Twitch outage" (keep the connection and retry),
 *  which a single live count would conflate.
 *  @param sessionId - ID of the streamer's dedicated EventSub WebSocket session.
 *  @param data - The streamer's uid, token, login, config, DB id and enabled alert types.
 *  @returns The desired, live and transient-failure spec counts for this pass. */
export async function subscribeForStreamer(
  sessionId: string, data: StreamerEventSubData,
): Promise<SubscribeOutcome> {
  const { uid, token, name, config, streamerId } = data;
  setStreamerInfo(uid, { login: name, streamerId, config });
  const { desired, created, tally, ownSubscriptions } = await createSubscriptionsForStreamer(sessionId, data);
  const pruned = await deleteStaleSubscriptions(uid, desired, created, token, ownSubscriptions);
  const summary = formatSubscribeSummary({ name, sessionId, desired: desired.size, tally, pruned });
  log[summary.level](summary.message);
  return {
    desired: desired.size,
    live: tally.created + tally.kept + tally.existed,
    transientFailures: tally.failed.filter((f) => f.kind === 'transient').length,
  };
}

/**
 * Deletes this streamer's subscriptions bound to `sessionId`. Used when a `StreamerConnection` is
 * stopped while its {@link subscribeForStreamer} call is still in flight: that call can finish
 * creating subscriptions for the now-closed session, which would otherwise stay enabled on Twitch
 * (delivering into a dispatch map that no longer routes them) until Twitch itself notices the
 * socket is gone. Best-effort — a failed listing or delete is logged, never thrown, and each
 * delete is isolated so one failure doesn't skip the rest.
 * @param sessionId - The stopped connection's EventSub session id.
 * @param data - The streamer data the in-flight subscribe call used.
 * @returns Resolves once every delete attempt has settled.
 */
export async function removeSessionSubscriptions(sessionId: string, data: StreamerEventSubData): Promise<void> {
  const { uid, token, name } = data;
  if (!token) return;
  const ownSubscriptions = await listOwnSubscriptions(token, uid, name);
  await Promise.allSettled(
    ownSubscriptions
      .filter((sub) => sub.sessionId === sessionId)
      .map((sub) =>
        deleteEventSubSubscription(sub.id, token).catch((err: unknown) => {
          log.error(`Failed to delete subscription ${sub.id} (${sub.type}) left on stopped session for ${name}:`, err);
        })),
  );
}
