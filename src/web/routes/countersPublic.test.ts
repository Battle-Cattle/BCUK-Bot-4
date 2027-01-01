import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../db', () => ({ getPublicCounters: vi.fn() }));
vi.mock('../../discord/guildRegistry', () => ({ getRegisteredGuild: vi.fn() }));
vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));

import supertest from 'supertest';
import { getPublicCounters, type PublicCounter } from '../../db';
import { getRegisteredGuild } from '../../discord/guildRegistry';
import { buildTestApp } from '../../test-utils/expressTestApp';
import { waitFor } from '../../test-utils/waitFor';

const GUILD = '123456789012345678';
const OTHER = '223456789012345678';

let router: any;

/** A public counter of `guildId`, with the given archived years. */
function counter(guildId: string, name: string, years: number[] = []): PublicCounter {
  return { guildId, name, currentValue: 1, resetYearly: true, history: years.map((year) => ({ year, value: year })) };
}

/** Requests the page for `guildId` as an anonymous visitor, with `res.render` echoed as JSON. */
function get(guildId: string) {
  return supertest(buildTestApp({ router, sessionUser: undefined, mockRender: 'nested' })).get(`/counters-list/${guildId}`);
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.mocked(getRegisteredGuild).mockImplementation((id) =>
    id === GUILD || id === OTHER ? { guild_id: id, name: 'Herd', voice_channel_id: null } : undefined);
  vi.mocked(getPublicCounters).mockResolvedValue([]);
  router = (await import('./countersPublic.js')).default;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /counters-list/:guildId', () => {
  it('renders only this guild\'s counters, with the union of their years newest first', async () => {
    const mine = [counter(GUILD, '!a', [2024]), counter(GUILD, '!b', [2026, 2024])];
    vi.mocked(getPublicCounters).mockResolvedValue([...mine, counter(OTHER, '!c', [2020])]);

    const res = await get(GUILD);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ view: 'counters-public', locals: { guildName: 'Herd', counters: mine, years: [2026, 2024] } });
  });

  it.each([
    ['a malformed id', 'nope'],
    ['an unserved guild', '323456789012345678'],
    ['a guild with no public counters', GUILD],
  ])('answers the same 404 for %s', async (_case, guildId) => {
    vi.mocked(getPublicCounters).mockResolvedValue([counter(OTHER, '!c')]);

    const res = await get(guildId);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ view: 'error', locals: { message: 'Page not found.', user: null, csrfToken: '' } });
  });

  it('does not load counters for a guild it does not serve', async () => {
    await get('323456789012345678');

    expect(getPublicCounters).not.toHaveBeenCalled();
  });

  it('serves one load to every guild for 30 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(getPublicCounters).mockResolvedValue([counter(GUILD, '!a'), counter(OTHER, '!b')]);

    await get(GUILD);
    await get(OTHER);
    expect(getPublicCounters).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 30_000);
    await get(GUILD);
    expect(getPublicCounters).toHaveBeenCalledTimes(2);
  });

  it('stops serving counters that are gone from the database once the cache expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(getPublicCounters).mockResolvedValueOnce([counter(GUILD, '!a')]);
    expect((await get(GUILD)).status).toBe(200);

    vi.setSystemTime(Date.now() + 30_000);

    expect((await get(GUILD)).status).toBe(404); // the guild is still in the registry
  });

  it('counts the 30 seconds from the start of a slow load', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.mocked(getPublicCounters).mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 20_000);
      return [counter(GUILD, '!a')];
    });
    await get(GUILD);

    vi.setSystemTime(Date.now() + 10_000);
    await get(GUILD);

    expect(getPublicCounters).toHaveBeenCalledTimes(2);
  });

  it('shares one load between concurrent requests', async () => {
    let resolveLoad!: (counters: PublicCounter[]) => void;
    vi.mocked(getPublicCounters).mockReturnValue(new Promise((resolve) => { resolveLoad = resolve; }));
    const app = buildTestApp({ router, sessionUser: undefined, mockRender: 'nested' });
    const requests = Promise.all([GUILD, OTHER].map((id) => supertest(app).get(`/counters-list/${id}`).then((res) => res.status)));
    await waitFor(() => expect(getRegisteredGuild).toHaveBeenCalledTimes(2));

    resolveLoad([counter(GUILD, '!a'), counter(OTHER, '!b')]);

    await expect(requests).resolves.toEqual([200, 200]);
    expect(getPublicCounters).toHaveBeenCalledTimes(1);
  });

  it('answers 500 for a failed load and retries on the next request', async () => {
    vi.mocked(getPublicCounters)
      .mockRejectedValueOnce(new Error('DB down'))
      .mockResolvedValueOnce([counter(GUILD, '!a')]);

    expect((await get(GUILD)).status).toBe(500);
    expect((await get(GUILD)).status).toBe(200);
  });
});
