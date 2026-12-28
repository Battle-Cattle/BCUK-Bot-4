import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: () => logger }));

vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(),
  listViewerWelcomes: vi.fn(),
  updateViewerWelcomeMessage: vi.fn(),
  deleteViewerWelcome: vi.fn(),
  getViewerWelcomeSettings: vi.fn(),
  listLiveWelcomeRewards: vi.fn(async () => []),
  markWelcomeRewardHidden: vi.fn(),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

vi.mock('../../twitch/welcome/welcomeReward', () => ({ enableWelcomeReward: vi.fn(), disableWelcomeReward: vi.fn() }));
vi.mock('../../twitch/eventsub/twitchEventSubCreate', () => ({ hasAuthFailedSubs: vi.fn() }));
vi.mock('./streamerRewards', () => ({ listStreamerRewards: vi.fn() }));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, res: any, next: any) => {
    if (req.headers['x-bad-csrf']) return res.status(403).end();
    req.csrfToken = () => 'test-csrf-token';
    res.locals.csrfToken = 'test-csrf-token';
    next();
  },
}));

vi.mock('../middleware', () => ({
  requireAuth: (req: any, res: any, next: any) => (req.headers['x-signed-out'] ? res.redirect('/login') : next()),
}));

import supertest from 'supertest';
import router from './viewerWelcomes';
import { getStreamerByDiscordId, listViewerWelcomes, updateViewerWelcomeMessage, deleteViewerWelcome, getViewerWelcomeSettings } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser } from '../../test-utils/fixtures';

const USER = makeSessionUser({ isOwner: false });

/** Posts a form to the welcome router as a signed-in user. */
function post(path: string, body: Record<string, string> = {}) {
  return supertest(buildApp()).post(path).type('form').send(body);
}

/** A supertest-ready app whose render stub returns the view's locals as JSON. */
function buildApp() {
  return buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: USER, mockRender: 'spread' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123, twitch_name: 'streamer' } as any);
  vi.mocked(updateViewerWelcomeMessage).mockResolvedValue(true);
  vi.mocked(deleteViewerWelcome).mockResolvedValue(true);
  vi.mocked(listViewerWelcomes).mockResolvedValue([]);
});

describe('GET /', () => {
  it('lists the requester\'s own messages and passes on a known result code', async () => {
    vi.mocked(listViewerWelcomes).mockResolvedValue([{ twitchUserId: '555' } as any]);
    const res = await supertest(buildApp()).get('/?success=welcome_removed&error=nonsense');
    expect(listViewerWelcomes).toHaveBeenCalledWith(123, 51, 0);
    expect(res.body).toMatchObject({ welcomes: [{ twitchUserId: '555' }], success: 'welcome_removed', error: null });
  });

  it.each([['3', 3, 100], ['0', 1, 0], ['abc', 1, 0], ['999999999999', 100_000, 4_999_950]])(
    'reads page %s as page %i', async (asked, page, offset) => {
      const res = await supertest(buildApp()).get(`/?page=${asked}`);
      expect(listViewerWelcomes).toHaveBeenCalledWith(123, 51, offset);
      expect(res.body.page).toBe(page);
    });

  it.each([[50, false], [51, true]])('shows 50 of %i rows and says whether there are more', async (count, more) => {
    vi.mocked(listViewerWelcomes).mockResolvedValue(Array.from({ length: count }, () => ({}) as any));
    const res = await supertest(buildApp()).get('/');
    expect(res.body.welcomes).toHaveLength(50);
    expect(res.body.hasNextPage).toBe(more);
  });

  it('returns to the page the form was posted from', async () => {
    const saved = await post('/555', { message: 'hi', shown: 'old', page: '2' });
    expect(saved.headers.location).toBe('/welcome-messages?page=2&success=welcome_saved');
    vi.mocked(deleteViewerWelcome).mockResolvedValue(false);
    const stale = await post('/555/delete', { shown: 'old', page: '2' });
    expect(stale.headers.location).toBe('/welcome-messages?page=2&error=welcome_not_found');
  });

  it('still lists the messages when the welcome settings cannot be read', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123 } as any);
    vi.mocked(listViewerWelcomes).mockResolvedValue([{ twitchUserId: '555' } as any]);
    vi.mocked(getViewerWelcomeSettings).mockRejectedValueOnce(new Error('db down'));
    const res = await supertest(buildApp()).get('/');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ welcomes: [{ twitchUserId: '555' }], welcome: null, welcomeFailed: true });
  });

  it.each(['/555', '/555/delete'])('still redirects a post to %s with no body', async (path) => {
    const res = await supertest(buildApp()).post(path);
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_save_failed');
  });

  it.each(['/555', '/555/delete'])('keeps the page when the write at %s throws', async (path) => {
    vi.mocked(updateViewerWelcomeMessage).mockRejectedValue(new Error('db down'));
    vi.mocked(deleteViewerWelcome).mockRejectedValue(new Error('db down'));
    const res = await post(path, { message: 'hi', shown: 'old', page: '2' });
    expect(res.headers.location).toBe('/welcome-messages?page=2&error=welcome_save_failed');
  });

  it('serves the switch\'s form post ahead of the viewer routes', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123 } as any);
    const res = await post('/settings', {});
    expect(res.headers.location).toBe('/welcome-messages?success=welcome_off');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
  });

  it('passes the switch\'s state and its result codes to the view', async () => {
    vi.mocked(getViewerWelcomeSettings).mockResolvedValue({ enabled: false, rewardId: null, connectedAccountId: 'a', ownsWelcomes: true, welcomeAccountId: 'a' });
    const res = await supertest(buildApp()).get('/?success=welcome_on&error=welcome_unsupported');
    expect(res.body).toMatchObject({ welcome: { enabled: false, cost: 1000 }, success: 'welcome_on', error: 'welcome_unsupported' });
  });

  it('reads no messages for someone who is not a streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const res = await supertest(buildApp()).get('/');
    expect(res.body).toMatchObject({ streamer: null, welcomes: [] });
    expect(listViewerWelcomes).not.toHaveBeenCalled();
  });

  it('requires a signed-in user', async () => {
    const res = await supertest(buildApp()).get('/').set('x-signed-out', '1');
    expect(res.headers.location).toBe('/login');
    expect(listViewerWelcomes).not.toHaveBeenCalled();
  });

  it('answers 500 when the list cannot be read', async () => {
    vi.mocked(listViewerWelcomes).mockRejectedValue(new Error('db down'));
    const res = await supertest(buildApp()).get('/');
    expect(res.status).toBe(500);
    // The error page keeps the token, or its Logout button would be rejected.
    expect(res.body.csrfToken).toBe('test-csrf-token');
  });
});

