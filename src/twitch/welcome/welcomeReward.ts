// The streamer's switch for custom welcome messages (#1518) and the channel point reward behind it. The reward
// is created disabled and its ID stored before viewers can see it, so no redemption is ever treated as an
// ordinary reward's, and a part-way failure leaves at most a hidden reward. It isn't adopted later, as nothing
// proves a same-titled reward was made for welcomes: the streamer deletes it and saves again.
// Showing it is recorded first and cleared only once it is confirmed hidden or gone (#1630), so a reward left
// live by a disconnect or account change is known, and connecting that account again repairs it.
import {
  getStreamerById, getViewerWelcomeSettings, enableViewerWelcomes, disableViewerWelcomes, markWelcomeRewardShown,
  markWelcomeRewardHidden, markWelcomeRewardLive,
} from '../../db';
import type { DbStreamerEventSub, ViewerWelcomeState } from '../../db';
import { createLogger } from '../../shared/logger';
import { isHeld } from '../rewardOfflinePauseQueue';
import { getValidToken } from '../twitchUserTokens';
import {
  createCustomReward, getCustomReward, updateCustomReward, TwitchRewardAuthError, TwitchRewardUnsupportedError,
} from '../twitchRewardsApi';
import { withTimeout } from '../../shared/withTimeout';
import { WELCOME_MESSAGE_MAX_LENGTH } from './welcomeMessageValidation';
import { runWelcomeExclusive, WELCOME_REWARD_TITLE } from './welcomeRewardGuard';

const log = createLogger('WelcomeReward');

export const WELCOME_REWARD_PROMPT = `Posted when you first chat each stream. Up to ${WELCOME_MESSAGE_MAX_LENGTH} characters, `
  + 'no links or @, and it can\'t start with ! / or .';

/** Why a change of the welcome switch didn't fully happen. */
export type WelcomeRewardError =
  | 'welcome_reconnect' | 'welcome_not_owner' | 'welcome_unsupported' | 'welcome_create_refused'
  | 'welcome_reward_pending' | 'welcome_hide_failed' | 'welcome_switch_failed';

/** Thrown when Twitch won't create the reward. */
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
 * The welcome reward's ID: the stored one while Twitch still has it, else a new hidden reward.
 * @param broadcaster - The account the reward belongs to.
 * @param storedId - The stored reward ID, or null.
 * @param cost - Channel point cost for a new reward.
 * @returns The reward's ID.
 * @throws {RewardCreateRefusedError} When Twitch answers 400, as for a title already in use.
 */
async function ensureReward(broadcaster: Broadcaster, storedId: string | null, cost: number): Promise<string> {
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
    if (err instanceof Error && err.message.endsWith(' 400')) throw new RewardCreateRefusedError('Twitch refused to create the welcome reward');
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
  const rewardId = await ensureReward(broadcaster, settings.rewardId, cost);
  if (!(await enableViewerWelcomes(streamerId, rewardId, broadcaster.accountId))) return 'welcome_not_owner';
  return show(streamerId, broadcaster, rewardId, cost, releasedBefore);
}

/**
 * Makes the stored reward redeemable, recording that first.
 * @param streamerId - The streamer's `streamer.id`.
 * @param broadcaster - The account the reward belongs to.
 * @param rewardId - The reward.
 * @param cost - Channel point cost, or undefined to leave it as it is.
 * @param releasedBefore - The streamer's release count when the caller began.
 * @returns Null when Twitch accepted it, `welcome_reward_pending` when it may not have, or `welcome_reconnect` when
 *   the credentials were being removed or the switch or account changed, leaving it hidden.
 */
