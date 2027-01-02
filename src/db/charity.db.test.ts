import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import {
  connectCharityCampaign, getCharityCampaignForGuild, setCharityCampaignEnabled, storeCharityPollResult,
  type CharityCampaignDetails, type CharityDonationDetails,
} from './charity';
import { insertRow } from '../test-utils/realDbRows';

// The charity tables against a real MySQL (npm run test:db): the unique keys, the locking
// transactions and the cascades, which a mocked pool can't show.

const CAMPAIGN: CharityCampaignDetails = {
  tiltifyId: 'abc', kind: 'campaign', name: 'GameBlast', url: null, currency: 'GBP', goalAmount: '500.00', amountRaised: '10.00',
};

/** A donation completed at `completedAtMs`. */
function donation(id: string, completedAtMs: number): CharityDonationDetails {
  return { tiltifyDonationId: id, amount: '5.50', currency: 'GBP', donorName: 'Ann 🎮', donorComment: null, completedAtMs };
}

/** Connects and enables the test campaign for a new guild, returning the stored row. */
async function enabledCampaign(baselineMs: number) {
  const guildId = String((await insertRow('guild')).guild_id);
  await connectCharityCampaign(guildId, CAMPAIGN);
  await setCharityCampaignEnabled(guildId, true, baselineMs);
  return (await getCharityCampaignForGuild(guildId))!;
}

/** The donations of a campaign, oldest first. */
async function donations(campaignId: number): Promise<mysql.RowDataPacket[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT * FROM charity_donation WHERE campaign_id = ? ORDER BY completed_at_ms', [campaignId],
  );
  return rows;
}

describe('charity campaigns (real MySQL)', () => {
  it('stores each donation once per campaign, and history as already announced', async () => {
    const first = await enabledCampaign(1000);
    const second = await enabledCampaign(1000);
    const result = { campaign: CAMPAIGN, donations: [donation('old', 999), donation('new', 1000)], polledThroughMs: 2000 };

    await expect(storeCharityPollResult(first, result)).resolves.toBe(2);
    await expect(storeCharityPollResult(first, result)).resolves.toBe(0);
    await expect(storeCharityPollResult(second, result)).resolves.toBe(2);

    const rows = await donations(first.id);
    expect(rows.map((r) => [r.source, r.announced_at === null, r.amount])).toEqual([['history', false, '5.50'], ['poll', true, '5.50']]);
    await expect(getCharityCampaignForGuild(first.guildId)).resolves.toMatchObject({ polledThroughMs: 2000 });
  });

  it('stores nothing and keeps the poll position when one donation of a batch fails', async () => {
    const campaign = await enabledCampaign(0);
    const bad = { ...donation('b', 6), currency: 'TOO-LONG-CODE' };
    await expect(storeCharityPollResult(campaign, { campaign: CAMPAIGN, donations: [donation('a', 5), bad], polledThroughMs: 10 }))
      .rejects.toThrow();
    await expect(donations(campaign.id)).resolves.toEqual([]);
    await expect(getCharityCampaignForGuild(campaign.guildId)).resolves.toMatchObject({ polledThroughMs: null });
  });

  it('stores an older donation as history when re-enabled while a poll was in flight', async () => {
    const campaign = await enabledCampaign(0);
    await setCharityCampaignEnabled(campaign.guildId, false);
    await setCharityCampaignEnabled(campaign.guildId, true, 100);
    await storeCharityPollResult(campaign, { campaign: CAMPAIGN, donations: [donation('a', 50)], polledThroughMs: 60 });
    expect((await donations(campaign.id))[0]!.source).toBe('history');
  });

  it('keeps one campaign per guild, and deletes everything under a deleted campaign or guild', async () => {
    const campaign = await enabledCampaign(0);
    await expect(insertRow('charity_campaign', { guild_id: campaign.guildId })).rejects.toThrow();

    for (const table of ['guild', 'charity_campaign'] as const) {
      const target = table === 'guild' ? await enabledCampaign(0) : campaign;
      await insertRow('charity_campaign_streamer', { campaign_id: target.id });
      await insertRow('charity_campaign_channel', { campaign_id: target.id });
      await storeCharityPollResult(target, { campaign: CAMPAIGN, donations: [donation(table, 5)], polledThroughMs: 10 });
      await getPool().execute(
        table === 'guild' ? 'DELETE FROM guild WHERE guild_id = ?' : 'DELETE FROM charity_campaign WHERE guild_id = ?',
        [target.guildId],
      );
      for (const child of ['charity_campaign_streamer', 'charity_campaign_channel', 'charity_donation']) {
        const [rows] = await getPool().query<mysql.RowDataPacket[]>(`SELECT 1 FROM ${child} WHERE campaign_id = ?`, [target.id]);
        expect(rows, child).toEqual([]);
      }
    }
  });

  it('clears the sound when its SFX trigger is deleted', async () => {
    const campaign = await enabledCampaign(0);
    const sfxId = Number((await insertRow('sfxtrigger')).id); // a fresh test row: a small number
    await getPool().execute('UPDATE charity_campaign SET sfx_trigger_id = ? WHERE id = ?', [sfxId, campaign.id]);
    await getPool().execute('DELETE FROM sfxtrigger WHERE id = ?', [sfxId]);
    const [rows] = await getPool().query<mysql.RowDataPacket[]>('SELECT sfx_trigger_id FROM charity_campaign WHERE id = ?', [campaign.id]);
    expect(rows[0]!.sfx_trigger_id).toBeNull();
  });

  it('clears the backlog when switched back on, and drops donations when the campaign is swapped', async () => {
    const campaign = await enabledCampaign(0);
    await storeCharityPollResult(campaign, { campaign: CAMPAIGN, donations: [donation('a', 5)], polledThroughMs: 10 });
    await setCharityCampaignEnabled(campaign.guildId, false);
    await setCharityCampaignEnabled(campaign.guildId, true, 100);
    expect((await donations(campaign.id))[0]!.announced_at).not.toBeNull();

    await connectCharityCampaign(campaign.guildId, { ...CAMPAIGN, tiltifyId: 'other' });
    await expect(donations(campaign.id)).resolves.toEqual([]);
    await expect(getCharityCampaignForGuild(campaign.guildId)).resolves.toMatchObject({ enabled: false, baselineAtMs: null });
    await expect(storeCharityPollResult(campaign, { campaign: CAMPAIGN, donations: [], polledThroughMs: 11 })).resolves.toBeNull();
  });
});
