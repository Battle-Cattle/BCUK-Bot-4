import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../shared/config', () => ({ TILTIFY_CLIENT_ID: 'id', TILTIFY_CLIENT_SECRET: 'secret' }));
vi.mock('../shared/logger', async () => {
  const { mockLogger } = await import('../test-utils/loggerMock.js');
  return { createLogger: () => mockLogger() };
});

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

// Shapes copied from the response samples on developers.tiltify.com, not from a live account.
const GBP = (value: string) => ({ currency: 'GBP', value });
const DONATION = {
  id: '6a623879-5e8c-4eec-949c-6101c33e5a8d', amount: GBP('182.32'), completed_at: '2026-12-14T18:48:54.864244Z',
  donor_name: 'Test Name', donor_comment: 'Keep up the great work!',
};
const CAMPAIGN = { name: 'My Campaign', url: 'https://tiltify.com/x', goal: GBP('500.00'), amount_raised: GBP('10.00'), total_amount_raised: GBP('25.00') };

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const tokenResponse = (value = 't1') => json({ access_token: value, expires_in: 7200 });

/** A fresh copy of the client, so no test sees another's cached token. */
async function client() {
  vi.resetModules();
  return import('./tiltifyClient.js');
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the application token', () => {
  it('is requested with the client credentials, reused, and replaced once expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { getTiltifyCampaign } = await client();
    fetchMock.mockImplementation(async (url) => (url.endsWith('/oauth/token') ? tokenResponse() : json({ data: CAMPAIGN })));

    await getTiltifyCampaign('campaign', 'a');
    await getTiltifyCampaign('campaign', 'a');
    const tokenCalls = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/oauth/token'));
    expect(tokenCalls()).toHaveLength(1);
    expect(JSON.parse(tokenCalls()[0]![1].body as string)).toEqual({
      grant_type: 'client_credentials', client_id: 'id', client_secret: 'secret', scope: 'public',
    });

    vi.setSystemTime(Date.now() + 7200_000);
    await getTiltifyCampaign('campaign', 'a');
    expect(tokenCalls()).toHaveLength(2);
  });

  it('is shared between concurrent requests', async () => {
    const { getTiltifyCampaign } = await client();
    fetchMock.mockImplementation(async (url) => (url.endsWith('/oauth/token') ? tokenResponse() : json({ data: CAMPAIGN })));
    await Promise.all([getTiltifyCampaign('campaign', 'a'), getTiltifyCampaign('campaign', 'b')]);
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/oauth/token'))).toHaveLength(1);
  });

  it('is replaced and the request retried once on a 401', async () => {
    const { getTiltifyCampaign } = await client();
    fetchMock
      .mockResolvedValueOnce(tokenResponse('old'))
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(tokenResponse('new'))
      .mockResolvedValueOnce(json({ data: CAMPAIGN }));
    await expect(getTiltifyCampaign('campaign', 'a')).resolves.toMatchObject({ amountRaised: '25.00' });
    expect(fetchMock.mock.calls[3]![1].headers).toEqual({ Authorization: 'Bearer new' });
  });

  it.each([
    ['a refused request', json({}, 400), 'token request failed: 400'],
    ['an answer without a token', json({}), 'no token'],
  ])('fails on %s', async (_label, response, message) => {
    const { getTiltifyCampaign } = await client();
    fetchMock.mockResolvedValueOnce(response);
    await expect(getTiltifyCampaign('campaign', 'a')).rejects.toThrow(message);
  });
});

