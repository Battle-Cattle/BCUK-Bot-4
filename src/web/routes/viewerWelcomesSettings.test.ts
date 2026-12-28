import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({
  getStreamerById: vi.fn(), getStreamerByDiscordId: vi.fn(), getViewerWelcomeSettings: vi.fn(), listLiveWelcomeRewards: vi.fn(), markWelcomeRewardHidden: vi.fn(),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));
vi.mock('../../twitch/welcome/welcomeReward', () => ({ enableWelcomeReward: vi.fn(), disableWelcomeReward: vi.fn() }));
vi.mock('../csrf', () => ({
  csrfProtection: (req: any, res: any, next: any) => (req.headers['x-bad-csrf'] ? res.status(403).end() : next()),
}));
vi.mock('../../twitch/eventsub/twitchEventSubCreate', () => ({ hasAuthFailedSubs: vi.fn() }));
vi.mock('./streamerRewards', () => ({ listStreamerRewards: vi.fn() }));
vi.mock('../middleware', () => ({ requireAuth: (_req: any, _res: any, next: any) => next() }));

import supertest from 'supertest';
import { router, loadWelcomePanel } from './viewerWelcomesSettings';
import { getStreamerById, getStreamerByDiscordId, getViewerWelcomeSettings, listLiveWelcomeRewards, markWelcomeRewardHidden } from '../../db';
import { enableWelcomeReward, disableWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { hasAuthFailedSubs } from '../../twitch/eventsub/twitchEventSubCreate';
import { listStreamerRewards } from './streamerRewards';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser } from '../../test-utils/fixtures';

/** Posts a form as a signed-in user, the welcome form unless a path is given. */
function post(body: Record<string, string>, path = '/settings') {
  return supertest(buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: makeSessionUser({}) }))
    .post(path).type('form').send(body);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 7 } as never);
  vi.mocked(enableWelcomeReward).mockResolvedValue(null);
  vi.mocked(disableWelcomeReward).mockResolvedValue(null);
  vi.mocked(listLiveWelcomeRewards).mockResolvedValue([]);
  vi.mocked(getStreamerById).mockResolvedValue(null);
  vi.mocked(markWelcomeRewardHidden).mockResolvedValue(undefined);
});

describe('POST /settings', () => {
  it('switches on with the submitted cost', async () => {
    const res = await post({ enabled: 'on', cost: '500' });
    expect(res.headers.location).toBe('/welcome-messages?success=welcome_on');
    expect(enableWelcomeReward).toHaveBeenCalledWith(7, 500);
  });

  it('needs a CSRF token', async () => {
    const app = buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: makeSessionUser({}) });
    const res = await supertest(app).post('/settings').set('x-bad-csrf', '1').type('form').send({ enabled: 'on', cost: '5' });
    expect(res.status).toBe(403);
    expect(enableWelcomeReward).not.toHaveBeenCalled();
  });

  it('switches off whatever the cost field holds', async () => {
    const res = await post({ cost: '' });
    expect(res.headers.location).toBe('/welcome-messages?success=welcome_off');
    expect(disableWelcomeReward).toHaveBeenCalledWith(7);
  });

  it.each(['', '0', 'abc'])('refuses to switch on with the cost %j', async (cost) => {
    const res = await post({ enabled: 'on', cost });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_invalid_cost');
    expect(enableWelcomeReward).not.toHaveBeenCalled();
  });

  it('passes on why it failed', async () => {
    vi.mocked(enableWelcomeReward).mockResolvedValue('welcome_unsupported');
    expect((await post({ enabled: 'on', cost: '5' })).headers.location).toBe('/welcome-messages?error=welcome_unsupported');
    vi.mocked(disableWelcomeReward).mockRejectedValue(new Error('db down'));
    expect((await post({})).headers.location).toBe('/welcome-messages?error=welcome_switch_failed');
  });

  it('refuses someone who is not a streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    expect((await post({ enabled: 'on', cost: '5' })).headers.location).toBe('/welcome-messages?error=not_a_streamer');
    expect(enableWelcomeReward).not.toHaveBeenCalled();
  });
});

