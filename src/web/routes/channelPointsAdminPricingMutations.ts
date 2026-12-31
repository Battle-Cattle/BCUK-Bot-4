import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import {
  updatePricingConfigById, insertPricingConfig, savePricingSettingsForStreamer,
  DEFAULT_PRICING_COOLDOWN_SECONDS, DbStreamerEventSub, RewardPricingEdit,
} from '../../db';
import { getCustomReward, TwitchCustomReward } from '../../twitch/twitchRewardsApi';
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
import { isWelcomeReward, runWelcomeExclusive } from '../../twitch/welcome/welcomeRewardGuard';

const log = createLogger('ChannelPointsAdminPricingMutations');
export const router = Router();

/**
 * Looks up the live Twitch reward, for the cooldown pricing mirrors and the cost a blank first setup starts from.
 * Never throws: saving an existing config never fails on a Twitch hiccup.
 * @param streamer - The requesting streamer, whose Twitch token is used for the reward lookup.
 * @param twitchRewardId - Twitch ID of the custom reward being priced.
 * @returns The reward, or null when it couldn't be read (no connection, a failed call, or no such reward).
 */
async function lookupReward(streamer: DbStreamerEventSub, twitchRewardId: string): Promise<TwitchCustomReward | null> {
  try {
    const token = streamer.twitch_user_id ? await getValidToken(streamer) : null;
    if (streamer.twitch_user_id && token) return await getCustomReward(streamer.twitch_user_id, twitchRewardId, token);
  } catch (err) {
    log.warn('Failed to look up the live Twitch reward while saving pricing config:', err);
  }
  return null;
}

/** The max multiplier and curve a first setup starts from when left blank: the values the setup form is filled with. */
const SETUP_DEFAULTS = { max_multiplier: 1, curve: 1 };

/** The config fields a pricing form submits; null where the field was left blank. */
type PricingFormConfig = Omit<RewardPricingEdit, 'cooldown_seconds'>;

/**
 * Parses a field that may be left blank.
 * @param raw - The submitted value.
 * @param parse - Parses a filled-in value, returning null when it is invalid.
 * @returns Null for a blank field, the parsed number, or `'invalid'`.
 */
function parseBlankable(
  raw: string | string[] | undefined, parse: (value: string | string[]) => number | null,
): number | null | 'invalid' {
  if (raw === undefined || raw === '') return null;
  return parse(raw) ?? 'invalid';
}

/**
 * Parses the pricing form.
 * @param body - Parsed form body.
 * @returns The config fields, or null when a filled-in field is invalid.
 */
function parsePricingForm(body: Record<string, string | string[] | undefined>): PricingFormConfig | null {
  const baseCost = parseBlankable(body.base_cost, parsePositiveIntId);
  const maxMultiplier = parseBlankable(body.max_multiplier, (value) => parseDecimalField(value, { min: 0 }));
  const curve = parseBlankable(body.curve, (value) => parseDecimalField(value, { min: 0, exclusive: true }));
  const roundToNearest = parseRoundToNearestField(body.round_to_nearest);
  if (baseCost === 'invalid' || maxMultiplier === 'invalid' || curve === 'invalid' || roundToNearest === null) return null;
  return {
    enabled: parseCheckboxField(body.enabled), base_cost: baseCost, max_multiplier: maxMultiplier, curve,
    round_to_nearest: roundToNearest,
  };
}

/**
 * Why a pricing save was refused: its config is gone, the page it came from no longer matches what is stored, or a blank
 * first setup had no Twitch cost to start from.
 */
type SaveRefusal = 'pricing_removed' | 'pricing_changed' | 'no_twitch_cost' | 'welcome_reward_managed';

/**
 * Sets up a reward's first pricing config, filling blank fields from the reward and the form's defaults.
 * @param streamerId - DB row ID of the owning streamer.
 * @param twitchRewardId - Twitch ID of the custom reward being priced.
 * @param config - The submitted config fields.
 * @param reward - The live Twitch reward, or null when it couldn't be read.
 * @returns Null when saved, otherwise the error code to redirect with.
 */
