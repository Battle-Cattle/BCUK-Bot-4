// The parts of Tiltify's public API (v5) the bot reads, with an application token held in memory.
// Written from developers.tiltify.com; not yet checked against a live account (#1771).
import type { CharityCampaignDetails, CharityDonationDetails, TiltifyKind } from '../db';
import { TILTIFY_CLIENT_ID, TILTIFY_CLIENT_SECRET } from '../shared/config';
import { fetchWithRetry } from '../shared/fetchWithRetry';
import { createLogger } from '../shared/logger';

const log = createLogger('Tiltify');

const BASE_URL = 'https://v5api.tiltify.com';
const REQUEST_TIMEOUT_MS = 10_000;
/** Refresh this long before Tiltify says the token expires. */
const EXPIRY_MARGIN_MS = 60_000;
const PAGE_SIZE = 100;
/** More pages than this in one poll means the paging has gone wrong. */
const MAX_PAGES = 50;

const RESOURCES: Record<TiltifyKind, string> = { campaign: 'campaigns', team_campaign: 'team_campaigns' };

let token: { value: string; expiresAtMs: number } | null = null;
let tokenRequest: Promise<string> | null = null;

/**
 * Bounds one request by the timeout and by the caller's own abort signal.
 * @param signal - The caller's signal, if it has one.
 * @returns The signal to pass to `fetch`.
 */
function requestSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * Asks Tiltify for a new application token and caches it.
 * @param signal - Aborts the request.
 * @returns The access token.
 * @throws If Tiltify refuses or answers without a token.
 */
async function requestToken(signal: AbortSignal | undefined): Promise<string> {
  const res = await fetchWithRetry(`${BASE_URL}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'client_credentials', client_id: TILTIFY_CLIENT_ID, client_secret: TILTIFY_CLIENT_SECRET, scope: 'public',
    }),
    signal: requestSignal(signal),
  }, log);
  if (!res.ok) throw new Error(`Tiltify token request failed: ${res.status}`);
  const body = await res.json() as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || typeof body.expires_in !== 'number') {
    throw new Error('Tiltify token response had no token');
  }
  token = { value: body.access_token, expiresAtMs: Date.now() + body.expires_in * 1000 - EXPIRY_MARGIN_MS };
  return body.access_token;
}

/**
 * The cached token, or a new one once it has expired. Concurrent callers share one request.
 * @param signal - Aborts a new request.
 * @returns The access token.
 */
async function accessToken(signal: AbortSignal | undefined): Promise<string> {
  if (token && Date.now() < token.expiresAtMs) return token.value;
  tokenRequest ??= requestToken(signal).finally(() => { tokenRequest = null; });
  return tokenRequest;
}

/**
 * Makes an authorised GET, fetching a new token and trying once more if Tiltify rejects it.
 * @param path - Path under the API host, with its query string.
 * @param signal - Aborts the request.
 * @returns The response, which may not be ok.
 */
async function get(path: string, signal: AbortSignal | undefined): Promise<Response> {
  const send = async (bearer: string): Promise<Response> => fetchWithRetry(
    `${BASE_URL}${path}`,
    { headers: { Authorization: `Bearer ${bearer}` }, signal: requestSignal(signal) },
    log,
  );
  const first = await accessToken(signal);
  const res = await send(first);
  if (res.status !== 401) return res;
  await res.body?.cancel();
  if (token?.value === first) token = null;
  return send(await accessToken(signal));
}

/**
 * Narrows a value from a response to an object.
 * @param value - Anything parsed from JSON.
 * @returns The object, or an empty one.
 */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
}

/**
 * Reads a text field, cut by code point to what its column holds.
 * @param value - The field as received.
 * @param maxLength - Most characters to keep.
 * @returns The text, or null when missing or blank.
 */
function text(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  return Array.from(value).slice(0, maxLength).join('');
}

/**
 * Reads one of Tiltify's `{ currency, value }` amounts.
 * @param value - The field as received.
 * @returns The amount and currency, or null when either is missing or unusable.
 */
function money(value: unknown): { amount: string; currency: string } | null {
  const { value: amount, currency } = asRecord(value);
  if (typeof amount !== 'string' || !/^\d{1,10}(\.\d+)?$/.test(amount)) return null;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
  return { amount, currency };
}

/**
 * Reads one donation from an API response or a webhook.
 * @param raw - The donation object.
 * @returns The donation, or null when it lacks an id, a usable amount or a completion time.
 */
export function parseTiltifyDonation(raw: unknown): CharityDonationDetails | null {
  const donation = asRecord(raw);
  const amount = money(donation.amount);
  const completedAtMs = Date.parse(String(donation.completed_at));
  const id = donation.id;
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || !amount || Number.isNaN(completedAtMs)) return null;
  return {
    tiltifyDonationId: id,
    ...amount,
    donorName: text(donation.donor_name, 255),
    donorComment: text(donation.donor_comment, 1000),
    completedAtMs,
  };
}

/**
 * Fetches a campaign's current name, target and total.
 * @param kind - Whether the id is a campaign's or a team campaign's.
 * @param tiltifyId - Tiltify's id for it.
 * @param signal - Aborts the request.
 * @returns The campaign, or null when Tiltify has no campaign with that id.
 * @throws If the request fails or the answer has no usable total.
 */
export async function getTiltifyCampaign(
  kind: TiltifyKind,
  tiltifyId: string,
  signal?: AbortSignal,
): Promise<CharityCampaignDetails | null> {
  const res = await get(`/api/public/${RESOURCES[kind]}/${encodeURIComponent(tiltifyId)}`, signal);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Tiltify campaign request failed: ${res.status}`);
  const campaign = asRecord(asRecord(await res.json()).data);
  // The total includes supporting campaigns' donations, which is what the event has raised.
  const raised = money(campaign.total_amount_raised) ?? money(campaign.amount_raised);
  if (!raised) throw new Error('Tiltify campaign response had no total');
  return {
    tiltifyId,
    kind,
    name: text(campaign.name, 255) ?? tiltifyId,
    url: text(campaign.url, 500),
    currency: raised.currency,
    goalAmount: money(campaign.goal)?.amount ?? null,
    amountRaised: raised.amount,
  };
}

