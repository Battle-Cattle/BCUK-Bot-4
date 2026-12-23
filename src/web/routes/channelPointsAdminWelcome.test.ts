import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(),
  updateViewerWelcomeMessage: vi.fn(),
  deleteViewerWelcome: vi.fn(),
  AccessLevel: ACCESS_LEVEL_MOCK,
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, res: any, next: any) => (req.headers['x-bad-csrf'] ? res.status(403).end() : next()),
}));

vi.mock('../middleware', () => ({
  requireAuth: (req: any, res: any, next: any) => (req.headers['x-signed-out'] ? res.redirect('/login') : next()),
}));

import supertest from 'supertest';
import { router } from './channelPointsAdminWelcome';
import { getStreamerByDiscordId, updateViewerWelcomeMessage, deleteViewerWelcome } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { makeSessionUser } from '../../test-utils/fixtures';

const USER = makeSessionUser({ isOwner: false });

/** Posts a form to the welcome router as a signed-in user. */
function post(path: string, body: Record<string, string> = {}) {
  return supertest(buildTestApp({ router, bodyParser: 'urlencoded', sessionUser: USER })).post(path).type('form').send(body);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getStreamerByDiscordId).mockResolvedValue({ id: 123, twitch_name: 'streamer' } as any);
  vi.mocked(updateViewerWelcomeMessage).mockResolvedValue(true);
  vi.mocked(deleteViewerWelcome).mockResolvedValue(true);
});

describe('POST /welcome/:twitchUserId', () => {
  it('saves the trimmed message against the requester\'s own channel', async () => {
    const res = await post('/welcome/555', { message: '  hello  ' });
    expect(res.headers.location).toBe('/channel-points?success=welcome_saved');
    expect(updateViewerWelcomeMessage).toHaveBeenCalledWith(123, '555', 'hello');
  });

  it.each(['', '!ban', 'see example.com', 'hi @someone', 'x'.repeat(301)])('refuses the message %j', async (message) => {
    const res = await post('/welcome/555', { message });
    expect(res.headers.location).toBe('/channel-points?error=welcome_invalid');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
  });

  it('says so when this streamer has no message for that viewer', async () => {
    vi.mocked(updateViewerWelcomeMessage).mockResolvedValue(false);
    const res = await post('/welcome/999', { message: 'hello' });
    expect(res.headers.location).toBe('/channel-points?error=welcome_not_found');
  });

  it('reports a failed save', async () => {
    vi.mocked(updateViewerWelcomeMessage).mockRejectedValue(new Error('db down'));
    const res = await post('/welcome/555', { message: 'hello' });
    expect(res.headers.location).toBe('/channel-points?error=welcome_save_failed');
  });
});

describe('POST /welcome/:twitchUserId/delete', () => {
  it('removes the message from the requester\'s own channel', async () => {
    const res = await post('/welcome/555/delete');
    expect(res.headers.location).toBe('/channel-points?success=welcome_removed');
    expect(deleteViewerWelcome).toHaveBeenCalledWith(123, '555');
  });

  it('says so when this streamer has no message for that viewer', async () => {
    vi.mocked(deleteViewerWelcome).mockResolvedValue(false);
    const res = await post('/welcome/999/delete');
    expect(res.headers.location).toBe('/channel-points?error=welcome_not_found');
  });

  it('reports a failed removal', async () => {
    vi.mocked(deleteViewerWelcome).mockRejectedValue(new Error('db down'));
    const res = await post('/welcome/555/delete');
    expect(res.headers.location).toBe('/channel-points?error=welcome_save_failed');
  });
});

describe('welcome routes: access', () => {
  it.each(['/welcome/555', '/welcome/555/delete'])('refuses %s from someone who is not a streamer', async (path) => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const res = await post(path, { message: 'hello' });
    expect(res.headers.location).toBe('/channel-points?error=not_a_streamer');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });

  it.each(['/welcome/abc', '/welcome/abc/delete'])('refuses the bad viewer ID in %s', async (path) => {
    const res = await post(path, { message: 'hello' });
    expect(res.headers.location).toBe('/channel-points?error=welcome_not_found');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });

  it.each(['/welcome/555', '/welcome/555/delete'])('requires a signed-in user on %s', async (path) => {
    const res = await post(path, { message: 'hello' }).set('x-signed-out', '1');
    expect(res.headers.location).toBe('/login');
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });

  it.each(['/welcome/555', '/welcome/555/delete'])('checks CSRF on %s', async (path) => {
    const res = await post(path, { message: 'hello' }).set('x-bad-csrf', '1');
    expect(res.status).toBe(403);
    expect(updateViewerWelcomeMessage).not.toHaveBeenCalled();
    expect(deleteViewerWelcome).not.toHaveBeenCalled();
  });
});