describe('loadWelcomePanel', () => {
  const STREAMER = { id: 7, twitch_name: 'streamer', eventsub_access_token: 'enc' };
  const stored = { enabled: true, rewardId: 'r', connectedAccountId: 'a', ownsWelcomes: true, welcomeAccountId: 'a' };
  const good = { id: 'r', cost: 900, is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false };
  const load = (streamer: object | null = STREAMER) => loadWelcomePanel(streamer as never);

  it('starts from the default cost before there is a reward', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ ...stored, enabled: false, rewardId: null });
    vi.mocked(listStreamerRewards).mockResolvedValue([]);
    await expect(load()).resolves.toMatchObject({ cost: 1000 });
  });

  it('is null for someone who is not a streamer', async () => {
    await expect(load(null)).resolves.toBeNull();
    expect(listStreamerRewards).not.toHaveBeenCalled();
  });

  it('gives up on a settings read that takes too long', async () => {
    vi.useFakeTimers();
    vi.mocked(getViewerWelcomeSettings).mockReturnValue(new Promise<never>(() => {}));
    const panel = expect(loadWelcomePanel(STREAMER as never)).rejects.toThrow('Welcome settings read timed out');
    await vi.advanceTimersByTimeAsync(3000);
    await panel;
    vi.useRealTimers();
  });

  it('gives up on a reward lookup that takes too long, so the page still shows', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
      vi.mocked(listStreamerRewards).mockReturnValue(new Promise(() => {}));
      const panel = load();
      await vi.advanceTimersByTimeAsync(3000);
      await expect(panel).resolves.toMatchObject({ cost: null, warning: 'unknown' });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a working reward', true, [good], null, 900],
    ['a missing reward', true, [], 'not_redeemable', null],
    ['a reward that skips the queue', true, [{ ...good, should_redemptions_skip_request_queue: true }], 'not_redeemable', 900],
    ['a reward still enabled while off', false, [good], 'still_visible', 900],
  ])('describes %s', async (_label, enabled, rewards, warning, cost) => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ ...stored, enabled });
    vi.mocked(listStreamerRewards).mockResolvedValue(rewards as never);
    await expect(load()).resolves.toEqual({ enabled, connected: true, rewardId: 'r', ownsWelcomes: true, warning, cost, stranded: [] });
  });

  it('says the reward could not be checked, not that it is missing, when listing fails', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
    vi.mocked(listStreamerRewards).mockResolvedValue(null);
    await expect(load()).resolves.toMatchObject({ warning: 'unknown', cost: null });
  });

  it.each([
    ['not connected', { ...STREAMER, eventsub_access_token: null }, false],
    ['needing to reconnect', STREAMER, true],
  ])('lists no rewards and warns of nothing while %s', async (_label, streamer, authFailed) => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(authFailed);
    await expect(load(streamer)).resolves.toMatchObject({ connected: false, warning: null, cost: null });
    expect(listStreamerRewards).not.toHaveBeenCalled();
  });
});

