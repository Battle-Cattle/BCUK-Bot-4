// Reads every enabled campaign from Tiltify once a minute and stores what is new. It is a complete
// intake path on its own: nothing is announced from here.
import {
  listEnabledCharityCampaigns, storeCharityPollResult, recordCharityPollError, type CharityCampaign,
} from '../db';
import { TILTIFY_ENABLED } from '../shared/config';
import { recordSchedulerRun, normalizeError } from '../shared/healthStore';
import { createLogger } from '../shared/logger';
import { getTiltifyCampaign, listTiltifyDonations } from './tiltifyClient';

const log = createLogger('DonationPoll');

const POLL_INTERVAL_MS = 60_000;
/** How far back each poll re-reads, for a donation that appears late. The unique id drops repeats. */
const OVERLAP_MS = 15 * 60_000;
/** Failed ticks in a row before health reports the poll down: one bad request shouldn't alert the owner. */
const FAILURES_BEFORE_UNHEALTHY = 2;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let currentPoll: Promise<void> | null = null;
let abort = new AbortController();
let failedInARow = 0;

/**
 * Polls one campaign and stores the result.
 * @param campaign - The enabled campaign.
 * @param signal - Aborts the requests.
 * @throws If Tiltify can't be read, no longer has the campaign, or the result can't be stored.
 */
async function pollCampaign(campaign: CharityCampaign, signal: AbortSignal): Promise<void> {
  const startedAtMs = Date.now();
  const since = (campaign.polledThroughMs ?? campaign.baselineAtMs ?? startedAtMs) - OVERLAP_MS;
  const donations = await listTiltifyDonations(campaign.kind, campaign.tiltifyId, since, signal);
  // Read after the donations, so the total is less likely to lag the donation being announced.
  const details = await getTiltifyCampaign(campaign.kind, campaign.tiltifyId, signal);
  if (!details) throw new Error('Tiltify no longer has this campaign');
  await storeCharityPollResult(campaign, { campaign: details, donations, polledThroughMs: startedAtMs });
}

/**
 * Polls one campaign, recording a failure against it instead of throwing.
 * @param campaign - The enabled campaign.
 * @param signal - Aborts the requests.
 * @returns The error message, or null on success or when the poll was aborted.
 */
async function tryPollCampaign(campaign: CharityCampaign, signal: AbortSignal): Promise<string | null> {
  try {
    await pollCampaign(campaign, signal);
    return null;
  } catch (err) {
    if (signal.aborted) return null;
    log.error(`Failed to poll charity campaign ${campaign.id}:`, err);
    const message = normalizeError(err) ?? 'Unknown error';
    await recordCharityPollError(campaign, message);
    return message;
  }
}

/**
 * Polls every enabled campaign and records the tick in health.
 * @param signal - Aborts the requests.
 */
async function tick(signal: AbortSignal): Promise<void> {
  let failure: string | null = null;
  try {
    for (const campaign of await listEnabledCharityCampaigns()) {
      if (signal.aborted) return;
      failure = await tryPollCampaign(campaign, signal) ?? failure;
    }
  } catch (err) {
    log.error('Donation poll failed:', err);
    failure = normalizeError(err) ?? 'Unknown error';
  }
  if (signal.aborted) return;
  failedInARow = failure === null ? 0 : failedInARow + 1;
  recordSchedulerRun('charity', failedInARow < FAILURES_BEFORE_UNHEALTHY, failure ?? undefined);
}

/**
 * Runs one poll tick, or returns the one already running.
 * @returns A promise that settles when the tick finishes.
 */
export function runDonationPoll(): Promise<void> {
  currentPoll ??= tick(abort.signal).finally(() => { currentPoll = null; });
  return currentPoll;
}

/**
 * Starts the once-a-minute poll, with a first tick straight away. Does nothing without Tiltify
 * credentials, or if already started.
 */
export function startDonationPoll(): void {
  if (!TILTIFY_ENABLED || pollTimer) return;
  abort = new AbortController();
  const run = (): void => {
    runDonationPoll().catch((err: unknown) => log.error('Donation poll tick error:', err));
  };
  pollTimer = setInterval(run, POLL_INTERVAL_MS);
  run();
  log.info(`Started — Tiltify donation poll every ${POLL_INTERVAL_MS / 1000}s`);
}

/** Stops the poll, cutting off any request in flight, and waits for the tick to finish. */
export async function stopDonationPoll(): Promise<void> {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  abort.abort();
  await currentPoll;
  abort = new AbortController();
}
