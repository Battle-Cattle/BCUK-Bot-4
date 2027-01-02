import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../apiKeyAuth', () => ({
  requireStreamdeckPermission: () => [(req: any, _res: any, next: any) => {
    req.apiKey = { id: 7, discordId: 'owner-1', permissions: [], hash: 'key-hash' };
    next();
  }],
}));
vi.mock('../../db', () => ({
  getApprovedGuildIdsForKey: vi.fn(),
  getStreamerByDiscordId: vi.fn(),
}));
vi.mock('../../commands/clipApi', () => ({ executeClipForApi: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

import supertest from 'supertest';
import router from './streamdeckClip';
import { getApprovedGuildIdsForKey, getStreamerByDiscordId } from '../../db';
import { executeClipForApi } from '../../commands/clipApi';
import { buildTestApp } from '../../test-utils/expressTestApp';

const app = () => buildTestApp({ router, bodyParser: 'json' });
const STREAMER = { id: 3, discord_id: 'owner-1', twitch_name: 'Streamer', twitch_user_id: 'bc1' };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue(['g1']);
  vi.mocked(getStreamerByDiscordId).mockResolvedValue(STREAMER as any);
  vi.mocked(executeClipForApi).mockResolvedValue('ok');
});

describe('POST /clip', () => {
  it('clips the key owner\'s channel', async () => {
    const res = await supertest(app()).post('/clip').expect(200);
    expect(res.body).toEqual({ ok: true });
    expect(executeClipForApi).toHaveBeenCalledWith(STREAMER, 7);
  });

  it('refuses a non-streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValueOnce({ id: 3, twitch_name: null } as any);
    const res = await supertest(app()).post('/clip').expect(403);
    expect(res.body.error).toBe('not_a_streamer');
    expect(executeClipForApi).not.toHaveBeenCalled();
  });

  it.each([
    ['offline', 409, 'stream_offline'],
    ['busy', 429, 'clip_cooldown'],
    ['rate_limited', 429, 'rate_limited'],
    ['not_authorised', 409, 'clip_not_authorised'],
    ['failed', 502, 'clip_failed'],
  ] as const)('maps %s to %d %s', async (result, status, error) => {
    vi.mocked(executeClipForApi).mockResolvedValueOnce(result);
    const res = await supertest(app()).post('/clip').expect(status);
    expect(res.body).toEqual({ ok: false, error });
  });

  it('returns 500 on an error', async () => {
    vi.mocked(executeClipForApi).mockRejectedValueOnce(new Error('boom'));
    const res = await supertest(app()).post('/clip').expect(500);
    expect(res.body).toEqual({ ok: false, error: 'Failed to make clip' });
  });
});
