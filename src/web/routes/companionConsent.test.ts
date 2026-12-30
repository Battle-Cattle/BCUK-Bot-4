import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { waitFor } from '../../test-utils/waitFor';

vi.mock('../../db', () => ({
  API_KEY_LIMIT: 25,
  countActiveApiKeys: vi.fn(),
  createCode: vi.fn(),
  findUser: vi.fn(),
  getGuildStatusForKey: vi.fn(),
}));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
const { csrfSeen } = vi.hoisted(() => ({ csrfSeen: [] as string[] }));
vi.mock('../csrf', () => ({
  csrfProtection: (req: any, _res: any, next: any) => {
    csrfSeen.push(req.method);
    req.csrfToken = () => 'csrf';
    next();
  },
}));
vi.mock('../rateLimits', () => ({ consentLimiter: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock('../loginSession', () => ({ resolveAccessibleGuilds: vi.fn() }));
vi.mock('../serverAccessRequest', () => ({ applyAccessRequest: vi.fn() }));

import express from 'express';
import supertest from 'supertest';
import router from './companionConsent';
import { countActiveApiKeys, createCode, findUser, getGuildStatusForKey } from '../../db';
import { runStreamdeckKeyRevoke, streamdeckKeyRevokeCount } from '../../shared/streamdeckKeyQueue';
import { resolveAccessibleGuilds } from '../loginSession';
import { applyAccessRequest } from '../serverAccessRequest';

const POLICY = "default-src 'self';form-action 'self';base-uri 'self'";

/** Each pending login gets its own ID, as the router remembers answered ones. */
let requests = 0;

/** A login waiting on the consent page. */
function consent(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    redirectUri: 'http://127.0.0.1:9999/callback', appState: 'st', expiresAt: Date.now() + 60_000, codeChallenge: 'ch',
    appName: 'Deck', deviceName: 'Desk', permissions: ['sfx.play', 'voice.control', 'companion.events'],
    discordId: '42', displayName: 'Alice', requestId: `req${++requests}`, sessionGeneration: 3, ...extra,
  };
}

/** The router on an app whose session, policy header and render are stand-ins. */
function build(session: Record<string, unknown>, policy = POLICY) {
  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use((req: any, res: any, next: any) => {
    req.session = session;
    res.setHeader('Content-Security-Policy', policy);
    res.render = (view: string, locals: unknown) => res.json({ view, locals });
    next();
  });
  app.use(router);
  return supertest(app);
}

const GUILDS = [{ guild_id: '1', name: 'One' }, { guild_id: '2', name: 'Two' }];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findUser).mockResolvedValue({ discord_id: '42', session_generation: 3 } as never);
  vi.mocked(resolveAccessibleGuilds).mockResolvedValue(GUILDS as never);
  vi.mocked(countActiveApiKeys).mockResolvedValue(0);
  vi.mocked(createCode).mockResolvedValue('the-code');
  vi.mocked(getGuildStatusForKey).mockImplementation(async (_id, guildId) => (guildId === '1' ? { status: 'revoked' } : { status: 'pending' }) as never);
});

/** Posts an answer to the pending login. */
const answer = (session: Record<string, unknown>, form: Record<string, unknown>) =>
  build(session).post('/companion/consent').type('form')
    .send({ request_id: (session.companionConsent as { requestId?: string } | undefined)?.requestId, ...form });

