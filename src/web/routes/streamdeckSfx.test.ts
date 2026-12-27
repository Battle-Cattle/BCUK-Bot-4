import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SfxTrigger, SfxFile, SfxLookupResult } from '../../db';

const API_KEY_OWNER = 'user-1';

const KEY_ID = vi.hoisted(() => 7);
vi.mock('../apiKeyAuth', () => ({
  requireStreamdeckPermission: () => [(req: any, _res: any, next: any) => {
    req.apiKey = { id: KEY_ID, discordId: API_KEY_OWNER, permissions: [], hash: 'key-hash' };
    next();
  }],
}));

vi.mock('../../db', () => ({
  findCachedSfxTrigger: vi.fn(),
  getAllSfxTriggers: vi.fn(),
  isKeyApprovedForGuild: vi.fn(),
  getApprovedGuildIdsForKey: vi.fn(),
}));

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

vi.mock('../../discord/discordClientStore', () => ({
  getDiscordClient: vi.fn(),
}));

vi.mock('../../discord/voicePresence', () => ({
  getActiveGuildForUser: vi.fn(),
  getVoiceMemberDisplayName: vi.fn(),
}));

// One shared logger instance, so tests can assert on the route's log lines.
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: () => log }));

import supertest from 'supertest';
import router from './streamdeckSfx';
import { findCachedSfxTrigger, getAllSfxTriggers, isKeyApprovedForGuild, getApprovedGuildIdsForKey } from '../../db';
import { pickWeightedRandom } from '../../audio/soundSelector';
import { playFile, VoiceNotConnectedError } from '../../audio/sfxPlayer';
import { setVoicePlaying } from '../../shared/statusStore';
import { getDiscordClient } from '../../discord/discordClientStore';
import { getActiveGuildForUser, getVoiceMemberDisplayName } from '../../discord/voicePresence';
import { buildTestApp } from '../../test-utils/expressTestApp';

const TRIGGER: SfxTrigger = {
  id: BigInt(1),
  trigger_command: '!ding',
  category_id: null,
  hidden: false,
  description: null,
};

const FILES: SfxFile[] = [
  { id: 1, trigger_id: BigInt(1), file: 'ding.mp3', trigger_command: null, weight: 1, hidden: false, category_id: null },
];

const LOOKUP: SfxLookupResult = { trigger: TRIGGER, files: FILES };

/** Fake Discord client; channel lookups aren't exercised by SFX routes. */
function makeClient() {
  return { channels: { fetch: vi.fn() } } as any;
}

/** Builds a supertest-ready app: the streamdeck-SFX router with a JSON body parser and no session stub (routes are key-authenticated). */
function buildApp() {
  return buildTestApp({ router, bodyParser: 'json' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getAllSfxTriggers).mockResolvedValue([]);
  vi.mocked(findCachedSfxTrigger).mockResolvedValue(null);
  vi.mocked(pickWeightedRandom).mockReturnValue('ding.mp3');
  vi.mocked(getDiscordClient).mockReturnValue(makeClient());
  vi.mocked(getActiveGuildForUser).mockReturnValue('guild-123');
  vi.mocked(getVoiceMemberDisplayName).mockReturnValue(null);
  vi.mocked(isKeyApprovedForGuild).mockResolvedValue(true);
  vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue(['guild-123']);
});

