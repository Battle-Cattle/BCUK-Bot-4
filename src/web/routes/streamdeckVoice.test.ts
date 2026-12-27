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
  isKeyApprovedForGuild: vi.fn(),
  getApprovedGuildIdsForKey: vi.fn(),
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
import router from './streamdeckVoice';
import { isKeyApprovedForGuild, getApprovedGuildIdsForKey } from '../../db';
import { getAvailableVoiceChannels } from '../../discord/discordUtils';
import { connect, disconnect } from '../../audio/audioPlayer';
import { getDiscordClient } from '../../discord/discordClientStore';
import { getActiveGuildForUser } from '../../discord/voicePresence';
import { buildTestApp } from '../../test-utils/expressTestApp';

/** Fake Discord client whose channels.fetch resolves any channel to the given guildId, with one cached guild name. */
function makeClient(channelGuildId: string | null = 'guild-123') {
  return {
    guilds: { cache: new Map([['guild-123', { id: 'guild-123', name: 'Battle Cattle' }]]) },
    channels: {
      fetch: vi.fn(async (channelId: string) =>
        channelGuildId ? { id: channelId, guildId: channelGuildId } : null,
      ),
    },
  } as any;
}

/** Builds a supertest-ready app: the streamdeck-voice router with a JSON body parser and no session stub (routes are key-authenticated). */
function buildApp() {
  return buildTestApp({ router, bodyParser: 'json' });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getDiscordClient).mockReturnValue(makeClient());
  vi.mocked(connect).mockResolvedValue(undefined);
  vi.mocked(getAvailableVoiceChannels).mockResolvedValue([]);
  vi.mocked(isKeyApprovedForGuild).mockResolvedValue(true);
  vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue(['guild-123']);
  vi.mocked(getActiveGuildForUser).mockReturnValue(null);
});

describe('GET /voice/channels', () => {
  it('returns voice channels grouped by every guild the key is approved for', async () => {
    vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue(['guild-123', '900000000000000002']);
    const channelsA = [{ id: 'ch1', name: 'General' }];
    const channelsB = [{ id: 'ch2', name: 'Hangout' }];
    vi.mocked(getAvailableVoiceChannels).mockImplementation(async (guildId: string) =>
      (guildId === 'guild-123' ? channelsA : channelsB) as any,
    );

    const res = await supertest(buildApp()).get('/voice/channels').expect(200);

    expect(res.body).toEqual({
      ok: true,
      guilds: [
        { guildId: 'guild-123', guildName: 'Battle Cattle', channels: channelsA },
        // Not in the client's guild cache, so no name: the plugin falls back to "Server <id>".
        { guildId: '900000000000000002', guildName: null, channels: channelsB },
      ],
    });
  });

  it('returns 500 on error', async () => {
    vi.mocked(getApprovedGuildIdsForKey).mockRejectedValue(new Error('DB down'));

    const res = await supertest(buildApp()).get('/voice/channels').expect(500);

    expect(res.body).toMatchObject({ ok: false });
  });

  it('reports an empty channel list for a guild whose fetch fails, without failing the other guilds', async () => {
    vi.mocked(getApprovedGuildIdsForKey).mockResolvedValue(['guild-123', '900000000000000002']);
    const channelsB = [{ id: 'ch2', name: 'Hangout' }];
    vi.mocked(getAvailableVoiceChannels).mockImplementation(async (guildId: string) => {
      if (guildId === 'guild-123') throw new Error('Unknown Guild');
      return channelsB as any;
    });

    const res = await supertest(buildApp()).get('/voice/channels').expect(200);

    expect(res.body).toEqual({
      ok: true,
      guilds: [
        { guildId: 'guild-123', guildName: 'Battle Cattle', channels: [] },
        { guildId: '900000000000000002', guildName: null, channels: channelsB },
      ],
    });
  });
});

