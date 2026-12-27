// The acknowledgement route with the real ledgers behind it: an event id sent in another case must
// still be seen as the tracked event, or one companion's failure refunds while another can succeed.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import { mockLogger } from '../../test-utils/loggerMock';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({
  getStreamerByDiscordId: vi.fn(async () => ({ id: 3 })),
  resolveAdvancedCommandUsage: vi.fn(),
  claimRedemptionAck: vi.fn(),
}));
vi.mock('../../twitch/twitchUserTokens', () => ({ getValidToken: vi.fn() }));
vi.mock('../../twitch/twitchRewardsApi', () => ({ updateRedemptionStatus: vi.fn() }));
vi.mock('../../twitch/pricing/rewardPricingService', () => ({ revertRedemptionPricing: vi.fn() }));

import { claimRedemptionAck, resolveAdvancedCommandUsage } from '../../db';
import {
  acknowledgeAdvancedCommandUse, clearAdvancedCommandAcks, trackAdvancedCommandAck,
} from '../../commands/advancedCommands/advancedCommandRefunds';
import {
  acknowledgeRedemption, clearRedemptionAcks, pushRedemptionForConfirmation, trackRedemptionAck,
} from '../../twitch/eventsub/twitchEventSubRedemptionAcks';
import { registerEventSubCompanionRuntime } from '../../twitch/eventsub/twitchEventSubRuntime';
import { handleCompanionAck, type CompanionAckHandler } from './companionAck';

const EVENT_ID = '17fa2df1-ad76-4804-bfa5-a40ef63efe63';
const log = mockLogger() as unknown as CompanionAckHandler['log'];

/** Sends a failure for `EVENT_ID`, upper-cased, from key 1. */
function failInUpperCase(acknowledge: CompanionAckHandler['acknowledge']) {
  const app = express();
  app.use(express.json());
  app.post('/ack', (req, res) => {
    req.apiKey = { id: 1, discordId: '99', permissions: [], hash: 'key-hash' };
    return handleCompanionAck(req, res, { getOwnerStreamerId: async () => 3, acknowledge, log, failureLabel: 'ack' });
  });
  return supertest(app).post('/ack').send({ eventId: EVENT_ID.toUpperCase(), ok: false }).expect(200);
}

beforeEach(() => vi.clearAllMocks());

afterEach(() => {
  clearAdvancedCommandAcks();
  clearRedemptionAcks();
});

describe('a case-variant failure with two companions', () => {
  it('does not refund an advanced command the other companion can still run', async () => {
    trackAdvancedCommandAck(EVENT_ID, 'streamer', { discordId: '99', keyIds: [1, 2] });

    const res = await failInUpperCase(acknowledgeAdvancedCommandUse);

    expect(res.body).toEqual({ ok: true, resolved: false });
    expect(resolveAdvancedCommandUsage).not.toHaveBeenCalled();
  });

  it('does not refund a redemption the other companion can still run', async () => {
    registerEventSubCompanionRuntime({ pushCompanionEvent: () => [1, 2] });
    trackRedemptionAck(EVENT_ID, 'streamer');
    await pushRedemptionForConfirmation('99', {
      type: 'channel_points_redemption', id: EVENT_ID, rewardId: 'rwd1', rewardTitle: 'Lights',
      userLogin: 'alice', userName: 'Alice', userInput: '', ackRequired: true, redeemedAt: '2026-01-01T00:00:00.000Z',
    });

    const res = await failInUpperCase(acknowledgeRedemption);

    expect(res.body).toEqual({ ok: true, resolved: false });
    expect(claimRedemptionAck).not.toHaveBeenCalled();
  });
});