describe('POST /sfx', () => {
  it('calls playFile with the bare filename and the presence-resolved guild', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    vi.mocked(pickWeightedRandom).mockReturnValue('only1_v2.mp3');

    await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!ding' })
      .expect(200);

    expect(vi.mocked(playFile)).toHaveBeenCalledWith('only1_v2.mp3', 'guild-123');
    expect(vi.mocked(playFile)).not.toHaveBeenCalledWith(expect.stringContaining('/'), expect.anything());
  });

  it('returns 200 and the filename on success', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    vi.mocked(pickWeightedRandom).mockReturnValue('ding.mp3');

    const res = await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!ding' })
      .expect(200);

    expect(res.body).toEqual({ ok: true, file: 'ding.mp3' });
    expect(vi.mocked(setVoicePlaying)).toHaveBeenCalledWith('guild-123', 'ding.mp3', '!ding', { source: 'streamdeck', user: null });
  });

  it('records the key owner\'s name from the guild voice cache as who pressed the button, with no channel', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    vi.mocked(pickWeightedRandom).mockReturnValue('ding.mp3');
    vi.mocked(getVoiceMemberDisplayName).mockReturnValue('Alice D');

    await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(200);

    expect(vi.mocked(getVoiceMemberDisplayName)).toHaveBeenCalledWith(expect.anything(), 'guild-123', API_KEY_OWNER);
    expect(vi.mocked(setVoicePlaying)).toHaveBeenCalledWith('guild-123', 'ding.mp3', '!ding', { source: 'streamdeck', user: 'Alice D' });
    expect(vi.mocked(setVoicePlaying).mock.calls[0]?.[3]).not.toHaveProperty('channel');
  });

  it('logs how long the request took to handle at info level when it was quick', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    // First call stamps the arrival, the second measures it after playFile.
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_012);

    try {
      await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(200);
    } finally {
      now.mockRestore();
    }

    expect(log.info).toHaveBeenCalledWith(expect.stringMatching(/'ding\.mp3'.*request handled in 12ms/));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('logs a warning when the request took longer than 250ms to handle', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    // First call stamps the arrival, the second measures it after playFile.
    const now = vi.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_400);

    try {
      await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(200);
    } finally {
      now.mockRestore();
    }

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('request handled in 400ms'));
    expect(log.info).not.toHaveBeenCalled();
  });

  it('normalises the command to lowercase before lookup', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);

    await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!DING' })
      .expect(200);

    expect(vi.mocked(findCachedSfxTrigger)).toHaveBeenCalledWith('!ding');
  });

  it('returns 400 when command field is missing', async () => {
    const res = await supertest(buildApp()).post('/sfx').send({}).expect(400);
    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(playFile)).not.toHaveBeenCalled();
  });

  it('returns 400 when command is whitespace only', async () => {
    const res = await supertest(buildApp()).post('/sfx').send({ command: '   ' }).expect(400);
    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(playFile)).not.toHaveBeenCalled();
  });

  it('returns 503 when the key owner is not connected to voice in any guild', async () => {
    vi.mocked(getActiveGuildForUser).mockReturnValue(null);

    const res = await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(503);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(playFile)).not.toHaveBeenCalled();
  });

  it('returns 403 when the key is not approved for the resolved guild', async () => {
    vi.mocked(isKeyApprovedForGuild).mockResolvedValue(false);

    const res = await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(403);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(playFile)).not.toHaveBeenCalled();
  });

  it('returns a JSON 500 when the guild-approval lookup fails', async () => {
    vi.mocked(isKeyApprovedForGuild).mockRejectedValue(new Error('db down'));

    const res = await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(500);

    expect(res.body).toEqual({ ok: false, error: 'Database error' });
    expect(vi.mocked(playFile)).not.toHaveBeenCalled();
  });

  it('returns 503 when Discord client is not ready', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);

    const res = await supertest(buildApp()).post('/sfx').send({ command: '!ding' }).expect(503);

    expect(res.body).toMatchObject({ ok: false });
  });

  it('returns 404 when trigger is not found', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(null);

    const res = await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!unknown' })
      .expect(404);

    expect(res.body).toMatchObject({ ok: false, error: 'Unknown command' });
  });

  it('returns 404 when trigger has no sound files', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue({ trigger: TRIGGER, files: [] });

    const res = await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!ding' })
      .expect(404);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(playFile)).not.toHaveBeenCalled();
  });

  it('returns 503 when bot is not connected to a voice channel', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    vi.mocked(playFile).mockImplementation(() => { throw new VoiceNotConnectedError(); });

    const res = await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!ding' })
      .expect(503);

    expect(res.body).toMatchObject({ ok: false, error: 'Bot is not connected to a voice channel' });
  });

  it('returns 500 when playFile throws an unexpected error', async () => {
    vi.mocked(findCachedSfxTrigger).mockResolvedValue(LOOKUP);
    vi.mocked(playFile).mockImplementation(() => { throw new Error('FFMPEG crashed'); });

    const res = await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!ding' })
      .expect(500);

    expect(res.body).toMatchObject({ ok: false });
  });

  it('returns 500 on DB error looking up the cached trigger', async () => {
    vi.mocked(findCachedSfxTrigger).mockRejectedValue(new Error('DB gone'));

    const res = await supertest(buildApp())
      .post('/sfx')
      .send({ command: '!ding' })
      .expect(500);

    expect(res.body).toMatchObject({ ok: false });
  });
});

