// The streamer's switch for custom welcome messages (#1518) and the channel point reward behind it. The reward
// is created disabled and its ID stored before viewers can see it, so no redemption is ever treated as an
// ordinary reward's, and a part-way failure leaves at most a hidden reward that the next save takes over.
import {
  getStreamerById, getViewerWelcomeSettings, enableViewerWelcomes, disableViewerWelcomes, getPricingForReward,
} from '../../db';
import type { DbStreamerEventSub, ViewerWelcomeState } from '../../db';
import { createLogger } from '../../shared/logger';
import { isHeld } from '../rewardOfflinePauseQueue';
import { getValidToken } from '../twitchUserTokens';
import {
  createCustomReward, getCustomReward, getCustomRewards, updateCustomReward, TwitchRewardAuthError, TwitchRewardUnsupportedError,
} from '../twitchRewardsApi';
import { WELCOME_MESSAGE_MAX_LENGTH } from './welcomeMessageValidation';
import { runWelcomeExclusive, WELCOME_REWARD_TITLE } from './welcomeRewardGuard';

const log = createLogger('WelcomeReward');

export const WELCOME_REWARD_PROMPT = `Posted when you first chat each stream. Up to ${WELCOME_MESSAGE_MAX_LENGTH} characters, `
  + 'no links or @, and it can\'t start with ! / or .';

/** Why a change of the welcome switch didn't fully happen. */
export type WelcomeRewardError =
  | 'welcome_reconnect' | 'welcome_not_owner' | 'welcome_unsupported' | 'welcome_create_refused'
  | 'welcome_reward_pending' | 'welcome_hide_failed' | 'welcome_switch_failed';

/** Thrown when Twitch won't create the reward and there is no earlier one of ours to take over. */
class RewardCreateRefusedError extends Error {}

/**
 * How many releases of each streamer's reward have started, so a save can tell that one began while it ran. In memory:
 * the bot runs as one process.
 */
const releases = new Map<number, number>();

/** A connected broadcaster: the account and a usable token for it. */
interface Broadcaster {
  accountId: string;
  token: string;
}

/**
 * The streamer's account and token.
 * @param streamer - The streamer's row, or null when there is none.
 * @returns Null when disconnected or the token can't be used.
 */
async function broadcasterOf(streamer: DbStreamerEventSub | null): Promise<Broadcaster | null> {
  if (!streamer?.twitch_user_id) return null;
  const token = await getValidToken(streamer);
  return token ? { accountId: streamer.twitch_user_id, token } : null;
}

/**
 * Finds a reward an earlier attempt created but never stored: ours by title, still hidden, taking text and without
 * dynamic pricing, which would go on changing its cost.
 * @param streamerId - The streamer's `streamer.id`.
 * @param broadcaster - The account to look in.
 * @returns Its ID.
 * @throws {RewardCreateRefusedError} When there is none.
 */
async function takeOverOrphan(streamerId: number, broadcaster: Broadcaster): Promise<string> {
  const rewards = await getCustomRewards(broadcaster.accountId, broadcaster.token, { onlyManageable: true });
  const orphan = rewards.find((r) => r.title === WELCOME_REWARD_TITLE && !r.is_enabled && r.is_user_input_required);
  if (!orphan || await getPricingForReward(streamerId, orphan.id)) throw new RewardCreateRefusedError('Twitch refused to create the welcome reward');
  return orphan.id;
}

/**
 * The welcome reward's ID: the stored one while Twitch still has it, else a new hidden reward.
 * @param streamerId - The streamer's `streamer.id`.
 * @param broadcaster - The account the reward belongs to.
 * @param storedId - The stored reward ID, or null.
 * @param cost - Channel point cost for a new reward.
 * @returns The reward's ID.
 */
async function ensureReward(streamerId: number, broadcaster: Broadcaster, storedId: string | null, cost: number): Promise<string> {
  if (storedId && await getCustomReward(broadcaster.accountId, storedId, broadcaster.token)) return storedId;
  try {
    const reward = await createCustomReward(broadcaster.accountId, broadcaster.token, {
      title: WELCOME_REWARD_TITLE,
      prompt: WELCOME_REWARD_PROMPT,
      cost,
      is_enabled: false,
      is_user_input_required: true,
      should_redemptions_skip_request_queue: false,
    });
    return reward.id;
  } catch (err) {
    // Twitch answers 400 for a title already in use.
    if (err instanceof Error && err.message.endsWith(' 400')) return takeOverOrphan(streamerId, broadcaster);
    throw err;
  }
}

/**
 * Stores the reward and switches welcomes on, then shows the reward with its cost.
 * @param streamerId - The streamer's `streamer.id`.
 * @param broadcaster - The account the reward belongs to.
 * @param settings - The streamer's stored settings.
 * @param cost - Channel point cost.
 * @param releasedBefore - The streamer's release count when the save began.
 * @returns Null once viewers can redeem it, else why not.
 */
async function enable(
  streamerId: number, broadcaster: Broadcaster, settings: ViewerWelcomeState, cost: number, releasedBefore: number | undefined,
): Promise<WelcomeRewardError | null> {
  const rewardId = await ensureReward(streamerId, broadcaster, settings.rewardId, cost);
  if (!(await enableViewerWelcomes(streamerId, rewardId, broadcaster.accountId))) return 'welcome_not_owner';
  return show(streamerId, broadcaster, rewardId, cost, releasedBefore);
}

/**
 * Makes the stored reward redeemable at its cost.
 * @param streamerId - The streamer's `streamer.id`.
 * @param broadcaster - The account the reward belongs to.
 * @param rewardId - The reward.
 * @param cost - Channel point cost.
 * @param releasedBefore - The streamer's release count when the save began.
 * @returns Null when Twitch accepted it, `welcome_reward_pending` when it may not have, or `welcome_reconnect` when
 *   the credentials were being removed, leaving it hidden.
 */
