import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pool', () => ({ getPool: vi.fn(), withTransaction: vi.fn(), withTransactionOrNotFound: vi.fn() }));

import { getPool, withTransaction, withTransactionOrNotFound } from './pool';
import {
  getCharityCampaignForGuild, listEnabledCharityCampaigns, connectCharityCampaign, setCharityCampaignEnabled,
  storeCharityPollResult, recordCharityPollError,
  type CharityCampaignDetails, type CharityDonationDetails,
} from './charity';
import { makeMockPool, type MockPool } from '../test-utils/mockMysqlPool';

let pool: MockPool;

beforeEach(() => {
  vi.clearAllMocks();
  pool = makeMockPool();
  vi.mocked(getPool).mockReturnValue(pool as never);
  vi.mocked(withTransaction).mockImplementation((work) => work(pool._conn as never));
  vi.mocked(withTransactionOrNotFound).mockImplementation(async (work) => {
    const signal = new Error('not found');
    try {
      return await work(pool._conn as never, () => { throw signal; });
    } catch (err) {
      if (err === signal) return null;
      throw err;
    }
  });
});

const CAMPAIGN: CharityCampaignDetails = {
  tiltifyId: 'abc', kind: 'team_campaign', name: 'GameBlast', url: null, currency: 'GBP', goalAmount: '500.00', amountRaised: '10.00',
};
const TARGET = { id: 4, kind: 'team_campaign', tiltifyId: 'abc' } as const;

/** A donation completed at `completedAtMs`. */
function donation(completedAtMs: number, id = 'd1'): CharityDonationDetails {
  return { tiltifyDonationId: id, amount: '5.00', currency: 'GBP', donorName: 'Ann', donorComment: null, completedAtMs };
}

const ROW = {
  id: 4, guild_id: '900000000000000001', tiltify_campaign_id: 'abc', tiltify_kind: 'campaign', name: 'N', url: null,
  currency: 'GBP', goal_amount: null, amount_raised: '1.00', enabled: 1, baseline_at_ms: '1000', polled_through_ms: null,
};

/** The SQL of every statement run on the transaction connection. */
const statements = (): string[] => pool._conn.execute.mock.calls.map((call) => String(call[0]));

describe('reading campaigns', () => {
  it('maps a row, keeping the guild id a string and parsing the epoch times', async () => {
    pool.execute.mockResolvedValueOnce([[ROW], []]);
    await expect(getCharityCampaignForGuild('900000000000000001')).resolves.toMatchObject({
      guildId: '900000000000000001', enabled: true, baselineAtMs: 1000, polledThroughMs: null, goalAmount: null,
    });
  });

  it('returns null for a guild with no campaign', async () => {
    await expect(getCharityCampaignForGuild('1')).resolves.toBeNull();
  });

  it('lists the enabled campaigns', async () => {
    pool.execute.mockResolvedValueOnce([[{ ...ROW, url: 'https://t', goal_amount: '2.00', baseline_at_ms: null, polled_through_ms: '9' }], []]);
    await expect(listEnabledCharityCampaigns()).resolves.toMatchObject([
      { url: 'https://t', goalAmount: '2.00', baselineAtMs: null, polledThroughMs: 9 },
    ]);
  });
});

describe('connectCharityCampaign', () => {
  it('inserts a first campaign', async () => {
    await connectCharityCampaign('1', CAMPAIGN);
    expect(statements()[1]).toContain('INSERT INTO charity_campaign');
  });

  it('only refreshes the details of the campaign already connected', async () => {
    pool._conn.execute.mockResolvedValueOnce([[{ id: 4, tiltify_campaign_id: 'abc', tiltify_kind: 'team_campaign' }], []]);
    await connectCharityCampaign('1', CAMPAIGN);
    expect(statements()).toHaveLength(2);
  });

  it('switches a swapped campaign off and deletes the old donations', async () => {
    pool._conn.execute.mockResolvedValueOnce([[{ id: 4, tiltify_campaign_id: 'old', tiltify_kind: 'campaign' }], []]);
    await connectCharityCampaign('1', CAMPAIGN);
    expect(statements()[2]).toContain('enabled = 0, baseline_at_ms = NULL');
    expect(statements()[3]).toContain('DELETE FROM charity_donation');
  });
});

describe('setCharityCampaignEnabled', () => {
  it('only switches off when disabling', async () => {
    await setCharityCampaignEnabled('1', false);
    expect(pool.execute.mock.calls[0]![0]).toContain('enabled = 0');
    expect(withTransaction).not.toHaveBeenCalled();
  });

  it('sets the baseline and clears the backlog on an off-to-on change', async () => {
    pool._conn.execute.mockResolvedValueOnce([{ affectedRows: 1 }, []]);
    await setCharityCampaignEnabled('1', true, 5000);
    expect(pool._conn.execute.mock.calls[0]![1]).toEqual([5000, '1']);
    expect(statements()[1]).toContain('SET d.announced_at = NOW()');
  });

  it('leaves an already enabled campaign alone', async () => {
    pool._conn.execute.mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    await setCharityCampaignEnabled('1', true);
    expect(statements()).toHaveLength(1);
  });
});

describe('storeCharityPollResult', () => {
  const result = (donations: CharityDonationDetails[]) => ({ campaign: CAMPAIGN, donations, polledThroughMs: 9000 });

  it('writes nothing when the campaign changed or was switched off', async () => {
    await expect(storeCharityPollResult(TARGET, result([donation(1)]))).resolves.toBeNull();
    expect(statements()).toHaveLength(1);
  });

  it('stores donations older than the baseline as history and newer ones to announce', async () => {
    pool._conn.execute.mockResolvedValueOnce([[{ baseline_at_ms: '1000' }], []]);
    await expect(storeCharityPollResult(TARGET, result([donation(999, 'old'), donation(1000, 'new')]))).resolves.toBe(2);
    const calls = pool._conn.execute.mock.calls;
    expect(calls[1]![1]).toContain('history');
    expect(calls[1]![0]).toContain('NOW()');
    expect(calls[2]![1]).toContain('poll');
    expect(calls[2]![0]).not.toContain('NOW()');
    expect(statements()[3]).toContain('polled_through_ms = ?');
  });

  it('counts only new donations, skipping a duplicate', async () => {
    pool._conn.execute
      .mockResolvedValueOnce([[{ baseline_at_ms: '0' }], []])
      .mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' }));
    await expect(storeCharityPollResult(TARGET, result([donation(1)]))).resolves.toBe(0);
  });

  it('fails on any other insert error', async () => {
    pool._conn.execute
      .mockResolvedValueOnce([[{ baseline_at_ms: '0' }], []])
      .mockRejectedValueOnce(new Error('boom'));
    await expect(storeCharityPollResult(TARGET, result([donation(1)]))).rejects.toThrow('boom');
  });
});

describe('recordCharityPollError', () => {
  it('stores the message, cut to the column size', async () => {
    await recordCharityPollError(TARGET, 'x'.repeat(600));
    expect((pool.execute.mock.calls[0]![1] as string[])[0]).toHaveLength(500);
  });
});