describe('rewards left live', () => {
  const stored = { enabled: false, rewardId: 'r', connectedAccountId: 'a', ownsWelcomes: true, welcomeAccountId: 'a' };
  const live = [{ accountId: 'a', rewardId: 'r' }, { accountId: 'b', rewardId: 's' }] as const;

  it.each([
    ['only other accounts\' while connected', { eventsub_access_token: 'enc' }, [{ accountId: 'b', rewardId: 's', current: false }]],
    ['all of them while disconnected', { eventsub_access_token: null }, [{ accountId: 'a', rewardId: 'r', current: true }, { accountId: 'b', rewardId: 's', current: false }]],
  ])('lists %s', async (_case, over, stranded) => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
    vi.mocked(listLiveWelcomeRewards).mockResolvedValue([...live]);
    vi.mocked(listStreamerRewards).mockResolvedValue([]);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(false);
    await expect(loadWelcomePanel({ id: 7, twitch_name: 's', twitch_user_id: 'a', ...over } as never)).resolves.toMatchObject({ stranded });
  });

  it('warns, without offering to dismiss, when the connected account has not taken the welcomes over', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
    vi.mocked(listLiveWelcomeRewards).mockResolvedValue([live[1]]);
    vi.mocked(listStreamerRewards).mockResolvedValue([]);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(false);
    await expect(loadWelcomePanel({ id: 7, twitch_name: 's', twitch_user_id: 'b', eventsub_access_token: 'enc' } as never))
      .resolves.toMatchObject({ stranded: [{ accountId: 'b', current: true, dismissible: false }] });
  });

  it('still warns about the current account when the failed lookup cleared its credentials', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
    vi.mocked(listLiveWelcomeRewards).mockResolvedValue([live[0]]);
    vi.mocked(listStreamerRewards).mockResolvedValue(null);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(false);
    vi.mocked(getStreamerById).mockResolvedValue({ id: 7, twitch_user_id: null, eventsub_access_token: null } as never);
    await expect(loadWelcomePanel({ id: 7, twitch_name: 's', twitch_user_id: 'a', eventsub_access_token: 'enc' } as never))
      .resolves.toMatchObject({ connected: false, stranded: [{ accountId: 'a', current: true }] });
  });

  it('keeps the row it has when it cannot be re-read', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue(stored);
    vi.mocked(listStreamerRewards).mockResolvedValue(null);
    vi.mocked(hasAuthFailedSubs).mockReturnValue(false);
    vi.mocked(getStreamerById).mockRejectedValue(new Error('db down'));
    await expect(loadWelcomePanel({ id: 7, twitch_user_id: 'a', eventsub_access_token: 'enc' } as never))
      .resolves.toMatchObject({ connected: true, warning: 'unknown' });
  });

  const REWARD_ID = '123e4567-e89b-42d3-a456-426614174000';

  it('can be dismissed on the streamer\'s own row', async () => {
    const res = await post({ account: '42', reward: REWARD_ID }, '/reward-dismissed');
    expect(res.headers.location).toBe('/welcome-messages?success=welcome_dismissed');
    expect(markWelcomeRewardHidden).toHaveBeenCalledExactlyOnceWith(7, '42', REWARD_ID);
  });

  it.each([
    ['a bad account', { account: 'x', reward: REWARD_ID }],
    ['a bad reward', { account: '42', reward: 'nope' }],
    ['nothing', {}],
  ])('refuses %s', async (_case, fields: Record<string, string>) => {
    const res = await post(fields, '/reward-dismissed');
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_switch_failed');
    expect(markWelcomeRewardHidden).not.toHaveBeenCalled();
  });

  it('refuses a stale page\'s dismissal for the account now connected', async () => {
    // The row the request began with is disconnected; the reconnect landed since.
    vi.mocked(getStreamerById).mockResolvedValue({ id: 7, twitch_user_id: '42', eventsub_access_token: 'enc' } as never);
    const res = await post({ account: '42', reward: REWARD_ID }, '/reward-dismissed');
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_switch_failed');
    expect(markWelcomeRewardHidden).not.toHaveBeenCalled();
  });

  it('reports a failed dismissal, and one by someone who is not a streamer', async () => {
    vi.mocked(markWelcomeRewardHidden).mockRejectedValue(new Error('db down'));
    const send = () => post({ account: '42', reward: REWARD_ID }, '/reward-dismissed');
    expect((await send()).headers.location).toBe('/welcome-messages?error=welcome_switch_failed');
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    expect((await send()).headers.location).toBe('/welcome-messages?error=not_a_streamer');
  });
});