async function show(
  streamerId: number, broadcaster: Broadcaster, rewardId: string, cost: number, releasedBefore: number | undefined,
): Promise<WelcomeRewardError | null> {
  // A release only waits so long for this save, then removes the credentials. One that began before now may not have
  // seen this reward's ID, so it must not be shown at all.
  const releasing = (): boolean => releases.get(streamerId) !== releasedBefore || isHeld(streamerId);
  if (releasing()) return 'welcome_reconnect';
  let shown: WelcomeRewardError | null = null;
  try {
    // Never `is_paused`: that belongs to the offline pause.
    await updateCustomReward(broadcaster.accountId, rewardId, broadcaster.token, {
      cost, is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false,
    });
  } catch (err) {
    // Not rolled back: Twitch may have applied it, and welcomes on with a hidden reward is safe.
    log.warn(`Could not show the welcome reward of streamer ${streamerId}:`, err);
    shown = 'welcome_reward_pending';
  }
  // One that began while Twitch was answering: hide it again with the token held here.
  if (!releasing()) return shown;
  try {
    await updateCustomReward(broadcaster.accountId, rewardId, broadcaster.token, { is_enabled: false });
  } catch (err) {
    log.warn(`Could not hide the welcome reward of streamer ${streamerId} after their connection changed:`, err);
  }
  return 'welcome_reconnect';
}

/**
 * The redirect code for a failed switch-on.
 * @param err - What was thrown.
 * @returns The code.
 */
function errorCode(err: unknown): WelcomeRewardError {
  if (err instanceof TwitchRewardUnsupportedError) return 'welcome_unsupported';
  if (err instanceof TwitchRewardAuthError) return 'welcome_reconnect';
  return err instanceof RewardCreateRefusedError ? 'welcome_create_refused' : 'welcome_switch_failed';
}

/**
 * Switches welcomes on, creating the reward if there is none, or saves a new cost for it. Everything is read
 * inside the streamer's queue, and refused while their credentials are being changed.
 * @param streamerId - The streamer's `streamer.id`.
 * @param cost - Channel point cost, a positive integer.
 * @returns Null when welcomes are on and redeemable, else why not.
 */
export function enableWelcomeReward(streamerId: number, cost: number): Promise<WelcomeRewardError | null> {
  return runWelcomeExclusive(streamerId, async () => {
    try {
      if (isHeld(streamerId)) return 'welcome_switch_failed';
      const releasedBefore = releases.get(streamerId);
      const broadcaster = await broadcasterOf(await getStreamerById(streamerId));
      const settings = await getViewerWelcomeSettings(streamerId);
      if (!broadcaster || !settings) return 'welcome_reconnect';
      if (!settings.ownsWelcomes) return 'welcome_not_owner';
      return await enable(streamerId, broadcaster, settings, cost, releasedBefore);
    } catch (err) {
      log.error(`Could not switch on welcomes for streamer ${streamerId}:`, err);
      return errorCode(err);
    }
  });
}

/** The reward to hide, and the credentials for it: null when they can't be used. */
interface HideTarget {
  rewardId: string;
  broadcaster: Broadcaster | null;
}

/**
 * The streamer's reward as it stands now.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Null when there is none, or another account has taken their place.
 */
async function hideTargetOf(streamerId: number): Promise<HideTarget | null> {
  const settings = await getViewerWelcomeSettings(streamerId);
  if (!settings?.rewardId || !settings.ownsWelcomes) return null;
  return { rewardId: settings.rewardId, broadcaster: await broadcasterOf(await getStreamerById(streamerId)) };
}

/**
 * Disables a reward on Twitch.
 * @param streamerId - The streamer's `streamer.id`.
 * @param reading - The reward to hide, being read.
 * @returns False when it may still be redeemable.
 */
async function hide(streamerId: number, reading: Promise<HideTarget | null>): Promise<boolean> {
  try {
    const target = await reading;
    if (!target) return true;
    const { rewardId, broadcaster } = target;
    // It can't be reached, so it may still be enabled.
    if (!broadcaster) return false;
    // Gone from Twitch already counts as hidden.
    if (!(await getCustomReward(broadcaster.accountId, rewardId, broadcaster.token))) return true;
    await updateCustomReward(broadcaster.accountId, rewardId, broadcaster.token, { is_enabled: false });
    return true;
  } catch (err) {
    log.warn(`Could not hide the welcome reward of streamer ${streamerId}:`, err);
    return false;
  }
}

/**
 * Disables the reward without changing the switch, before the credentials that manage it go. The caller only waits so
 * long, after which the account can change or the streamer go, so the reward and credentials are read at once. A save
 * still ahead in the queue is told not to leave its reward shown.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Resolves once tried. Never rejects.
 */
export async function hideWelcomeReward(streamerId: number): Promise<void> {
  releases.set(streamerId, (releases.get(streamerId) ?? 0) + 1);
  const reading = hideTargetOf(streamerId);
  // Reported by `hide` once its turn comes.
  reading.catch(() => {});
  await runWelcomeExclusive(streamerId, () => hide(streamerId, reading));
}

/**
 * Switches welcomes off, then disables the reward. The switch is saved first and works while disconnected.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Null when done, or `welcome_hide_failed` when the reward may still be redeemable (it is refunded).
 * @throws If the switch can't be saved.
 */
export function disableWelcomeReward(streamerId: number): Promise<WelcomeRewardError | null> {
  return runWelcomeExclusive(streamerId, async () => {
    await disableViewerWelcomes(streamerId);
    return (await hide(streamerId, hideTargetOf(streamerId))) ? null : 'welcome_hide_failed';
  });
}
