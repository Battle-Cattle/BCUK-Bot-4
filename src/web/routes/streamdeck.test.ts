import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

const API_KEY_OWNER = 'user-1';

const KEY_ID = vi.hoisted(() => 7);
vi.mock('../apiKeyAuth', () => ({
  requireStreamdeckPermission: () => [(req: any, _res: any, next: any) => {
    req.apiKey = { id: KEY_ID, discordId: API_KEY_OWNER, permissions: [], hash: 'key-hash' };
    next();
  }],
}));

vi.mock('../../db', () => ({
  getAllSfxTriggers: vi.fn(),
  isKeyApprovedForGuild: vi.fn(),
  getApprovedGuildIdsForKey: vi.fn(),
  findTrigger: vi.fn(),
  findSoundFiles: vi.fn(),
}));

// The advanced-commands sub-router pulls in the command runtime; its own routes are tested in
// streamdeckAdvancedCommands.test.ts.
vi.mock('./streamdeckAdvancedCommands', async () => ({ default: (await import('express')).Router() }));
vi.mock('./streamdeckSharedVideos', async () => ({ default: (await import('express')).Router() }));
// Same for the raffle sub-router (streamdeckRaffle.test.ts).
vi.mock('./streamdeckRaffle', async () => ({ default: (await import('express')).Router() }));
// And the clip one (streamdeckClip.test.ts).
vi.mock('./streamdeckClip', async () => ({ default: (await import('express')).Router() }));

vi.mock('../../audio/soundSelector', () => ({
  pickWeightedRandom: vi.fn(),
}));

vi.mock('../../audio/sfxPlayer', () => ({
  playFile: vi.fn(),
  VoiceNotConnectedError: class VoiceNotConnectedError extends Error {
    constructor() { super('Not connected to a voice channel'); this.name = 'VoiceNotConnectedError'; }
  },
}));

vi.mock('../../shared/statusStore', () => ({
  setVoicePlaying: vi.fn(),
}));

vi.mock('../../discord/discordUtils', () => ({
  getAvailableVoiceChannels: vi.fn(),
}));

vi.mock('../../audio/audioPlayer', () => ({
  connect: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('../../discord/discordClientStore', () => ({
  getDiscordClient: vi.fn(),
}));

vi.mock('../../discord/voicePresence', () => ({
  getActiveGuildForUser: vi.fn(),
}));

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

import supertest from 'supertest';
import router from './streamdeck';
import { getAllSfxTriggers, getApprovedGuildIdsForKey } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';

/** Builds a supertest-ready app: the streamdeck router with a JSON body parser and no session stub (routes are key-authenticated). */
function buildApp() {
  return buildTestApp({ router, bodyParser: 'json' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAllSfxTriggers).mockResolvedValue([]);
  vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue([]);
});

describe('streamdeck router composition', () => {
  it('mounts the SFX sub-router', async () => {
    vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue(['guild-123']);
    const res = await supertest(buildApp()).get('/sfx').expect(200);
    expect(res.body).toEqual({ ok: true, triggers: [] });
  });

  it('mounts the voice sub-router', async () => {
    const res = await supertest(buildApp()).get('/voice/channels').expect(200);
    expect(res.body).toEqual({ ok: true, guilds: [] });
  });
});