describe('POST /voice/join', () => {
  it('returns 400 when channelId is missing', async () => {
    const res = await supertest(buildApp()).post('/voice/join').send({}).expect(400);
    expect(res.body).toMatchObject({ ok: false });
  });

  it('does not crash when the request has no body at all', async () => {
    const res = await supertest(buildApp()).post('/voice/join').expect(400);
    expect(res.body).toMatchObject({ ok: false });
  });

  it('returns 400 when channelId is not a valid Discord snowflake', async () => {
    const res = await supertest(buildApp()).post('/voice/join').send({ channelId: 'not-a-snowflake' }).expect(400);
    expect(res.body).toMatchObject({ ok: false });
  });

  it('returns 503 when Discord client is not ready', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);

    const res = await supertest(buildApp())
      .post('/voice/join')
      .send({ channelId: '123456789012345678' })
      .expect(503);

    expect(res.body).toMatchObject({ ok: false });
  });

  it('disconnects and then joins the channel, resolving the guild from the channel ID', async () => {
    const client = makeClient('guild-123');
    vi.mocked(getDiscordClient).mockReturnValue(client);

    const res = await supertest(buildApp())
      .post('/voice/join')
      .send({ channelId: '123456789012345678' })
      .expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('guild-123');
    expect(vi.mocked(connect)).toHaveBeenCalledWith(client, 'guild-123', '123456789012345678');
    expect(vi.mocked(isKeyApprovedForGuild)).toHaveBeenCalledWith(KEY_ID, 'guild-123');
    expect(vi.mocked(disconnect).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(connect).mock.invocationCallOrder[0]!);
  });

  it('returns 400 when the channel does not resolve to any guild', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeClient(null));

    const res = await supertest(buildApp())
      .post('/voice/join')
      .send({ channelId: '123456789012345678' })
      .expect(400);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(connect)).not.toHaveBeenCalled();
  });

  it('returns 403 when the key is not approved for the channel\'s guild', async () => {
    vi.mocked(isKeyApprovedForGuild).mockResolvedValue(false);

    const res = await supertest(buildApp())
      .post('/voice/join')
      .send({ channelId: '123456789012345678' })
      .expect(403);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(connect)).not.toHaveBeenCalled();
  });

  it('returns 500 when connect throws', async () => {
    vi.mocked(connect).mockRejectedValue(new Error('No permission'));

    const res = await supertest(buildApp())
      .post('/voice/join')
      .send({ channelId: '123456789012345678' })
      .expect(500);

    expect(res.body).toMatchObject({ ok: false });
  });
});

describe('POST /voice/leave', () => {
  it('falls back to the key owner\'s live voice presence when channelId and guildId are both missing', async () => {
    vi.mocked(getActiveGuildForUser).mockReturnValue('guild-123');

    const res = await supertest(buildApp()).post('/voice/leave').send({}).expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('guild-123');
    expect(vi.mocked(getActiveGuildForUser)).toHaveBeenCalledWith(expect.anything(), API_KEY_OWNER);
  });

  it('returns 503 when neither channelId nor guildId is given and the key owner has no live voice presence', async () => {
    const res = await supertest(buildApp()).post('/voice/leave').send({}).expect(503);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(disconnect)).not.toHaveBeenCalled();
  });

  it('does not crash when the request has no body at all (e.g. a client that sends no Content-Type)', async () => {
    vi.mocked(getActiveGuildForUser).mockReturnValue('guild-123');

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('guild-123');
  });

  it('resolves the guild from channelId and disconnects', async () => {
    const client = makeClient('guild-123');
    vi.mocked(getDiscordClient).mockReturnValue(client);

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ channelId: '123456789012345678' })
      .expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('guild-123');
  });

  it('uses an explicit guildId directly, bypassing channel resolution entirely', async () => {
    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ guildId: '900000000000000002' })
      .expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('900000000000000002');
    expect(vi.mocked(isKeyApprovedForGuild)).toHaveBeenCalledWith(KEY_ID, '900000000000000002');
  });

  it('falls back to an explicit guildId when the channel no longer exists (e.g. deleted while connected)', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeClient(null));

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ channelId: '123456789012345678', guildId: '900000000000000002' })
      .expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('900000000000000002');
    expect(vi.mocked(isKeyApprovedForGuild)).toHaveBeenCalledWith(KEY_ID, '900000000000000002');
  });

  it('returns 400 when only channelId is given and the channel no longer exists', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(makeClient(null));

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ channelId: '123456789012345678' })
      .expect(400);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(disconnect)).not.toHaveBeenCalled();
  });

  it('returns 403 when the key is not approved for the channel\'s guild', async () => {
    vi.mocked(isKeyApprovedForGuild).mockResolvedValue(false);

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ channelId: '123456789012345678' })
      .expect(403);

    expect(res.body).toMatchObject({ ok: false });
    expect(vi.mocked(disconnect)).not.toHaveBeenCalled();
  });

  it('returns 503 when Discord client is not ready and only channelId is given', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ channelId: '123456789012345678' })
      .expect(503);

    expect(res.body).toMatchObject({ ok: false });
  });

  it('does not require the Discord client when guildId is given explicitly', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);

    const res = await supertest(buildApp())
      .post('/voice/leave')
      .send({ guildId: '900000000000000002' })
      .expect(200);

    expect(res.body).toEqual({ ok: true });
    expect(vi.mocked(disconnect)).toHaveBeenCalledWith('900000000000000002');
  });
});
