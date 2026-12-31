import { createLogger } from '../../shared/logger';
import { Router } from 'express';
import { csrfProtection } from '../csrf';
import { requireAuth } from '../middleware';
import { getSessionUser } from '../session';
import { getStreamerByDiscordId } from '../../db';
import {
  getPricingConfigsForStreamer, getPricingSettingsForStreamer, getPricingHistoryForRewards, listCompanionConfirmationRewardIds,
  getOfflinePauseSettings, getViewerWelcomeSettings,
} from '../../db';
import type { RewardPricingRow, StreamerPricingSettings } from '../../db';
import type { TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { listStreamerRewards } from './streamerRewards';
import { hasAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { computePrice } from '../../twitch/pricing/rewardPricingMath';
import { simulateConstantUsageCycle } from '../../twitch/pricing/rewardPricingSimulation';
import { renderPriceHistoryChart } from '../priceHistoryChart';
import { filterQueryParam, parseIntField } from './validation';
import { renderError, renderView } from './viewHelpers';
import { router as channelPointsMutationsRouter } from './channelPointsAdminMutations';
import { router as channelPointsEditMutationsRouter } from './channelPointsAdminEditMutations';
import { router as channelPointsPricingMutationsRouter } from './channelPointsAdminPricingMutations';
import { router as channelPointsOfflinePauseRouter } from './channelPointsAdminOfflinePause';
import channelPointsEventsRouter from './channelPointsEvents';

const log = createLogger('ChannelPointsAdmin');
const router = Router();

const KNOWN_ERRORS = new Set([
  'not_a_streamer', 'invalid_reward_id', 'invalid_config', 'save_failed',
  'delete_failed', 'invalid_settings', 'invalid_reward_fields', 'create_failed', 'update_failed',
  'confirmation_failed', 'confirmation_unsupported', 'reward_not_found', 'pricing_cooldown_not_synced', 'pricing_removed', 'pricing_changed', 'no_twitch_cost', 'offline_pause_failed',
  'welcome_reward_managed', 'welcome_reward_leftover',
]);
const KNOWN_SUCCESSES = new Set([
  'pricing_saved', 'pricing_deleted', 'pricing_settings_saved', 'reward_created', 'reward_updated', 'reward_deleted',
  'confirmation_saved', 'offline_pause_saved',
]);

/** Selectable "last N hours" ranges for the price history chart; streams here typically run ~3h. */
const HISTORY_HOUR_OPTIONS = [1, 2, 3, 6, 9, 12, 24] as const;
const DEFAULT_HISTORY_HOURS = 3;

/** One row on the Channel Points page: a live Twitch reward, an "unlinked" orphaned pricing config, or both merged. */
interface ChannelPointRewardRow {
  rewardId: string;
  twitchReward: TwitchCustomReward | null;
  config: RewardPricingRow | null;
  /** Whether redemptions wait for the companion app to confirm (and are refunded otherwise). */
  companionConfirmation: boolean;
  previewPrice: number | null;
  /**
   * Rendered SVG history chart, already HTML-escaped by `renderPriceHistoryChart` and safe to
   * output raw (`<%- %>`) in the view — or null when there's no config to chart yet.
   */
  historyChartSafeHtml: string | null;
  /**
   * Rendered SVG chart simulating a constant-use ramp-to-peak-demand-then-cooldown cycle, already
   * HTML-escaped by `renderPriceHistoryChart` and safe to output raw (`<%- %>`) in the view — or
   * null when there's no config to simulate yet.
   */
  simulationChartSafeHtml: string | null;
  /** One-line human-readable summary of the simulation's peak demand/price and phase durations, or null alongside a null `simulationChartSafeHtml`. */
  simulationSummary: string | null;
}

/**
 * Formats a duration in ms as e.g. "1h 24m" or "12m", for the simulation summary sentence.
 * @param ms - Duration in milliseconds; rounded to whole minutes.
 * @returns The short label, e.g. `"1h 24m"`, `"2h"` or `"12m"`.
 */
function formatDurationShort(ms: number): string {
  const totalMinutes = Math.round(ms / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/**
 * Simulates a reward's demand/price over one constant-use ramp + cooldown cycle and renders it
 * as an SVG chart alongside a one-line summary of the peak reached and how long each phase takes —
 * this is illustrative (not real usage data), so admins can see how their base cost/multiplier/
 * curve/cooldown and the streamer's half-life/time-to-max settings shape the pricing curve.
 * @param config - The reward's saved pricing config (base cost, multiplier, curve, rounding, cooldown).
 * @param settings - The streamer's decay half-life and time-to-max-multiplier settings.
 * @returns The chart's SVG markup and the one-line summary sentence.
 */
function buildSimulationChart(config: RewardPricingRow, settings: StreamerPricingSettings): { chart: string; summary: string } {
  const result = simulateConstantUsageCycle({
    baseCost: config.base_cost,
    maxMultiplier: config.max_multiplier,
    curve: config.curve,
    roundToNearest: config.round_to_nearest,
    cooldownSeconds: config.cooldown_seconds,
    halfLifeSeconds: settings.half_life_seconds,
    timeToMaxMultiplier: settings.time_to_max_multiplier,
  });

  const chart = renderPriceHistoryChart(result.points, 0, result.totalDurationMs, {
    elapsedTimeAxis: true,
    ariaLabel: `Simulated constant-use cycle peaking at ${(result.peakDemand * 100).toFixed(0)}% demand, ${result.peakCost} points, then cooling down`,
  });

  const summary = `Simulated: constant redemptions peak at ${(result.peakDemand * 100).toFixed(1)}% demand `
    + `(${result.peakCost.toLocaleString()} pts) after ~${formatDurationShort(result.peakAtMs)} of continuous use, `
    + `then cool back down over ~${formatDurationShort(result.totalDurationMs - result.peakAtMs)}.`;

  return { chart, summary };
}

/**
 * Parses the `hours` query param against the allowed range options, defaulting when missing/invalid.
 * @param value - Raw `hours` query param.
 * @returns One of `HISTORY_HOUR_OPTIONS`, or `DEFAULT_HISTORY_HOURS` when missing, repeated or not an allowed option.
 */
function parseHistoryHours(value: unknown): number {
  const n = parseIntField(value, 0);
  return n !== null && (HISTORY_HOUR_OPTIONS as readonly number[]).includes(n) ? n : DEFAULT_HISTORY_HOURS;
}

/**
 * Computes the live preview price for a reward's current demand, from its pricing config.
 * @param config - The reward's pricing config, including its current `demand`.
 * @returns The price in channel points at the current demand.
 */
function previewPriceFor(config: RewardPricingRow): number {
  return computePrice(config.demand, {
    baseCost: config.base_cost,
    maxMultiplier: config.max_multiplier,
    curve: config.curve,
    roundToNearest: config.round_to_nearest,
  });
}

/**
 * Splits a reward listing into what the page shows.
 * @param listed - The listed rewards, or null when they couldn't be read.
 * @returns The rewards, empty on failure, and whether the listing failed.
 */
function describeListing(listed: TwitchCustomReward[] | null): { twitchRewards: TwitchCustomReward[]; rewardsFailed: boolean } {
  return { twitchRewards: listed ?? [], rewardsFailed: listed === null };
}

/**
 * Finds the reward that is managed from the Welcome Messages page, so its row here offers nothing that page owns.
 * @param streamerId - The streamer's `streamer.id`, or undefined for a non-streamer.
 * @returns The Twitch reward UUID, or null when there is none.
 */
async function findWelcomeRewardId(streamerId: number | undefined): Promise<string | null> {
  if (streamerId === undefined) return null;
  return (await getViewerWelcomeSettings(streamerId))?.rewardId ?? null;
}

/**
 * GET /channel-points — renders the Channel Points management page: the streamer's live
 * Twitch rewards (creatable/editable/deletable from here) merged with any existing dynamic
 * pricing config (including a live price preview and a price history chart over the selected
 * time range), and the streamer's own pricing decay-half-life/time-to-max settings.
 * Shows a reconnect prompt instead of the reward list when the streamer isn't connected, or
 * their connection has started failing with an auth error (mirrors the same check on
 * `/user/settings`).
 * @param req - Express request; reads `req.session.user`, `error`, `success`, and `hours` query params.
 * @param res - Express response; renders the `channelPointsAdmin` view, or a 500 error page on failure.
 */
router.get('/', requireAuth, csrfProtection, async (req, res) => {
  try {
    const streamer = await getStreamerByDiscordId(getSessionUser(req).discordId);
    const isConnected = !!streamer?.eventsub_access_token;
    const needsReconnect = isConnected && !!streamer.twitch_name && hasAuthFailedSubs(streamer.twitch_name);

    const [pricingConfigs, listedRewards, pricingSettings, confirmationRewardIds] = streamer && isConnected && !needsReconnect
      ? await Promise.all([
        getPricingConfigsForStreamer(streamer.id), listStreamerRewards(streamer, log), getPricingSettingsForStreamer(streamer.id),
        listCompanionConfirmationRewardIds(streamer.id),
      ])
      : [[], [], null, new Set<string>()];
    const { twitchRewards, rewardsFailed } = describeListing(listedRewards);

    // Read for any streamer, connected or not, so the switch can always be turned off.
    const offlinePauseSettings = streamer ? await getOfflinePauseSettings(streamer.id) : null;
    // Arrays, not Sets: the view checks `.includes`, and the ui-check fixtures are plain JSON.
    const offlinePause = offlinePauseSettings
      ? { ...offlinePauseSettings, optedOut: [...offlinePauseSettings.optedOut], botPaused: [...offlinePauseSettings.botPaused] }
      : null;

    const welcomeRewardId = await findWelcomeRewardId(streamer?.id);

    const historyHours = parseHistoryHours(req.query.hours);
    const rangeEndMs = Date.now();
    const rangeStartMs = rangeEndMs - historyHours * 60 * 60 * 1000;

    // One query for every config's history instead of one query per config.
    const historyByRewardId = await getPricingHistoryForRewards(pricingConfigs.map((c) => c.id), rangeStartMs);

    /**
     * Renders the price-history chart for one reward from the pre-fetched history.
     * @param config - The reward's pricing config.
     * @returns Chart HTML.
     */
    function buildHistoryChart(config: RewardPricingRow): string {
      const points = historyByRewardId.get(config.id) ?? [];
      // recorded_at is BIGINT epoch ms — safe to coerce, won't exceed MAX_SAFE_INTEGER until year 275760.
      return renderPriceHistoryChart(points.map((p) => ({ t: Number(p.recorded_at), cost: p.cost })), rangeStartMs, rangeEndMs);
    }

    /**
     * Builds the pricing simulation chart and summary for one reward. Only ever called for a
     * config drawn from `pricingConfigs`, which is populated in the same branch as
     * `pricingSettings` above — so `pricingSettings` is guaranteed non-null here.
     * @param config - The reward's pricing config.
     * @returns Chart HTML and a text summary for the view.
     */
    function buildSimulation(config: RewardPricingRow): { simulationChartSafeHtml: string; simulationSummary: string } {
      const { chart, summary } = buildSimulationChart(config, pricingSettings!);
      return { simulationChartSafeHtml: chart, simulationSummary: summary };
    }

    const configByRewardId = new Map(pricingConfigs.map((c) => [c.twitch_reward_id, c]));
    const matchedRewardIds = new Set(twitchRewards.map((tr) => tr.id));

    const rewards: ChannelPointRewardRow[] = twitchRewards.map((tr) => {
      const config = configByRewardId.get(tr.id) ?? null;
      return {
        rewardId: tr.id,
        twitchReward: tr,
        config,
        companionConfirmation: confirmationRewardIds.has(tr.id),
        previewPrice: config ? previewPriceFor(config) : null,
        historyChartSafeHtml: config ? buildHistoryChart(config) : null,
        ...(config ? buildSimulation(config) : { simulationChartSafeHtml: null, simulationSummary: null }),
      };
    });

    // Configs whose reward no longer appears on Twitch (deleted, or the streamer's token
    // lacks the scope to list it) still get processed by the decay scheduler — surface them
    // as "unlinked" rows so they aren't invisible/unmanageable from this page.
    const unlinkedRows = pricingConfigs
      .filter((config) => !matchedRewardIds.has(config.twitch_reward_id))
      .map((config) => ({
        rewardId: config.twitch_reward_id,
        twitchReward: null,
        config,
        companionConfirmation: confirmationRewardIds.has(config.twitch_reward_id),
        previewPrice: previewPriceFor(config),
        historyChartSafeHtml: buildHistoryChart(config),
        ...buildSimulation(config),
      }));
    rewards.push(...unlinkedRows);

    renderView(res, 'channelPointsAdmin', {
      user: req.session.user,
      csrfToken: req.csrfToken(),
      streamer: streamer ?? null,
      isConnected,
      needsReconnect,
      rewards,
      rewardsFailed,
      pricingSettings,
      offlinePause,
      welcomeRewardId,
      historyHours,
      historyHourOptions: HISTORY_HOUR_OPTIONS,
      error: filterQueryParam(req.query.error, KNOWN_ERRORS),
      success: filterQueryParam(req.query.success, KNOWN_SUCCESSES),
    });
  } catch (err) {
    log.error('Channel Points page error:', err);
    renderError(res, 500, 'Failed to load Channel Points settings.', req.session.user);
  }
});

router.use(channelPointsEventsRouter);
router.use(channelPointsMutationsRouter);
router.use(channelPointsEditMutationsRouter);
router.use(channelPointsPricingMutationsRouter);
router.use(channelPointsOfflinePauseRouter);

export default router;