describe('GET /sfx', () => {
  it('returns every SFX trigger, hidden ones included, with only the fields the plugin uses', async () => {
    const triggers = [
      { triggerId: '1', triggerCommand: '!ding', description: null, hidden: false, categoryId: null, categoryName: null, files: [{ id: 1, file: 'ding.mp3', weight: 1, hidden: false }] },
      { triggerId: '2', triggerCommand: '!secret', description: 'Shh', hidden: true, categoryId: 3, categoryName: 'Memes', files: [{ id: 2, file: 'shh.mp3', weight: 1, hidden: true }] },
    ];
    vi.mocked(getAllSfxTriggers).mockResolvedValue(triggers as any);

    const res = await supertest(buildApp()).get('/sfx').expect(200);

    expect(res.body).toEqual({
      ok: true,
      triggers: [
        { triggerCommand: '!ding', categoryName: null, description: null },
        { triggerCommand: '!secret', categoryName: 'Memes', description: 'Shh' },
      ],
    });
  });

  it('leaves out triggers with no sound files', async () => {
    const triggers = [
      { triggerId: '1', triggerCommand: '!ding', description: null, hidden: false, categoryId: null, categoryName: null, files: [{ id: 1, file: 'ding.mp3', weight: 1, hidden: false }] },
      { triggerId: '2', triggerCommand: '!empty', description: null, hidden: false, categoryId: null, categoryName: null, files: [] },
    ];
    vi.mocked(getAllSfxTriggers).mockResolvedValue(triggers as any);

    const res = await supertest(buildApp()).get('/sfx').expect(200);

    expect(res.body.triggers.map((t: { triggerCommand: string }) => t.triggerCommand)).toEqual(['!ding']);
  });

  it('lists a command shared by several triggers once, as the lower-id trigger that plays', async () => {
    const triggers = [
      { triggerId: '10', triggerCommand: '!Ding', description: 'newer', hidden: false, categoryId: null, categoryName: 'A', files: [{ id: 3, file: 'b.mp3', weight: 1, hidden: false }] },
      { triggerId: '9', triggerCommand: '!ding ', description: 'older', hidden: false, categoryId: null, categoryName: 'B', files: [{ id: 2, file: 'a.mp3', weight: 1, hidden: false }] },
    ];
    vi.mocked(getAllSfxTriggers).mockResolvedValue(triggers as any);

    const res = await supertest(buildApp()).get('/sfx').expect(200);

    expect(res.body.triggers).toEqual([{ triggerCommand: '!ding ', categoryName: 'B', description: 'older' }]);
  });

  it('leaves out a shared command when the lower-id trigger that plays has no sound files', async () => {
    const triggers = [
      { triggerId: '1', triggerCommand: '!ding', description: null, hidden: false, categoryId: null, categoryName: null, files: [] },
      { triggerId: '2', triggerCommand: '!ding', description: null, hidden: false, categoryId: null, categoryName: null, files: [{ id: 1, file: 'ding.mp3', weight: 1, hidden: false }] },
    ];
    vi.mocked(getAllSfxTriggers).mockResolvedValue(triggers as any);

    const res = await supertest(buildApp()).get('/sfx').expect(200);

    expect(res.body.triggers).toEqual([]);
  });

  it('returns 500 on DB error', async () => {
    vi.mocked(getAllSfxTriggers).mockRejectedValue(new Error('DB gone'));

    const res = await supertest(buildApp()).get('/sfx').expect(500);

    expect(res.body).toMatchObject({ ok: false });
  });

  it('returns 403 when the key is not approved for any guild', async () => {
    vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue([]);

    const res = await supertest(buildApp()).get('/sfx').expect(403);

    expect(res.body).toMatchObject({ ok: false });
    expect(getAllSfxTriggers).not.toHaveBeenCalled();
  });
});
