import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import {
  upsertPricingConfig, savePricingSettingsForStreamer, getPricingForReward,
  DEFAULT_PRICING_COOLDOWN_SECONDS, DbStreamerEventSub,
} from '../../db';
import { getCustomRewards } from '../../twitch/twitchRewardsApi';
import { getValidToken } from '../../twitch/twitchUserTokens';
import { parsePositiveIntId, parseRewardIdParam, parseCheckboxField, parseDecimalField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError } from './errorHandling';
import {
  parseRoundToNearestField, effectiveCooldownSeconds, handleRewardDeleteAction,
  NOT_A_STREAMER_REDIRECT,
} from './channelPointsAdminShared';
import { runRewardExclusive } from './channelPointsAdminRewardQueue';
import { applyDecayTick, resetAndDeletePricing } from '../../twitch/pricing/rewardPricingService';

const log = createLogger('ChannelPointsAdminPricingMutations');
export const router = Router();

/**
 * What the reward looks like on Twitch for saving a pricing config: the live cooldown the
 * config should mirror, and the reward's current cost (the fallback for a blank base cost).
 */
interface RewardPricingBasics {
  /** The reward's live Twitch global cooldown, or null when it couldn't be looked up. */
  cooldownSeconds: number | null;
  /** The reward's current Twitch cost, or null when it couldn't be looked up. */
  rewardCost: number | null;
}

/**
 * Looks the reward up on Twitch for saving a pricing config. The cooldown is the reward's live
 * Twitch global cooldown, which keeps pricing's cooldown mirroring the reward's real Twitch
 * cooldown instead of a separately-edited value. Never throws — a failed lookup returns null for
 * both, so saving a pricing config never fails on a Twitch hiccup; the caller then keeps the
 * config's stored cooldown, read after this call so a concurrent change isn't overwritten.
 * @param streamer - The requesting streamer, whose Twitch token is used for the reward lookup.
 * @param twitchRewardId - Twitch ID of the custom reward being priced.
 * @returns The reward's live cooldown in seconds and its Twitch cost, each null when the lookup failed or the reward wasn't found.
 */
async function resolveRewardForPricing(
  streamer: DbStreamerEventSub, twitchRewardId: string,
): Promise<RewardPricingBasics> {
  try {
    const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
    if (streamer.twitch_user_id && token) {
      const rewards = await getCustomRewards(streamer.twitch_user_id, token);
      const reward = rewards.find((r) => r.id === twitchRewardId);
      if (reward) return { cooldownSeconds: effectiveCooldownSeconds(reward), rewardCost: reward.cost };
    }
  } catch (err) {
    log.warn('Failed to look up live Twitch cooldown while saving pricing config:', err);
  }
  return { cooldownSeconds: null, rewardCost: null };
}

/**
 * Parses one pricing number where a blank field is allowed: blank means "use the fallback".
 * @param raw - Raw form value (an array when the field was repeated).
 * @param parse - Parser for a supplied value; returns null when it is invalid.
 * @param fallback - The value to use when the field is blank (null when there is none).
 * @returns The parsed value, the fallback when blank, or null when the value is invalid or there is nothing to fall back on.
 */
function parseOrFallback(raw: string | string[] | undefined, parse: (v: string | string[] | undefined) => number | null, fallback: number | null): number | null {
  const blank = raw === undefined || (typeof raw === 'string' && raw.trim() === '');
  return blank ? fallback : parse(raw);
}

/**
 * Parses the numbers of a pricing config form. A blank base cost, max multiplier or curve keeps the
 * existing config's value; a reward with no config yet falls back to its Twitch cost, 1 and 1 (what
 * the form prefills), so saving never forces unrelated fields to be filled in.
 * @param body - Parsed pricing form body.
 * @param existing - The reward's current pricing config, or null when it has none.
 * @param rewardCost - The reward's current Twitch cost, or null when it couldn't be looked up.
 * @returns The validated config numbers, or null when a supplied value is invalid or a blank has nothing to fall back on.
 */
function parsePricingConfig(
  body: Record<string, string | string[] | undefined>, existing: { base_cost: number; max_multiplier: number; curve: number } | null, rewardCost: number | null,
): { baseCost: number; maxMultiplier: number; curve: number; roundToNearest: number } | null {
  const baseCost = parseOrFallback(body.base_cost, parsePositiveIntId, existing?.base_cost ?? rewardCost);
  const maxMultiplier = parseOrFallback(body.max_multiplier, (v) => parseDecimalField(v, { min: 0 }), existing?.max_multiplier ?? 1);
  const curve = parseOrFallback(body.curve, (v) => parseDecimalField(v, { min: 0, exclusive: true }), existing?.curve ?? 1);
  const roundToNearest = parseRoundToNearestField(body.round_to_nearest);
  if (baseCost === null || maxMultiplier === null || curve === null || roundToNearest === null) return null;
  return { baseCost, maxMultiplier, curve, roundToNearest };
}

/**
 * Validates and saves one reward's pricing config, then resyncs the reward's Twitch cost best-effort. Blank fields keep the
 * stored value (read again after the Twitch lookup, which can take a while), then fall back to the reward's Twitch cost, 1 and 1.
 * @param streamer - The streamer who owns the reward, with the token to look it up on Twitch.
 * @param twitchRewardId - Twitch UUID of the reward.
 * @param body - Parsed pricing form body.
 * @returns `invalid_config` when a field is invalid, otherwise null once the config is saved.
 */
