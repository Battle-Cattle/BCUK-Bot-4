import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const config = vi.hoisted(() => ({ TILTIFY_ENABLED: true }));
vi.mock('../shared/config', () => config);
vi.mock('../db', () => ({
  listEnabledCharityCampaigns: vi.fn(), storeCharityPollResult: vi.fn(), recordCharityPollError: vi.fn(),
}));
vi.mock('./tiltifyClient', () => ({ getTiltifyCampaign: vi.fn(), listTiltifyDonations: vi.fn() }));
vi.mock('../shared/healthStore', () => ({ recordSchedulerRun: vi.fn(), normalizeError: (e: Error) => e.message }));
vi.mock('../shared/logger', async () => {
  const { mockLogger } = await import('../test-utils/loggerMock.js');
  return { createLogger: () => mockLogger() };
});

import { listEnabledCharityCampaigns, storeCharityPollResult, recordCharityPollError } from '../db';
import { recordSchedulerRun } from '../shared/healthStore';
import { waitFor } from '../test-utils/waitFor';
import { getTiltifyCampaign, listTiltifyDonations } from './tiltifyClient';
import { runDonationPoll, startDonationPoll, stopDonationPoll } from './donationPoll';

const CAMPAIGN = { id: 1, kind: 'campaign', tiltifyId: 'abc', baselineAtMs: 5_000_000, polledThroughMs: null } as never;
const DETAILS = { name: 'N' } as never;

beforeEach(() => {
  vi.clearAllMocks();
  config.TILTIFY_ENABLED = true;
  vi.mocked(listEnabledCharityCampaigns).mockResolvedValue([CAMPAIGN]);
  vi.mocked(listTiltifyDonations).mockResolvedValue([]);
  vi.mocked(getTiltifyCampaign).mockResolvedValue(DETAILS);
});

afterEach(async () => {
  await stopDonationPoll();
  vi.useRealTimers();
});

describe('runDonationPoll', () => {
  it('reads from before the baseline and stores the result with the time the poll started', async () => {
    vi.useFakeTimers({ now: 6_000_000 });
    await runDonationPoll();
    expect(listTiltifyDonations).toHaveBeenCalledWith('campaign', 'abc', 5_000_000 - 900_000, expect.any(AbortSignal));
    expect(storeCharityPollResult).toHaveBeenCalledWith(CAMPAIGN, { campaign: DETAILS, donations: [], polledThroughMs: 6_000_000 });
    expect(recordSchedulerRun).toHaveBeenCalledWith('charity', true, undefined);
  });

  it('reads from the last successful poll once there is one', async () => {
    vi.mocked(listEnabledCharityCampaigns).mockResolvedValue([{ ...CAMPAIGN as object, polledThroughMs: 8_000_000 } as never]);
    await runDonationPoll();
    expect(vi.mocked(listTiltifyDonations).mock.calls[0]![2]).toBe(8_000_000 - 900_000);
  });

  it('records a failure at once but reports health down only on the second in a row', async () => {
    vi.mocked(getTiltifyCampaign).mockResolvedValue(null);
    await runDonationPoll();
    expect(recordCharityPollError).toHaveBeenCalledWith(CAMPAIGN, 'Tiltify no longer has this campaign');
    expect(recordSchedulerRun).toHaveBeenLastCalledWith('charity', true, 'Tiltify no longer has this campaign');
    await runDonationPoll();
    expect(recordSchedulerRun).toHaveBeenLastCalledWith('charity', false, 'Tiltify no longer has this campaign');
    vi.mocked(getTiltifyCampaign).mockResolvedValue(DETAILS);
    await runDonationPoll();
    expect(recordSchedulerRun).toHaveBeenLastCalledWith('charity', true, undefined);
  });

  it('records a failure to load the campaigns', async () => {
    vi.mocked(listEnabledCharityCampaigns).mockRejectedValue(new Error('db down'));
    await runDonationPoll();
    await runDonationPoll();
    expect(recordSchedulerRun).toHaveBeenLastCalledWith('charity', false, 'db down');
    vi.mocked(listEnabledCharityCampaigns).mockResolvedValue([]);
    await runDonationPoll();
  });

  it('shares a tick that is already running', async () => {
    const first = runDonationPoll();
    expect(runDonationPoll()).toBe(first);
    await first;
    expect(listEnabledCharityCampaigns).toHaveBeenCalledOnce();
  });
});

describe('startDonationPoll and stopDonationPoll', () => {
  it('polls at once and every minute after', async () => {
    vi.useFakeTimers();
    startDonationPoll();
    startDonationPoll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listEnabledCharityCampaigns).toHaveBeenCalledTimes(2);
  });

  it('does nothing without Tiltify credentials', () => {
    config.TILTIFY_ENABLED = false;
    startDonationPoll();
    expect(listEnabledCharityCampaigns).not.toHaveBeenCalled();
  });

  it('waits for a store already under way before stopping', async () => {
    let finish!: () => void;
    vi.mocked(storeCharityPollResult).mockImplementation(() => new Promise((resolve) => { finish = () => resolve(0); }));
    startDonationPoll();
    await waitFor(() => expect(storeCharityPollResult).toHaveBeenCalled());
    let stopped = false;
    const stopping = stopDonationPoll().then(() => { stopped = true; });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
  });

  it('cuts off a request in flight without recording it as a failure', async () => {
    vi.mocked(listTiltifyDonations).mockImplementation((_kind, _id, _since, signal) =>
      new Promise((_resolve, reject) => { signal!.addEventListener('abort', () => reject(new Error('aborted'))); }));
    startDonationPoll();
    await Promise.resolve();
    await stopDonationPoll();
    expect(recordCharityPollError).not.toHaveBeenCalled();
    expect(recordSchedulerRun).not.toHaveBeenCalled();
  });
});