describe('GET /companion/consent', () => {
  it('shows the request, lets the form end at the app and is never cached', async () => {
    const res = await build({ companionConsent: consent() }).get('/companion/consent');

    expect(res.body.view).toBe('companionConsent');
    expect(res.body.locals).toMatchObject({
      csrfToken: 'csrf', atKeyLimit: false, signedInHere: false, error: null,
      guilds: [{ guildId: '1', name: 'One', status: 'none' }, { guildId: '2', name: 'Two', status: 'pending' }],
    });
    expect(res.headers['content-security-policy']).toContain("form-action 'self' http://127.0.0.1:9999;");
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('asks about no server for companion events alone, and says when the key limit is reached', async () => {
    vi.mocked(countActiveApiKeys).mockResolvedValue(25);
    const session = { companionConsent: consent({ permissions: ['companion.events'] }), user: { discordId: '42' } };

    const res = await build(session).get('/companion/consent?error=nonsense');

    expect(res.body.locals).toMatchObject({ guilds: [], atKeyLimit: true, signedInHere: true, error: null });
    expect(getGuildStatusForKey).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing is pending', {}],
    ['the login has expired', { companionConsent: consent({ expiresAt: Date.now() - 1 }) }],
    ['the redirect is not loopback', { companionConsent: consent({ redirectUri: 'https://evil.example/' }) }],
  ])('refuses when %s', async (_case, session) => {
    const res = await build(session).get('/companion/consent');
    expect(res.status).toBe(400);
  });

  it('refuses a user who can no longer use the panel', async () => {
    vi.mocked(findUser).mockResolvedValue(null as never);
    expect((await build({ companionConsent: consent() }).get('/companion/consent')).status).toBe(403);
    vi.mocked(findUser).mockResolvedValue({ discord_id: '42', session_generation: 3 } as never);
    vi.mocked(resolveAccessibleGuilds).mockResolvedValue([]);
    expect((await build({ companionConsent: consent() }).get('/companion/consent')).status).toBe(403);
  });

  it('fails rather than serve a form the policy would block', async () => {
    const res = await build({ companionConsent: consent() }, "default-src 'self'").get('/companion/consent');
    expect(res.status).toBe(500);
  });
});

describe('POST /companion/consent', () => {
  it('is behind the CSRF check', async () => {
    csrfSeen.length = 0;
    await answer({ companionConsent: consent() }, { action: 'cancel' });
    expect(csrfSeen).toEqual(['POST']);
  });

  it('gives the key only what was asked for and left ticked, whatever is posted', async () => {
    const session = { companionConsent: consent() };

    const res = await answer(session, { action: 'allow', permissions: ['sfx.play', 'raffle.start', 'companion.events'] });

    expect(res.status).toBe(303);
    expect(res.headers.location).toBe('http://127.0.0.1:9999/callback?code=the-code&state=st');
    expect(createCode).toHaveBeenCalledWith({
      discordId: '42', codeChallenge: 'ch', keyName: 'Deck (Desk)', permissions: ['sfx.play', 'companion.events'],
      sessionGeneration: 3,
    });
    expect(session.companionConsent).toBeUndefined();
  });

  it('cancels with a clear result and creates nothing', async () => {
    const session = { companionConsent: consent() };

    const res = await answer(session, { action: 'cancel', permissions: 'sfx.play' });

    expect(res.headers.location).toBe('http://127.0.0.1:9999/callback?error=access_denied&error_description=Login+cancelled&state=st');
    expect(createCode).not.toHaveBeenCalled();
    expect(session.companionConsent).toBeUndefined();
  });

  it('requests access only in ticked servers the user belongs to, and carries on if one fails', async () => {
    vi.mocked(applyAccessRequest).mockRejectedValueOnce(new Error('denied'));

    const res = await answer({ companionConsent: consent() }, { action: 'allow', permissions: 'sfx.play', guild_ids: ['1', '2', '999'] });

    expect(vi.mocked(applyAccessRequest).mock.calls.map((c) => c[1])).toEqual(['1', '2']);
    expect(res.headers.location).toContain('code=the-code');
  });

  it('asks no server when only companion events are allowed', async () => {
    await answer({ companionConsent: consent() }, { action: 'allow', permissions: 'companion.events', guild_ids: '1' });
    expect(applyAccessRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing is ticked', { action: 'allow' }, 0, 'no_permissions'],
    ['the key limit is reached', { action: 'allow', permissions: 'sfx.play' }, 25, 'key_limit'],
    ['the form is from an earlier login', { action: 'allow', permissions: 'sfx.play', request_id: 'old' }, 0, 'stale'],
  ])('goes back to the page when %s, keeping the login', async (_case, form, keys, error) => {
    vi.mocked(countActiveApiKeys).mockResolvedValue(keys);
    const session = { companionConsent: consent() };

    const res = await answer(session, form);

    expect(res.headers.location).toBe(`/companion/consent?error=${error}`);
    expect(createCode).not.toHaveBeenCalled();
    expect(session.companionConsent).toBeDefined();
  });

  it('keeps the login when the code cannot be stored', async () => {
    vi.mocked(createCode).mockRejectedValue(new Error('DB down'));
    const session = { companionConsent: consent() };

    const res = await answer(session, { action: 'allow', permissions: 'sfx.play' });

    expect(res.headers.location).toBe('/companion/consent?error=failed');
    expect(session.companionConsent).toBeDefined();
  });

  it('sends a user who has lost access, or with nothing pending, to the page that says so', async () => {
    vi.mocked(findUser).mockResolvedValue(null as never);
    const lost = await answer({ companionConsent: consent() }, { action: 'allow', permissions: 'sfx.play' });
    const nothing = await answer({}, { action: 'allow' });

    for (const res of [lost, nothing]) {
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('/companion/consent');
    }
    expect(createCode).not.toHaveBeenCalled();
  });

  it('refuses a login started before the user signed out other sessions', async () => {
    const stale = { companionConsent: consent({ sessionGeneration: 2 }) };

    expect((await build(stale).get('/companion/consent')).status).toBe(403);
    const res = await answer(stale, { action: 'allow', permissions: 'sfx.play' });

    expect(res.headers.location).toBe('/companion/consent');
    expect(createCode).not.toHaveBeenCalled();
  });

  it.each(['allow', 'cancel'])('answers once: %s sent while an Allow is running gets the Allow outcome', async (second) => {
    let store!: (code: string) => void;
    vi.mocked(createCode).mockReturnValue(new Promise((resolve) => { store = resolve; }));
    const pending = consent();
    const first = answer({ companionConsent: { ...pending } }, { action: 'allow', permissions: 'sfx.play' }).then((r) => r);
    await waitFor(() => expect(createCode).toHaveBeenCalled());
    const other = answer({ companionConsent: { ...pending } }, { action: second, permissions: 'sfx.play' }).then((r) => r);
    store('the-code');

    const results = await Promise.all([first, other]);

    for (const res of results) expect(res.headers.location).toBe('http://127.0.0.1:9999/callback?code=the-code&state=st');
    expect(createCode).toHaveBeenCalledTimes(1);
  });

  it('can be tried again after an answer that sent the user back', async () => {
    vi.mocked(createCode).mockRejectedValueOnce(new Error('DB down'));
    const session = { companionConsent: consent() };
    await answer(session, { action: 'allow', permissions: 'sfx.play' });

    const res = await answer(session, { action: 'allow', permissions: 'sfx.play' });

    expect(res.headers.location).toContain('code=the-code');
  });

  it('reads how often each ticked server has revoked before doing anything slow', async () => {
    const before = streamdeckKeyRevokeCount('42', '2');
    vi.mocked(findUser).mockImplementation(async () => {
      await runStreamdeckKeyRevoke('42', '2', async () => {});
      return { discord_id: '42', session_generation: 3 } as never;
    });

    await answer({ companionConsent: consent() }, { action: 'allow', permissions: 'sfx.play', guild_ids: '2' });

    expect(applyAccessRequest).toHaveBeenCalledWith('42', '2', before);
  });
});