async function savePricing(streamer: DbStreamerEventSub, twitchRewardId: string, body: Record<string, string | string[] | undefined>): Promise<string | null> {
  const existing = await getPricingForReward(streamer.id, twitchRewardId);
  // Validate the form first (a dummy cost stands in for the Twitch one), so an invalid submit costs no Twitch call.
  if (!parsePricingConfig(body, existing, 1)) return 'invalid_config';
  const { cooldownSeconds: liveCooldown, rewardCost } = await resolveRewardForPricing(streamer, twitchRewardId);
  // Read the config again now the Twitch call is over: a blank field and a failed lookup both keep the stored value.
  const latest = await getPricingForReward(streamer.id, twitchRewardId);
  const config = parsePricingConfig(body, latest, rewardCost);
  if (!config) return 'invalid_config';
  const cooldownSeconds = liveCooldown ?? latest?.cooldown_seconds ?? DEFAULT_PRICING_COOLDOWN_SECONDS;
  const { baseCost, maxMultiplier, curve, roundToNearest } = config;
  await upsertPricingConfig(streamer.id, twitchRewardId, {
    enabled: parseCheckboxField(body.enabled), base_cost: baseCost, cooldown_seconds: cooldownSeconds, max_multiplier: maxMultiplier, curve,
    round_to_nearest: roundToNearest,
  });
  // Best-effort immediate resync so the reward's Twitch-side cost reflects the new
  // config right away instead of waiting for the next redemption/decay tick.
  try {
    await applyDecayTick(streamer.id, twitchRewardId);
  } catch (err) {
    log.warn('Immediate pricing resync after save failed:', err);
  }
  return null;
}

/**
 * POST /channel-points/rewards/:twitchRewardId/pricing — creates or updates a reward's dynamic
 * pricing config. `cooldown_seconds` is not a form field — it's always derived from the
 * reward's live Twitch global cooldown (see {@link resolveRewardForPricing}), so it
 * can never drift from the reward's actual Twitch-enforced cooldown.
 * @param req - Express request; reads the `twitchRewardId` route param and `enabled`,
 *   `base_cost`, `max_multiplier`, `curve`, `round_to_nearest` from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=pricing_saved` on success,
 *   or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   the reward ID isn't a valid UUID (`invalid_reward_id`), any config field is invalid
 *   (`invalid_config`), or saving fails (`save_failed`).
 */
router.post('/rewards/:twitchRewardId/pricing', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const twitchRewardId = parseRewardIdParam(req.params.twitchRewardId);
    if (twitchRewardId === null) return res.redirect('/channel-points?error=invalid_reward_id');

    // One change of a reward at a time, so the config read below can't be replaced by a newer edit or delete before the upsert.
    const failure = await runRewardExclusive(streamer.id, twitchRewardId, () => savePricing(streamer, twitchRewardId, req.body as Record<string, string | string[] | undefined>));
    if (failure) return res.redirect(`/channel-points?error=${failure}`);
    res.redirect('/channel-points?success=pricing_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Pricing config save error:', err, basePath: '/channel-points', errorCode: 'save_failed' });
  }
});

/**
 * POST /channel-points/rewards/:twitchRewardId/pricing/delete — turns off dynamic pricing for
 * a reward while keeping the reward itself on Twitch (see `resetAndDeletePricing`, which
 * best-effort resets the Twitch-side cost back to `base_cost` first).
 * @param req - Express request; reads the `twitchRewardId` route param.
 * @param res - Express response; redirects to `/channel-points?success=pricing_deleted` on success,
 *   or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   the reward ID isn't a valid UUID (`invalid_reward_id`), or the delete fails (`delete_failed`).
 */
router.post('/rewards/:twitchRewardId/pricing/delete', requireAuth, csrfProtection, (req, res) =>
  handleRewardDeleteAction(
    req, res,
    (streamer, twitchRewardId) => runRewardExclusive(streamer.id, twitchRewardId, () => resetAndDeletePricing(streamer.id, twitchRewardId)),
    { log, successCode: 'pricing_deleted', errorLogLabel: 'Pricing config delete error:', errorCode: 'delete_failed' },
  ));

/**
 * POST /channel-points/settings/pricing — updates the streamer's own dynamic-pricing settings
 * (decay half-life and time-to-max-demand multiplier), shared by every one of their rewards'
 * demand calculations.
 * @param req - Express request; reads `half_life_minutes` and `time_to_max_multiplier` from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=pricing_settings_saved` on
 *   success, or to `/channel-points?error=<code>` if the requester isn't a streamer
 *   (`not_a_streamer`), a field is invalid (`invalid_settings`), or saving fails (`save_failed`).
 */
router.post('/settings/pricing', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const body = req.body as Record<string, string | string[] | undefined>;
    const halfLifeMinutes = parseDecimalField(body.half_life_minutes, { min: 0, exclusive: true });
    const timeToMaxMultiplier = parseDecimalField(body.time_to_max_multiplier, { min: 0, exclusive: true });
    if (halfLifeMinutes === null || timeToMaxMultiplier === null) {
      return res.redirect('/channel-points?error=invalid_settings');
    }

    // A sub-30-second value rounds to 0, which the DB rejects (half_life_seconds > 0) — catch
    // that here so it reports as invalid_settings instead of an opaque save_failed.
    const halfLifeSeconds = Math.round(halfLifeMinutes * 60);
    if (halfLifeSeconds < 1) {
      return res.redirect('/channel-points?error=invalid_settings');
    }

    await savePricingSettingsForStreamer(streamer.id, {
      half_life_seconds: halfLifeSeconds,
      time_to_max_multiplier: timeToMaxMultiplier,
    });

    res.redirect('/channel-points?success=pricing_settings_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Pricing settings save error:', err, basePath: '/channel-points', errorCode: 'save_failed' });
  }
});