describe('getTiltifyCampaign', () => {
  it('reads a team campaign, taking the total including supporting campaigns', async () => {
    const { getTiltifyCampaign } = await client();
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(json({ data: CAMPAIGN }));
    await expect(getTiltifyCampaign('team_campaign', 'a', new AbortController().signal)).resolves.toEqual({
      tiltifyId: 'a', kind: 'team_campaign', name: 'My Campaign', url: 'https://tiltify.com/x', currency: 'GBP',
      goalAmount: '500.00', amountRaised: '25.00',
    });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://v5api.tiltify.com/api/public/team_campaigns/a');
  });

  it('copes with no goal, name or total_amount_raised', async () => {
    const { getTiltifyCampaign } = await client();
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(json({ data: { amount_raised: GBP('10') } }));
    await expect(getTiltifyCampaign('campaign', 'a')).resolves.toMatchObject({ name: 'a', url: null, goalAmount: null, amountRaised: '10' });
  });

  it('returns null for an unknown campaign and fails on other errors or a missing total', async () => {
    const { getTiltifyCampaign } = await client();
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(json({}, 404))
      .mockResolvedValueOnce(json({}, 500))
      .mockResolvedValueOnce(json({ data: {} }));
    await expect(getTiltifyCampaign('campaign', 'a')).resolves.toBeNull();
    await expect(getTiltifyCampaign('campaign', 'a')).rejects.toThrow('campaign request failed: 500');
    await expect(getTiltifyCampaign('campaign', 'a')).rejects.toThrow('no total');
  });
});

describe('parseTiltifyDonation', () => {
  it('reads a donation, cutting long text by code point', async () => {
    const { parseTiltifyDonation } = await client();
    expect(parseTiltifyDonation({ ...DONATION, donor_name: '😀'.repeat(300), donor_comment: ' ' })).toEqual({
      tiltifyDonationId: DONATION.id, amount: '182.32', currency: 'GBP', donorName: '😀'.repeat(255), donorComment: null,
      completedAtMs: Date.parse(DONATION.completed_at),
    });
  });

  it.each([
    ['no id', { id: undefined }],
    ['a bad amount', { amount: GBP('-1') }],
    ['a bad currency', { amount: { currency: 'pounds', value: '1' } }],
    ['no completion time', { completed_at: null }],
  ])('rejects %s', async (_label, change) => {
    const { parseTiltifyDonation } = await client();
    expect(parseTiltifyDonation({ ...DONATION, ...change })).toBeNull();
  });
});

describe('listTiltifyDonations', () => {
  const page = (ids: string[], after: string | null) =>
    json({ data: ids.map((id) => ({ ...DONATION, id })), metadata: { after, before: null, limit: 100 } });

  it('follows every page and leaves out an unreadable donation', async () => {
    const { listTiltifyDonations } = await client();
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(page(['a', 'not an id'], 'next'))
      .mockResolvedValueOnce(page(['b'], null));
    const donations = await listTiltifyDonations('campaign', 'c', 0);
    expect(donations.map((d) => d.tiltifyDonationId)).toEqual(['a', 'b']);
    const first = new URL(fetchMock.mock.calls[1]![0]);
    expect(first.searchParams.get('completed_after')).toBe('1970-01-01T00:00:00.000Z');
    expect(first.searchParams.get('limit')).toBe('100');
    expect(new URL(fetchMock.mock.calls[2]![0]).searchParams.get('after')).toBe('next');
  });

  it('fails when there were donations and none could be read', async () => {
    const { listTiltifyDonations } = await client();
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(page(['not an id'], null));
    await expect(listTiltifyDonations('campaign', 'c', 0)).rejects.toThrow('none could be read');
  });

  it('fails when a cursor repeats', async () => {
    const { listTiltifyDonations } = await client();
    fetchMock.mockImplementation(async (url) => (url.endsWith('/oauth/token') ? tokenResponse() : page(['a'], 'same')));
    await expect(listTiltifyDonations('campaign', 'c', 0)).rejects.toThrow('paging did not end');
  });

  it.each([
    ['a failed request', json({}, 422), 'donations request failed: 422'],
    ['an answer without a list', json({}), 'no list'],
  ])('fails on %s', async (_label, response, message) => {
    const { listTiltifyDonations } = await client();
    fetchMock.mockResolvedValueOnce(tokenResponse()).mockResolvedValueOnce(response);
    await expect(listTiltifyDonations('campaign', 'c', 0)).rejects.toThrow(message);
  });
});