async function setUpPricing(
  streamerId: number, twitchRewardId: string, config: PricingFormConfig, reward: TwitchCustomReward | null,
): Promise<SaveRefusal | null> {
  const baseCost = config.base_cost ?? reward?.cost;
  if (baseCost === undefined) return 'no_twitch_cost';
  const inserted = await insertPricingConfig(streamerId, twitchRewardId, {
    ...config,
    base_cost: baseCost,
    max_multiplier: config.max_multiplier ?? SETUP_DEFAULTS.max_multiplier,
    curve: config.curve ?? SETUP_DEFAULTS.curve,
    cooldown_seconds: reward ? effectiveCooldownSeconds(reward) : DEFAULT_PRICING_COOLDOWN_SECONDS,
  });
  return inserted ? null : 'pricing_changed';
}

/**
 * Saves a pricing form against the configuration it was opened on: `config_id` edits that row only (a blank field keeps
 * its stored value), `config_create` sets up a reward that had none. A form with neither is from before this marker and is
 * refused. A setup form left open from before pricing was set up and disabled can still set it up again (issue #1565).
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
  const reward = await lookupReward(streamer, twitchRewardId);
  if (configId === null) return setUpPricing(streamer.id, twitchRewardId, config, reward);
  const updated = await updatePricingConfigById(configId, streamer.id, twitchRewardId, {
    ...config, cooldown_seconds: reward ? effectiveCooldownSeconds(reward) : null,
  });
  return updated ? null : 'pricing_removed';
}

/**
 * POST /channel-points/rewards/:twitchRewardId/pricing — creates or updates a reward's dynamic
 * pricing config. `cooldown_seconds` is not a form field — it's always derived from the
 * reward's live Twitch global cooldown (see {@link lookupReward}), so it
 * can never drift from the reward's actual Twitch-enforced cooldown.
 * @param req - Express request; reads the `twitchRewardId` route param and `config_id` or `config_create`, `enabled`,
 *   `base_cost`, `max_multiplier`, `curve`, `round_to_nearest` from `req.body`.
 * @param res - Express response; redirects to `/channel-points?success=pricing_saved` on success,
 *   or to `/channel-points?error=<code>` if the requester isn't a streamer (`not_a_streamer`),
 *   the reward ID isn't a valid UUID (`invalid_reward_id`), any filled-in config field is invalid
 *   (`invalid_config`), a setup leaves the base cost blank and Twitch's cost can't be read (`no_twitch_cost`), saving fails (`save_failed`), the config the form edited was removed or replaced
 *   (`pricing_removed`), or the page is out of date for a setup (`pricing_changed`).
 */
router.post('/rewards/:twitchRewardId/pricing', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const twitchRewardId = parseRewardIdParam(req.params.twitchRewardId);
    if (twitchRewardId === null) return res.redirect('/channel-points?error=invalid_reward_id');

    const body = req.body as Record<string, string | string[] | undefined>;
    const config = parsePricingForm(body);
    if (config === null) return res.redirect('/channel-points?error=invalid_config');

    // One change of a reward at a time (edits, pricing saves and deletes share the slot), so a save can't write a
    // cooldown read before a newer reward edit landed.
    const refused = await runWelcomeExclusive(streamer.id, () => runRewardExclusive(streamer.id, twitchRewardId, async () => {
      // The welcome switch owns that reward's cost.
      if (await isWelcomeReward(streamer.id, twitchRewardId)) return 'welcome_reward_managed';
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
    }));

    if (refused) return res.redirect(`/channel-points?error=${refused}`);
    res.redirect('/channel-points?success=pricing_saved');
  } catch (err) {
    logAndRedirectError({ res, log, logLabel: 'Pricing config save error:', err, basePath: '/channel-points', errorCode: 'save_failed' });
  }
});

/**
 * Turns a reward's dynamic pricing off. The welcome reward keeps the cost the welcome switch gave it.
 * @param streamerId - Database ID of the streamer who owns the reward.
 * @param twitchRewardId - Twitch UUID of the reward.
 * @param configId - The config the page showed, or undefined for whichever the reward has.
 * @returns False when the reward has a different config, which is left alone.
 */
function disablePricing(streamerId: number, twitchRewardId: string, configId: number | undefined): Promise<boolean> {
  return runWelcomeExclusive(streamerId, () => runRewardExclusive(streamerId, twitchRewardId, async () => {
    const keepCost = await isWelcomeReward(streamerId, twitchRewardId);
    return resetAndDeletePricing(streamerId, twitchRewardId, configId, { keepCost });
  }));
}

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
      const disabled = await disablePricing(streamer.id, twitchRewardId, configId);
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