/**
 * Fails a poll whose donations could all not be read, which means Tiltify's format isn't what this
 * expects: succeeding would move the poll position past them for good. One bad donation among good
 * ones is only logged, so it can't block every later poll.
 * @param donations - The donations that were read.
 * @param unreadable - How many were not.
 * @param campaign - Kind and id of the campaign, for the log.
 * @returns The donations that were read.
 * @throws If there were donations and none could be read.
 */
function checkReadable(donations: CharityDonationDetails[], unreadable: number, campaign: string): CharityDonationDetails[] {
  if (unreadable === 0) return donations;
  if (donations.length === 0) throw new Error(`Tiltify sent ${unreadable} donation(s) and none could be read`);
  log.warn(`Skipping ${unreadable} unreadable donation(s) on ${campaign}`);
  return donations;
}

/**
 * Fetches one page of a donation list.
 * @param path - Path and query of the page.
 * @param signal - Aborts the request.
 * @returns The page's raw donations, and the cursor of the next page or null on the last one.
 * @throws If the request fails or the answer has no list.
 */
async function getDonationPage(path: string, signal: AbortSignal | undefined): Promise<{ items: unknown[]; after: string | null }> {
  const res = await get(path, signal);
  if (!res.ok) throw new Error(`Tiltify donations request failed: ${res.status}`);
  const body = asRecord(await res.json());
  if (!Array.isArray(body.data)) throw new Error('Tiltify donations response had no list');
  const { after } = asRecord(body.metadata);
  const more = typeof after === 'string' && after !== '' && body.data.length > 0;
  return { items: body.data, after: more ? after : null };
}

/**
 * Fetches every donation completed after a time, following all the pages. Their order is not
 * documented, so callers must not rely on it.
 * @param kind - Whether the id is a campaign's or a team campaign's.
 * @param tiltifyId - Tiltify's id for it.
 * @param completedAfterMs - Earliest completion time wanted.
 * @param signal - Aborts the requests.
 * @returns The usable donations; an unreadable one is logged and left out.
 * @throws If a request fails, the paging doesn't end, or there were donations and none could be read.
 */
export async function listTiltifyDonations(
  kind: TiltifyKind,
  tiltifyId: string,
  completedAfterMs: number,
  signal?: AbortSignal,
): Promise<CharityDonationDetails[]> {
  const path = `/api/public/${RESOURCES[kind]}/${encodeURIComponent(tiltifyId)}/donations`;
  const query = new URLSearchParams({ limit: String(PAGE_SIZE), completed_after: new Date(completedAfterMs).toISOString() });
  const donations: CharityDonationDetails[] = [];
  const seenCursors = new Set<string>();
  let unreadable = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { items, after } = await getDonationPage(`${path}?${query.toString()}`, signal);
    for (const raw of items) {
      const donation = parseTiltifyDonation(raw);
      if (donation) donations.push(donation);
      else unreadable += 1;
    }
    if (after === null) return checkReadable(donations, unreadable, `${kind} ${tiltifyId}`);
    if (seenCursors.has(after)) break;
    seenCursors.add(after);
    query.set('after', after);
  }
  throw new Error('Tiltify donations paging did not end');
}