describe('POST /:twitchUserId', () => {
  it('saves the trimmed message against the requester\'s own channel', async () => {
    const res = await post('/555', { message: '  hello  ', shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?success=welcome_saved');
    expect(updateViewerWelcomeMessage).toHaveBeenCalledWith(123, '555', 'hello', 'old');
    expect(logger.info).toHaveBeenCalledWith('Welcome message of viewer 555 edited for streamer 123');
  });

  it.each(['', '!ban', 'see example.com', 'hi @someone', 'x'.repeat(301)])('refuses the message %j', async (message) => {
    const res = await post('/555', { message, shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_invalid');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
  });

  it('says so when this streamer has no message for that viewer', async () => {
    vi.mocked(updateViewerWelcomeMessage).mockResolvedValue(false);
    const res = await post('/999', { message: 'hello', shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_not_found');
  });

  it('reports a failed save', async () => {
    vi.mocked(updateViewerWelcomeMessage).mockRejectedValue(new Error('db down'));
    const res = await post('/555', { message: 'hello', shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_save_failed');
  });
});

describe('POST /:twitchUserId/delete', () => {
  it('removes the message from the requester\'s own channel', async () => {
    const res = await post('/555/delete', { shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?success=welcome_removed');
    expect(deleteViewerWelcome).toHaveBeenCalledWith(123, '555', 'old');
    expect(logger.info).toHaveBeenCalledWith('Welcome message of viewer 555 removed for streamer 123');
  });

  it('says so when this streamer has no message for that viewer', async () => {
    vi.mocked(deleteViewerWelcome).mockResolvedValue(false);
    const res = await post('/999/delete', { shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_not_found');
  });

  it('reports a failed removal', async () => {
    vi.mocked(deleteViewerWelcome).mockRejectedValue(new Error('db down'));
    const res = await post('/555/delete', { shown: 'old' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_save_failed');
  });
});

describe('welcome routes: a form without the shown message', () => {
  it.each(['/555', '/555/delete'])('refuses %s and writes nothing', async (path) => {
    const res = await post(path, { message: 'hello' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_not_found');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });
});

describe('welcome routes: access', () => {
  it.each(['/555', '/555/delete'])('refuses %s from someone who is not a streamer', async (path) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const res = await post(path, { message: 'hello' });
    expect(res.headers.location).toBe('/welcome-messages?error=not_a_streamer');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });

  it.each(['/abc', '/abc/delete'])('refuses the bad viewer ID in %s', async (path) => {
    const res = await post(path, { message: 'hello' });
    expect(res.headers.location).toBe('/welcome-messages?error=welcome_not_found');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });

  it.each(['/555', '/555/delete'])('requires a signed-in user on %s', async (path) => {
    const res = await post(path, { message: 'hello' }).set('x-signed-out', '1');
    expect(res.headers.location).toBe('/login');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });

  it.each(['/555', '/555/delete'])('checks CSRF on %s', async (path) => {
    const res = await post(path, { message: 'hello' }).set('x-bad-csrf', '1');
    expect(res.status).toBe(403);
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });
});
