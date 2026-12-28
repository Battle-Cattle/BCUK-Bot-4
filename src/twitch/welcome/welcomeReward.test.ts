import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getStreamerById: vi.fn(),
  getViewerWelcomeSettings: vi.fn(),
  enableViewerWelcomes: vi.fn(),
  disableViewerWelcomes: vi.fn(),
  markWelcomeRewardShown: vi.fn(),
  markWelcomeRewardHidden: vi.fn(),
  markWelcomeRewardLive: vi.fn(),
}));

vi.mock('../twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../rewardOfflinePauseQueue', () => ({ isHeld: vi.fn() }));

vi.mock('../twitchRewardsApi', () => {
  class TwitchRewardUnsupportedError extends Error {}
  class TwitchRewardAuthError extends Error {}
  return {
    createCustomReward: vi.fn(), getCustomReward: vi.fn(), updateCustomReward: vi.fn(),
    TwitchRewardUnsupportedError, TwitchRewardAuthError,
  };
});

import {
  getStreamerById, getViewerWelcomeSettings, enableViewerWelcomes, disableViewerWelcomes, markWelcomeRewardShown, markWelcomeRewardHidden,
  markWelcomeRewardLive,
} from '../../db';
import { getValidToken } from '../twitchUserTokens';
import { isHeld } from '../rewardOfflinePauseQueue';
import {
  createCustomReward, getCustomReward, updateCustomReward, TwitchRewardAuthError, TwitchRewardUnsupportedError,
} from '../twitchRewardsApi';
import {
  enableWelcomeReward, disableWelcomeReward, hideWelcomeReward, resyncWelcomeReward, WELCOME_REWARD_PROMPT,
} from './welcomeReward';
import { runWelcomeExclusive, WELCOME_REWARD_TITLE } from './welcomeRewardGuard';
import { deferred } from '../../test-utils/deferredPromise';
import { waitFor } from '../../test-utils/waitFor';

const SETTINGS = { enabled: false, rewardId: null as string | null, connectedAccountId: 'acct', ownsWelcomes: true, welcomeAccountId: 'acct' };
const SHOWN = { cost: 500, is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false };

/**
 * Sets the stored settings.
 * @param over - Fields that differ from a streamer with no reward yet.
 */
function settings(over: Partial<typeof SETTINGS> = {}): void {
  vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ ...SETTINGS, ...over });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getStreamerById).mockResolvedValue({ id: 7, twitch_user_id: 'acct' } as never);
  vi.mocked(getValidToken).mockResolvedValue('tok');
  vi.mocked(createCustomReward).mockResolvedValue({ id: 'new' } as never);
  vi.mocked(getCustomReward).mockResolvedValue({ id: 'old' } as never);
  vi.mocked(enableViewerWelcomes).mockResolvedValue(true);
  vi.mocked(markWelcomeRewardShown).mockResolvedValue(true);
  vi.mocked(markWelcomeRewardHidden).mockResolvedValue(undefined);
  vi.mocked(markWelcomeRewardLive).mockResolvedValue(undefined);
  settings();
});

