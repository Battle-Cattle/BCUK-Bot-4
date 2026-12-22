import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import {
  updatePricingConfigById, insertPricingConfig, savePricingSettingsForStreamer,
  DEFAULT_PRICING_COOLDOWN_SECONDS, DbStreamerEventSub, RewardPricingRow,
} from '../../db';
import { getCustomReward } from '../../twitch/twitchRewardsApi';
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
 * Looks up the reward's live Twitch global cooldown, so pricing's cooldown mirrors it rather than being a separate
 * setting. Never throws: saving a pricing config never fails on a Twitch hiccup.
 * @param streamer - The requesting streamer, whose Twitch token is used for the reward lookup.
 * @param twitchRewardId - Twitch ID of the custom reward being priced.
 * @returns The cooldown in seconds, or null when it couldn't be read (no connection, a failed call, or no such reward).
 */
async function lookupCooldownSeconds(streamer: DbStreamerEventSub, twitchRewardId: string): Promise<number | null> {
  try {
    const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
    if (streamer.twitch_user_id && token) {
      const reward = await getCustomReward(streamer.twitch_user_id, twitchRewardId, token);
      if (reward) return effectiveCooldownSeconds(reward);
    }
  } catch (err) {
    log.warn('Failed to look up live Twitch cooldown while saving pricing config:', err);
  }
  return null;
}

/** The config fields a pricing form submits. */
type PricingFormConfig = Pick<RewardPricingRow, 'enabled' | 'base_cost' | 'max_multiplier' | 'curve' | 'round_to_nearest'>;

/** Why a pricing save was refused: its config is gone, or the page it came from no longer matches what is stored. */
type SaveRefusal = 'pricing_removed' | 'pricing_changed';

/**
 * Saves a pricing form against the configuration it was opened on: `config_id` edits that row only, `config_create`
 * sets up a reward that had none. A form with neither is from before this marker and is refused, so a stale page can
 * stop pricing but never start it.
 * @param streamer - The requesting streamer.
 * @param twitchRewardId - Twitch ID of the custom reward being priced.
 * @param config - The submitted config fields.
 * @param body - Parsed form body, for the `config_id` / `config_create` marker.
 * @returns Null when saved, otherwise the error code to redirect with.
 */
async function savePricingForm(
  streamer: DbStreamerEventSub, twitchRewardId: string, config: PricingFormConfig,
  body: Record<string, string | string[] | undefined>,
): Promise<SaveRefusal | null> {
  const configId = parsePositiveIntId(body.config_id);
  if (configId === null && body.config_create !== '1') return 'pricing_changed';
  const cooldown = await lookupCooldownSeconds(streamer, twitchRewardId);
  if (configId !== null) {
    const updated = await updatePricingConfigById(configId, streamer.id, twitchRewardId, { ...config, cooldown_seconds: cooldown });
    return updated ? null : 'pricing_removed';
  }
  const inserted = await insertPricingConfig(streamer.id, twitchRewardId, {
    ...config, cooldown_seconds: cooldown ?? DEFAULT_PRICING_COOLDOWN_SECONDS,
  });
  return inserted ? null : 'pricing_changed';
}

/**
 * POST /channel-points/rewards/:twitchRewardId/pricing — creates or updates a reward's dynamic
 * pricing config. `cooldown_seconds` is not a form field — it's always derived from the
 * reward's live Twitch global cooldown (see {@link lookupCooldownSeconds}), so it
 * can never drift from the reward's actual Twitch-enforced cooldown.
 * @param req - Express request; reads the `twitchRewardId` route param and `config_id` or `config_create`, `enabled`,
 *   `base_cost`, `max_multiplier`, `curve`, `round_to_nearest` from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=pricing_saved` on success,
 *   or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   the reward ID isn't a valid UUID (`invalid_reward_id`), any config field is invalid
 *   (`invalid_config`), saving fails (`save_failed`), the config the form edited was removed or replaced
 *   (`pricing_removed`), or the page is out of date for a setup (`pricing_changed`).
 */
router.post('/rewards/:twitchRewardId/pricing', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const twitchRewardId = parseRewardIdParam(req.params.twitchRewardId);
    if (twitchRewardId === null) return res.redirect('/channel-points?error=invalid_reward_id');

    const body = req.body as Record<string, string | string[] | undefined>;
    const baseCost = parsePositiveIntId(body.base_cost);
    const maxMultiplier = parseDecimalField(body.max_multiplier, { min: 0 });
    const curve = parseDecimalField(body.curve, { min: 0, exclusive: true });
    const roundToNearest = parseRoundToNearestField(body.round_to_nearest);
    if (baseCost === null || maxMultiplier === null || curve === null || roundToNearest === null) {
      return res.redirect('/channel-points?error=invalid_config');
    }

    const config = {
      enabled: parseCheckboxField(body.enabled), base_cost: baseCost, max_multiplier: maxMultiplier, curve,
      round_to_nearest: roundToNearest,
    };
    // One change of a reward at a time (edits, pricing saves and deletes share the slot), so a save can't write a
    // cooldown read before a newer reward edit landed.
    const refused = await runRewardExclusive(streamer.id, twitchRewardId, async () => {
      const refusal = await savePricingForm(streamer, twitchRewardId, config, body);
      if (refusal) return refusal;

      // Best-effort immediate resync so the reward's Twitch-side cost reflects the new
      // config right away instead of waiting for the next redemption/decay tick.
      try {
        await applyDecayTick(streamer.id, twitchRewardId);
      } catch (err) {
        log.warn('Immediate pricing resync after save failed:', err);
      }
      return null;
    });

    if (refused) return res.redirect(`/channel-points?error=${refused}`);
    res.redirect('/channel-points?success=pricing_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Pricing config save error:', err, basePath: '/channel-points', errorCode: 'save_failed' });
  }
});

/**
 * POST /channel-points/rewards/:twitchRewardId/pricing/delete — turns off dynamic pricing for
 * a reward while keeping the reward itself on Twitch (see `resetAndDeletePricing`, which
 * best-effort resets the Twitch-side cost back to `base_cost` first).
 * @param req - Express request; reads the `twitchRewardId` route param and the `config_id` the form showed.
 * @param res - Express response; redirects to `/channel-points?success=pricing_deleted` on success (also when pricing
 *   was already off), or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   the reward ID isn't a valid UUID (`invalid_reward_id`), the reward now has a different config
 *   (`pricing_changed`), or the delete fails (`delete_failed`).
 */
router.post('/rewards/:twitchRewardId/pricing/delete', requireAuth, csrfProtection, (req, res) =>
  handleRewardDeleteAction(
    req, res,
    async (streamer, twitchRewardId) => {
      // A form without the id disables whatever is there: turning pricing off is the safe direction.
      const configId = parsePositiveIntId((req.body as { config_id?: string | string[] } | undefined)?.config_id) ?? undefined;
      const disabled = await runRewardExclusive(streamer.id, twitchRewardId, () => resetAndDeletePricing(streamer.id, twitchRewardId, configId));
      return disabled ? undefined : 'pricing_changed';
    },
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
