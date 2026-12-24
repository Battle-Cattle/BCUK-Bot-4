import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({ getStreamerByDiscordId: vi.fn(), getViewerWelcomeSettings: vi.fn(), AccessLevel: ACCESS_LEVEL_MOCK }));
vi.mock('../../twitch/welcome/welcomeReward', () => ({ enableWelcomeReward: vi.fn(), disableWelcomeReward: vi.fn() }));
vi.mock('../csrf', () => ({
  csrfProtection: (req: any, res: any, next: any) => (req.headers['x-bad-csrf'] ? res.status(403).end() : next()),
}));
vi.mock('../middleware', () => ({ requireAuth: (_req: any, _res: any, next: any) => next() }));

import supertest from 'supertest';
import { router, loadWelcomePanel } from './channelPointsAdminWelcome';
import { getStreamerByDiscordId, getViewerWelcomeSettings } from '../../db';
import { enableWelcomeReward, disableWelcomeReward } from '../../twitch/welcome/welcomeReward';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser } from '../../test-utils/fixtures';

/** Posts the welcome form as a signed-in user. */
function post(body: Record<string, string>) {
  return supertest(buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: makeSessionUser({}) }))
    .post('/settings/welcome').type('form').send(body);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 7 } as never);
  vi.mocked(enableWelcomeReward).mockResolvedValue(null);
  vi.mocked(disableWelcomeReward).mockResolvedValue(null);
});

describe('POST /settings/welcome', () => {
  it('switches on with the submitted cost', async () => {
    const res = await post({ enabled: 'on', cost: '500' });
    expect(res.headers.location).toBe('/channel-points?success=welcome_on');
    expect(enableWelcomeReward).toHaveBeenCalledWith(7, 500);
  });

  it('needs a CSRF token', async () => {
    const app = buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: makeSessionUser({}) });
    const res = await supertest(app).post('/settings/welcome').set('x-bad-csrf', '1').type('form').send({ enabled: 'on', cost: '5' });
    expect(res.status).toBe(403);
    expect(enableWelcomeReward).not.toHaveBeenCalled();
  });

  it('switches off whatever the cost field holds', async () => {
    const res = await post({ cost: '' });
    expect(res.headers.location).toBe('/channel-points?success=welcome_off');
    expect(disableWelcomeReward).toHaveBeenCalledWith(7);
  });

  it.each(['', '0', 'abc'])('refuses to switch on with the cost %j', async (cost) => {
    const res = await post({ enabled: 'on', cost });
    expect(res.headers.location).toBe('/channel-points?error=welcome_invalid_cost');
    expect(enableWelcomeReward).not.toHaveBeenCalled();
  });

  it('passes on why it failed', async () => {
    vi.mocked(enableWelcomeReward).mockResolvedValue('welcome_unsupported');
    expect((await post({ enabled: 'on', cost: '5' })).headers.location).toBe('/channel-points?error=welcome_unsupported');
    vi.mocked(disableWelcomeReward).mockRejectedValue(new Error('db down'));
    expect((await post({})).headers.location).toBe('/channel-points?error=welcome_switch_failed');
  });

  it('refuses someone who is not a streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    expect((await post({ enabled: 'on', cost: '5' })).headers.location).toBe('/channel-points?error=not_a_streamer');
    expect(enableWelcomeReward).not.toHaveBeenCalled();
  });
});

describe('loadWelcomePanel', () => {
  const CONNECTED = { isConnected: true, needsReconnect: false };
  const stored = { enabled: true, rewardId: 'r', connectedAccountId: 'a', ownsWelcomes: true };
  const good = { id: 'r', cost: 900, is_enabled: true, is_user_input_required: true, should_redemptions_skip_request_queue: false };

  it('starts from the default cost before there is a reward', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ ...stored, enabled: false, rewardId: null });
    await expect(loadWelcomePanel({ id: 7 }, CONNECTED, [])).resolves.toMatchObject({ cost: 1000 });
  });

  it('is null for someone who is not a streamer', async () => {
    await expect(loadWelcomePanel(null, CONNECTED, [])).resolves.toBeNull();
  });

  it.each([
    ['a working reward', true, [good], null, 900],
    ['a missing reward', true, [], 'not_redeemable', null],
    ['a reward that skips the queue', true, [{ ...good, should_redemptions_skip_request_queue: true }], 'not_redeemable', 900],
    ['a reward still enabled while off', false, [good], 'still_visible', 900],
    ['rewards that could not be listed', true, [], null, null, { isConnected: false, needsReconnect: false }],
  ])('describes %s', async (_label, enabled, rewards, warning, cost, connection = CONNECTED) => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ ...stored, enabled });
    await expect(loadWelcomePanel({ id: 7 }, connection, rewards as never)).resolves.toEqual({ enabled, rewardId: 'r', ownsWelcomes: true, warning, cost });
  });
});