describe('enableWelcomeReward', () => {
  it('creates the reward hidden, stores its ID, and only then shows it', async () => {
    await expect(enableWelcomeReward(7, 500)).resolves.toBeNull();
    expect(createCustomReward).toHaveBeenCalledWith('acct', 'tok', {
      title: WELCOME_REWARD_TITLE, prompt: WELCOME_REWARD_PROMPT, cost: 500,
      is_enabled: false, is_user_input_required: true, should_redemptions_skip_request_queue: false,
    });
    expect(enableViewerWelcomes).toHaveBeenCalledWith(7, 'new', 'acct');
    // Exactly these fields: `is_paused` belongs to the offline pause.
    expect(updateCustomReward).toHaveBeenCalledWith('acct', 'new', 'tok', SHOWN);
    expect(vi.mocked(enableViewerWelcomes).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(updateCustomReward).mock.invocationCallOrder[0]!);
  });

  it('keeps Twitch\'s limits on the title and prompt', () => {
    expect(WELCOME_REWARD_TITLE.length).toBeLessThanOrEqual(45);
    expect(WELCOME_REWARD_PROMPT.length).toBeLessThanOrEqual(200);
  });

  it('reuses a stored reward that Twitch still has, and recreates one it lost', async () => {
    settings({ rewardId: 'old' });
    await enableWelcomeReward(7, 500);
    expect(createCustomReward).not.toHaveBeenCalled();
    expect(updateCustomReward).toHaveBeenCalledWith('acct', 'old', 'tok', SHOWN);

    vi.mocked(getCustomReward).mockResolvedValue(null);
    await enableWelcomeReward(7, 500);
    expect(createCustomReward).toHaveBeenCalledOnce();
    expect(updateCustomReward).toHaveBeenLastCalledWith('acct', 'new', 'tok', SHOWN);
  });

  it('adopts nothing when Twitch refuses the create, as for a title already in use', async () => {
    vi.mocked(createCustomReward).mockRejectedValue(new Error('[TwitchAPI] createCustomReward failed: 400'));
    await expect(enableWelcomeReward(7, 500)).resolves.toBe('welcome_create_refused');
    expect(enableViewerWelcomes).not.toHaveBeenCalled();
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('hides the reward again while the credentials are being changed, even if that fails', async () => {
    // Free when the save starts and when it is about to show the reward, held once Twitch has answered.
    vi.mocked(isHeld).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValue(true);
    vi.mocked(updateCustomReward).mockResolvedValueOnce({} as never).mockRejectedValue(new Error('down'));
    await expect(enableWelcomeReward(7, 500)).resolves.toBe('welcome_reconnect');
    expect(updateCustomReward).toHaveBeenLastCalledWith('acct', 'new', 'tok', { is_enabled: false });
  });

  it.each([
    ['disconnected, and its lookup fails', () => vi.mocked(getStreamerById).mockRejectedValue(new Error('db down'))],
    ['replaced by another account', () => settings({ rewardId: null, ownsWelcomes: false })],
    ['removed', () => vi.mocked(getViewerWelcomeSettings).mockResolvedValue(null)],
  ])('hides the reward with its own token when the streamer is %s while it is shown', async (_label, change) => {
    const gate = deferred();
    vi.mocked(updateCustomReward).mockImplementationOnce(async () => { await gate.promise; return {} as never; });
    const saving = enableWelcomeReward(7, 500);
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalled());
    const released = hideWelcomeReward(7);
    change();
    gate.resolve();
    await expect(saving).resolves.toBe('welcome_reconnect');
    await released;
    expect(updateCustomReward).toHaveBeenLastCalledWith('acct', 'new', 'tok', { is_enabled: false });
  });

  it.each([
    ['another account takes over', { rewardId: 'old', ownsWelcomes: false }],
    ['the streamer is removed', { rewardId: null }],
  ])('hides the old reward with the old token when %s while another reward change holds the queue', async (_label, later) => {
    settings({ rewardId: 'old' });
    const gate = deferred();
    const busy = runWelcomeExclusive(7, () => gate.promise);
    const released = hideWelcomeReward(7);
    await waitFor(() => expect(getValidToken).toHaveBeenCalled());
    settings(later);
    vi.mocked(getStreamerById).mockResolvedValue(null);
    gate.resolve();
    await Promise.all([busy, released]);
    expect(updateCustomReward).toHaveBeenCalledWith('acct', 'old', 'tok', { is_enabled: false });
  });

  it.each([
    ['nothing was stored', null],
    ['the stored reward was gone from Twitch', 'old'],
  ])('never shows a reward created after a release began, when %s', async (_label, rewardId) => {
    settings({ rewardId });
    vi.mocked(getCustomReward).mockResolvedValue(null);
    const gate = deferred<{ id: string }>();
    vi.mocked(createCustomReward).mockReturnValue(gate.promise as never);
    const save = enableWelcomeReward(7, 500);
    await waitFor(() => expect(createCustomReward).toHaveBeenCalled());
    const released = hideWelcomeReward(7);
    gate.resolve({ id: 'new' });
    await expect(save).resolves.toBe('welcome_reconnect');
    await released;
    expect(updateCustomReward).not.toHaveBeenCalledWith('acct', 'new', 'tok', SHOWN);
  });

  it('keeps a reward shown after an earlier release', async () => {
    await hideWelcomeReward(7);
    await expect(enableWelcomeReward(7, 500)).resolves.toBeNull();
  });

  it.each([
    ['not an affiliate', new TwitchRewardUnsupportedError('403'), 'welcome_unsupported'],
    ['a bad token or missing scope', new TwitchRewardAuthError('401'), 'welcome_reconnect'],
    ['any other failure', new Error('[TwitchAPI] createCustomReward failed: 500'), 'welcome_switch_failed'],
  ])('stores nothing for %s', async (_label, err, result) => {
    vi.mocked(createCustomReward).mockRejectedValue(err);
    await expect(enableWelcomeReward(7, 500)).resolves.toBe(result);
    expect(enableViewerWelcomes).not.toHaveBeenCalled();
  });

  it('leaves the reward hidden when the account changed before the ID was stored', async () => {
    vi.mocked(enableViewerWelcomes).mockResolvedValue(false);
    await expect(enableWelcomeReward(7, 500)).resolves.toBe('welcome_not_owner');
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('reports a reward that could not be shown, keeping welcomes on', async () => {
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('timeout'));
    await expect(enableWelcomeReward(7, 500)).resolves.toBe('welcome_reward_pending');
    expect(disableViewerWelcomes).not.toHaveBeenCalled();
  });

  it.each([
    ['no connected account', () => vi.mocked(getStreamerById).mockResolvedValue({ id: 7, twitch_user_id: null } as never), 'welcome_reconnect'],
    ['no usable token', () => vi.mocked(getValidToken).mockResolvedValue(null), 'welcome_reconnect'],
    ['welcomes another account owns', () => settings({ ownsWelcomes: false }), 'welcome_not_owner'],
    ['credentials being changed', () => vi.mocked(isHeld).mockReturnValue(true), 'welcome_switch_failed'],
  ])('asks Twitch for nothing with %s', async (_label, arrange, result) => {
    arrange();
    await expect(enableWelcomeReward(7, 500)).resolves.toBe(result);
    expect(createCustomReward).not.toHaveBeenCalled();
  });

  it('creates one reward for two saves made at once', async () => {
    let stored: string | null = null;
    vi.mocked(getViewerWelcomeSettings).mockImplementation(async () => ({ ...SETTINGS, rewardId: stored }));
    vi.mocked(enableViewerWelcomes).mockImplementation(async (_id, rewardId) => { stored = rewardId; return true; });
    await Promise.all([enableWelcomeReward(7, 500), enableWelcomeReward(7, 500)]);
    expect(createCustomReward).toHaveBeenCalledOnce();
  });
});

describe('disableWelcomeReward', () => {
  it('saves the switch first, then disables the reward', async () => {
    settings({ enabled: true, rewardId: 'old' });
    await expect(disableWelcomeReward(7)).resolves.toBeNull();
    expect(updateCustomReward).toHaveBeenCalledWith('acct', 'old', 'tok', { is_enabled: false });
    expect(vi.mocked(disableViewerWelcomes).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(updateCustomReward).mock.invocationCallOrder[0]!);
  });

  it.each([
    ['there is no reward', () => settings()],
    ['another account owns it', () => settings({ rewardId: 'old', ownsWelcomes: false })],
    ['Twitch no longer has it', () => { settings({ rewardId: 'old' }); vi.mocked(getCustomReward).mockResolvedValue(null); }],
  ])('saves the switch and leaves Twitch alone when %s', async (_label, arrange) => {
    arrange();
    await expect(disableWelcomeReward(7)).resolves.toBeNull();
    expect(disableViewerWelcomes).toHaveBeenCalledWith(7);
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('saves the switch but says the reward may still be enabled when there is no usable token', async () => {
    settings({ rewardId: 'old' });
    vi.mocked(getValidToken).mockResolvedValue(null);
    await expect(disableWelcomeReward(7)).resolves.toBe('welcome_hide_failed');
    expect(disableViewerWelcomes).toHaveBeenCalledWith(7);
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('says when the reward could not be disabled, and hiding alone never rejects or saves', async () => {
    settings({ rewardId: 'old' });
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('down'));
    await expect(disableWelcomeReward(7)).resolves.toBe('welcome_hide_failed');
    vi.mocked(disableViewerWelcomes).mockClear();
    await expect(hideWelcomeReward(7)).resolves.toBeUndefined();
    expect(disableViewerWelcomes).not.toHaveBeenCalled();
  });
});

describe('the record of a shown reward', () => {
  it('is written before the reward is shown', async () => {
    await enableWelcomeReward(7, 500);
    expect(markWelcomeRewardShown).toHaveBeenCalledWith(7, 'acct', 'new');
    expect(vi.mocked(markWelcomeRewardShown).mock.invocationCallOrder[0]!)
      .toBeLessThan(vi.mocked(updateCustomReward).mock.invocationCallOrder[0]!);
  });

  it('keeps the reward hidden when the switch or account changed before it could be written', async () => {
    vi.mocked(markWelcomeRewardShown).mockResolvedValue(false);
    await expect(enableWelcomeReward(7, 500)).resolves.toBe('welcome_reconnect');
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('is cleared once Twitch confirms the reward hidden, and survives a failure', async () => {
    settings({ enabled: true, rewardId: 'old' });
    await hideWelcomeReward(7);
    expect(markWelcomeRewardHidden).toHaveBeenCalledExactlyOnceWith(7, 'acct', 'old');
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('down'));
    await hideWelcomeReward(7);
    expect(markWelcomeRewardHidden).toHaveBeenCalledOnce();
  });

  it.each([
    ['records', true, 1], ['does not record', false, 0],
  ])('%s a reward found on Twitch with enabled %s before disabling it', async (_case, enabled, times) => {
    settings({ rewardId: 'old' });
    vi.mocked(getCustomReward).mockResolvedValue({ id: 'old', is_enabled: enabled } as never);
    vi.mocked(updateCustomReward).mockRejectedValue(new Error('down'));
    await expect(disableWelcomeReward(7)).resolves.toBe('welcome_hide_failed');
    expect(markWelcomeRewardLive).toHaveBeenCalledTimes(times);
  });

  it('still disables a reward it could not record as live', async () => {
    settings({ rewardId: 'old' });
    vi.mocked(getCustomReward).mockResolvedValue({ id: 'old', is_enabled: true } as never);
    vi.mocked(markWelcomeRewardLive).mockRejectedValue(new Error('db down'));
    await expect(disableWelcomeReward(7)).resolves.toBeNull();
    expect(updateCustomReward).toHaveBeenCalledWith('acct', 'old', 'tok', { is_enabled: false });
  });

  it('disables the reward even when recording it as live never finishes', async () => {
    vi.useFakeTimers();
    try {
      settings({ rewardId: 'old' });
      vi.mocked(getCustomReward).mockResolvedValue({ id: 'old', is_enabled: true } as never);
      vi.mocked(markWelcomeRewardLive).mockReturnValue(new Promise(() => {}));
      const hiding = disableWelcomeReward(7);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(hiding).resolves.toBeNull();
      expect(updateCustomReward).toHaveBeenCalledWith('acct', 'old', 'tok', { is_enabled: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('still counts the reward as hidden when clearing it fails', async () => {
    settings({ enabled: true, rewardId: 'old' });
    vi.mocked(markWelcomeRewardHidden).mockRejectedValue(new Error('db down'));
    await expect(disableWelcomeReward(7)).resolves.toBeNull();
  });

  it('never asks another account about the reward, which would call it gone', async () => {
    settings({ enabled: true, rewardId: 'old' });
    vi.mocked(getStreamerById).mockResolvedValue({ id: 7, twitch_user_id: 'other' } as never);
    await expect(disableWelcomeReward(7)).resolves.toBe('welcome_hide_failed');
    expect(getCustomReward).not.toHaveBeenCalled();
    expect(markWelcomeRewardHidden).not.toHaveBeenCalled();
  });
});

describe('resyncWelcomeReward', () => {
  it('shows the reward while welcomes are on, leaving its cost alone', async () => {
    settings({ enabled: true, rewardId: 'old' });
    await resyncWelcomeReward(7);
    expect(updateCustomReward).toHaveBeenCalledExactlyOnceWith('acct', 'old', 'tok', {
      is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false,
    });
    expect(markWelcomeRewardShown).toHaveBeenCalledWith(7, 'acct', 'old');
  });

  it('hides it while welcomes are off', async () => {
    settings({ rewardId: 'old' });
    await resyncWelcomeReward(7);
    expect(updateCustomReward).toHaveBeenCalledExactlyOnceWith('acct', 'old', 'tok', { is_enabled: false });
  });

  it.each([
    ['there is no reward', () => settings()],
    ['another account owns the welcomes', () => settings({ enabled: true, rewardId: 'old', ownsWelcomes: false })],
    ['the credentials are being changed', () => { settings({ enabled: true, rewardId: 'old' }); vi.mocked(isHeld).mockReturnValue(true); }],
    ['there is no usable token', () => { settings({ enabled: true, rewardId: 'old' }); vi.mocked(getValidToken).mockResolvedValue(null); }],
  ])('leaves Twitch alone when %s', async (_case, arrange) => {
    arrange();
    await resyncWelcomeReward(7);
    expect(updateCustomReward).not.toHaveBeenCalled();
  });

  it('runs after a hide still going, so a late hide is not what the reward is left as', async () => {
    settings({ enabled: true, rewardId: 'old' });
    const gate = deferred();
    vi.mocked(updateCustomReward).mockImplementationOnce(async () => { await gate.promise; return {} as never; });
    const hiding = hideWelcomeReward(7);
    const repairing = resyncWelcomeReward(7);
    await waitFor(() => expect(updateCustomReward).toHaveBeenCalledOnce());
    gate.resolve();
    await Promise.all([hiding, repairing]);
    expect(updateCustomReward).toHaveBeenLastCalledWith('acct', 'old', 'tok', expect.objectContaining({ is_enabled: true }));
  });

  it('never rejects', async () => {
    vi.mocked(getViewerWelcomeSettings).mockRejectedValue(new Error('db down'));
    await expect(resyncWelcomeReward(7)).resolves.toBeUndefined();
  });
});