async function show(
  streamerId: number, broadcaster: Broadcaster, rewardId: string, cost: number | undefined, releasedBefore: number | undefined,
): Promise<WelcomeRewardError | null> {
  // A release only waits so long for this, then removes the credentials, so one that began since the caller did
  // means it must not be shown at all.
  const releasing = (): boolean => releases.get(streamerId) !== releasedBefore || isHeld(streamerId);
  if (releasing() || !(await markWelcomeRewardShown(streamerId, broadcaster.accountId, rewardId)) || releasing()) {
    return 'welcome_reconnect';
  }
  let shown: WelcomeRewardError | null = null;
  try {
    // Never `is_paused`: that belongs to the offline pause.
    await updateCustomReward(broadcaster.accountId, rewardId, broadcaster.token, {
      ...(cost === undefined ? {} : { cost }),
      is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false,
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
    await markWelcomeRewardHidden(streamerId, broadcaster.accountId, rewardId);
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

/** Longest a hide waits on the database before disabling anyway: a release only waits so long for the whole hide. */
const LIVE_RECORD_WAIT_MS = 2_000;

/** The reward to hide, and the credentials for it: null when they can't be used. */
interface HideTarget {
  accountId: string;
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
  if (!settings?.rewardId || !settings.welcomeAccountId || !settings.ownsWelcomes) return null;
  const broadcaster = await broadcasterOf(await getStreamerById(streamerId));
  // The account may have changed between the two reads, and asking another one about this reward would answer
  // that it is gone.
  const own = broadcaster?.accountId === settings.welcomeAccountId ? broadcaster : null;
  return { accountId: settings.welcomeAccountId, rewardId: settings.rewardId, broadcaster: own };
}

/**
 * Disables a reward on Twitch and records that it is.
 * @param streamerId - The streamer's `streamer.id`.
 * @param reading - The reward to hide, being read.
 * @returns False when it may still be redeemable.
 */
async function hide(streamerId: number, reading: Promise<HideTarget | null>): Promise<boolean> {
  try {
    const target = await reading;
    if (!target) return true;
    const { accountId, rewardId, broadcaster } = target;
    // It can't be reached, so it may still be enabled.
    if (!broadcaster) return false;
    // Gone from Twitch already counts as hidden.
    const found = await getCustomReward(accountId, rewardId, broadcaster.token);
    if (found) {
      // It may have been re-enabled on Twitch since it was last hidden, and the disable below may fail.
      if (found.is_enabled) {
        const marked = markWelcomeRewardLive(streamerId, accountId, rewardId);
        await withTimeout(marked, LIVE_RECORD_WAIT_MS, 'Recording the welcome reward as live').catch((err: unknown) => {
          log.warn(`Could not record the welcome reward of streamer ${streamerId} as live:`, err);
        });
      }
      await updateCustomReward(accountId, rewardId, broadcaster.token, { is_enabled: false });
    }
    // Best-effort: Twitch is done, and a record left behind only warns.
    await markWelcomeRewardHidden(streamerId, accountId, rewardId).catch((err: unknown) => {
      log.warn(`Could not record the welcome reward of streamer ${streamerId} as hidden:`, err);
    });
    return true;
  } catch (err) {
    log.warn(`Could not hide the welcome reward of streamer ${streamerId}:`, err);
    return false;
  }
}

/**
 * Brings the reward on the connected account back in line with the switch: shown while welcomes are on, else hidden.
 * Does nothing while disconnected, while the credentials are being changed, or before the connected account has
 * taken the welcomes over.
 * @param streamerId - The streamer's `streamer.id`.
 * @param releasedBefore - The streamer's release count when this began.
 */
async function resync(streamerId: number, releasedBefore: number | undefined): Promise<void> {
  if (isHeld(streamerId)) return;
  const settings = await getViewerWelcomeSettings(streamerId);
  if (!settings?.rewardId || !settings.ownsWelcomes) return;
  if (!settings.enabled) {
    await hide(streamerId, hideTargetOf(streamerId));
    return;
  }
  const broadcaster = await broadcasterOf(await getStreamerById(streamerId));
  if (broadcaster) await show(streamerId, broadcaster, settings.rewardId, undefined, releasedBefore);
}

/**
 * Repairs the reward after the streamer's connection was changed or a change of it was refused. Queued, so it runs
 * after any hide still going.
 * @param streamerId - The streamer's `streamer.id`.
 * @returns Resolves once tried. Never rejects.
 */
export function resyncWelcomeReward(streamerId: number): Promise<void> {
  return runWelcomeExclusive(streamerId, () => resync(streamerId, releases.get(streamerId))).catch((err: unknown) => {
    log.warn(`Could not resync the welcome reward of streamer ${streamerId}:`, err);
  });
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
