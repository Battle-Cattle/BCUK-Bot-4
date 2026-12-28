import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../../test-utils/loggerMock';
import { waitFor } from '../../test-utils/waitFor';

vi.mock('../../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../../db', () => ({
  countAdvancedCommandUses: vi.fn(),
  getAdvancedCommand: vi.fn(),
  getAdvancedCommandForTwitchChannel: vi.fn(),
  getLoyaltyPointsBalance: vi.fn(),
  getLoyaltyPointsConfig: vi.fn(),
  isExcludedFromLoyaltyPoints: vi.fn(),
  recordAdvancedCommandUsage: vi.fn(),
  spendAndRecordAdvancedCommandUsage: vi.fn(),
}));
vi.mock('../../twitch/monitor/twitchMonitor', () => ({ getChannelStreamStart: vi.fn(), isChannelLive: vi.fn() }));
vi.mock('./advancedCommandEffects', () => ({ runAdvancedCommandEffects: vi.fn() }));
vi.mock('./advancedCommandRefunds', () => ({ refundAdvancedCommandUse: vi.fn(), trackAdvancedCommandAck: vi.fn() }));

import * as db from '../../db';
import type { DbAdvancedCommand } from '../../db';
import { getChannelStreamStart, isChannelLive } from '../../twitch/monitor/twitchMonitor';
import { runAdvancedCommandEffects } from './advancedCommandEffects';
import { refundAdvancedCommandUse, trackAdvancedCommandAck } from './advancedCommandRefunds';
import { registerAdvancedCommandRuntime } from './advancedCommandRuntime';
import {
  executeAdvancedCommandForTwitch, triggerAdvancedCommandFromStreamDeck, clearAdvancedCommandState,
  OFFLINE_USAGE_WINDOW_MS, type AdvancedCommandChatMessage,
} from './advancedCommandHandler';

const send = vi.fn();
const ROUTE = { commandId: 7, streamerId: 3, triggerString: '!hydrate', twitchName: 'streamer', discordId: '99' };
const START = new Date('2026-10-15T18:00:00Z');

function command(overrides: Partial<DbAdvancedCommand> = {}): DbAdvancedCommand {
  return {
    id: 7, streamerId: 3, name: 'Hydrate', triggerString: '!hydrate', isEnabled: true, response: null,
    pointCost: 100, priceStep: 0, maxCost: null, globalCooldownSeconds: 0, userCooldownSeconds: 0,
    minRole: 'everyone', liveOnly: false, maxUsesPerStream: null, maxUsesPerUserPerStream: null,
    companionEnabled: true, params: [], videos: [], alert: null,
    ...overrides,
  };
}

function message(overrides: Partial<AdvancedCommandChatMessage> = {}): AdvancedCommandChatMessage {
  return {
    channel: 'streamer', userLogin: 'alice', userName: 'Alice', message: '!hydrate now', command: '!hydrate',
    roles: { isBroadcaster: false, isMod: false, isVip: false, isSubscriber: false },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearAdvancedCommandState();
  send.mockResolvedValue(undefined);
  registerAdvancedCommandRuntime({ send, hasCompanionConnection: vi.fn() });
  vi.mocked(db.getAdvancedCommandForTwitchChannel).mockResolvedValue(ROUTE);
  vi.mocked(db.getAdvancedCommand).mockResolvedValue(command());
  vi.mocked(db.getLoyaltyPointsConfig).mockResolvedValue({ enabled: true } as any);
  vi.mocked(db.isExcludedFromLoyaltyPoints).mockResolvedValue(false);
  vi.mocked(db.spendAndRecordAdvancedCommandUsage).mockResolvedValue(400);
  vi.mocked(db.countAdvancedCommandUses).mockResolvedValue(0);
  vi.mocked(getChannelStreamStart).mockReturnValue(START);
  vi.mocked(isChannelLive).mockReturnValue(true);
  vi.mocked(runAdvancedCommandEffects).mockImplementation(async (_use, hooks) => {
    hooks?.onPushed?.([5]);
    return 'pushed';
  });
});

describe('executeAdvancedCommandForTwitch', () => {
  it('charges, records, fires and waits for the companion acknowledgement', async () => {
    await executeAdvancedCommandForTwitch(message());

    expect(db.spendAndRecordAdvancedCommandUsage).toHaveBeenCalledWith(expect.objectContaining({
      commandId: 7, streamerId: 3, source: 'chat', twitchUsername: 'alice', pointsSpent: 100,
      streamStartedAt: START, status: 'pending',
    }));
    expect(db.recordAdvancedCommandUsage).not.toHaveBeenCalled();
    const use = vi.mocked(runAdvancedCommandEffects).mock.calls[0]![0];
    expect(use).toMatchObject({ channel: 'streamer', discordId: '99', userName: 'Alice', args: 'now', balance: 400 });
    expect(trackAdvancedCommandAck).toHaveBeenCalledWith(use.eventId, 'streamer', { discordId: '99', keyIds: [5] });
  });

  it('ignores messages with no command or no matching route', async () => {
    await executeAdvancedCommandForTwitch(message({ command: null }));
    vi.mocked(db.getAdvancedCommandForTwitchChannel).mockResolvedValueOnce(null);
    await executeAdvancedCommandForTwitch(message());
    expect(db.getAdvancedCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['disabled', () => vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ isEnabled: false }))],
    ['deleted', () => vi.mocked(db.getAdvancedCommand).mockResolvedValue(null)],
    ['below the role', () => vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ minRole: 'vip' }))],
  ])('silently ignores a %s command', async (_label, setup) => {
    setup();
    await executeAdvancedCommandForTwitch(message());
    expect(db.spendAndRecordAdvancedCommandUsage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('tells the viewer a live-only command needs the stream to be live, once per window', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ liveOnly: true }));
    vi.mocked(isChannelLive).mockReturnValue(false);
    await executeAdvancedCommandForTwitch(message());
    await executeAdvancedCommandForTwitch(message());
    expect(db.spendAndRecordAdvancedCommandUsage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith('streamer', '@alice Hydrate only works while the stream is live.');
  });

  it('enforces cooldowns with one notice, not charging again', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ userCooldownSeconds: 60 }));
    await executeAdvancedCommandForTwitch(message());
    await executeAdvancedCommandForTwitch(message());
    await executeAdvancedCommandForTwitch(message());
    expect(db.spendAndRecordAdvancedCommandUsage).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]![1]).toMatch(/^@alice Hydrate is on cooldown — your cooldown \d+s left\.$/);
  });

  it('lists both the global and the viewer\'s own cooldown when both are active', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ globalCooldownSeconds: 30, userCooldownSeconds: 120 }));
    await executeAdvancedCommandForTwitch(message());
    await executeAdvancedCommandForTwitch(message());
    expect(send.mock.calls[0]![1]).toMatch(/^@alice Hydrate is on cooldown — global cooldown \d+s, your cooldown \d+s left\.$/);
  });

  it('adds the points shortfall to the cooldown notice when the viewer couldn\'t afford it anyway', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ userCooldownSeconds: 60 }));
    vi.mocked(db.getLoyaltyPointsBalance).mockResolvedValue(30);
    await executeAdvancedCommandForTwitch(message());
    await executeAdvancedCommandForTwitch(message());
    expect(send.mock.calls[0]![1]).toMatch(
      /^@alice Hydrate is on cooldown — your cooldown \d+s left, and it costs 100 points — you have 30\.$/,
    );
  });

  it('leaves the shortfall out of the cooldown notice when the viewer can afford it or isn\'t charged', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ userCooldownSeconds: 60 }));
    vi.mocked(db.getLoyaltyPointsBalance).mockResolvedValue(500);
    await executeAdvancedCommandForTwitch(message());
    await executeAdvancedCommandForTwitch(message());
    expect(send.mock.calls[0]![1]).toMatch(/^@alice Hydrate is on cooldown — your cooldown \d+s left\.$/);

    clearAdvancedCommandState();
    send.mockClear();
    vi.mocked(db.getLoyaltyPointsBalance).mockResolvedValue(30);
    vi.mocked(db.isExcludedFromLoyaltyPoints).mockResolvedValue(true);
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ pointCost: 0, userCooldownSeconds: 60 }));
    await executeAdvancedCommandForTwitch(message());
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ userCooldownSeconds: 60 }));
    await executeAdvancedCommandForTwitch(message());
    expect(send.mock.calls[0]![1]).toMatch(/^@alice Hydrate is on cooldown — your cooldown \d+s left\.$/);
  });

  it('lets the broadcaster use a paid command for free', async () => {
    const roles = { isBroadcaster: true, isMod: false, isVip: false, isSubscriber: false };
    vi.mocked(db.getLoyaltyPointsBalance).mockResolvedValue(70);
    await executeAdvancedCommandForTwitch(message({ userLogin: 'streamer', userName: 'Streamer', roles }));
    expect(db.spendAndRecordAdvancedCommandUsage).not.toHaveBeenCalled();
    expect(db.getLoyaltyPointsConfig).not.toHaveBeenCalled();
    // `{balance}` still shows what they have, not a blank.
    expect(db.getLoyaltyPointsBalance).toHaveBeenCalledWith(3, 'streamer');
    expect(vi.mocked(runAdvancedCommandEffects).mock.calls[0]![0]).toMatchObject({ pointsSpent: 0, balance: 70 });
    expect(db.recordAdvancedCommandUsage).toHaveBeenCalledWith(expect.objectContaining({ twitchUsername: 'streamer', pointsSpent: 0 }));
  });

  it('logs and swallows a failed notice', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ userCooldownSeconds: 60 }));
    vi.mocked(db.getLoyaltyPointsBalance).mockRejectedValueOnce(new Error('DB down'));
    await executeAdvancedCommandForTwitch(message());
    await expect(executeAdvancedCommandForTwitch(message())).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses once the per-stream cap is reached', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ maxUsesPerStream: 3 }));
    vi.mocked(db.countAdvancedCommandUses).mockResolvedValue(3);
    await executeAdvancedCommandForTwitch(message());
    expect(db.countAdvancedCommandUses).toHaveBeenCalledWith(7, { streamStartedAt: START });
    expect(db.spendAndRecordAdvancedCommandUsage).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('streamer', 'Hydrate has been used the maximum 3 times this stream.');
  });

  it('refuses once the viewer has hit their own cap, counting offline uses over a rolling window', async () => {
    vi.mocked(getChannelStreamStart).mockReturnValue(null);
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ maxUsesPerUserPerStream: 1 }));
    vi.mocked(db.countAdvancedCommandUses).mockResolvedValue(1);
    const before = Date.now();
    await executeAdvancedCommandForTwitch(message());
    const [, window, login] = vi.mocked(db.countAdvancedCommandUses).mock.calls[0]!;
    expect(login).toBe('alice');
    const since = (window as { offlineSince: Date }).offlineSince.getTime();
    expect(since).toBeGreaterThanOrEqual(before - OFFLINE_USAGE_WINDOW_MS);
    expect(send.mock.calls[0]![1]).toContain("you've used Hydrate as many times as you can");
  });

  it('charges the escalated price', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ priceStep: 50, maxCost: 180 }));
    vi.mocked(db.countAdvancedCommandUses).mockResolvedValue(1);
    await executeAdvancedCommandForTwitch(message());
    expect(db.spendAndRecordAdvancedCommandUsage).toHaveBeenCalledWith(
      expect.objectContaining({ twitchUsername: 'alice', pointsSpent: 150 }),
    );
  });

  it('tells the viewer when they can\'t afford it', async () => {
    vi.mocked(db.spendAndRecordAdvancedCommandUsage).mockResolvedValue(null);
    vi.mocked(db.getLoyaltyPointsBalance).mockResolvedValue(30);
    await executeAdvancedCommandForTwitch(message());
    expect(send).toHaveBeenCalledWith('streamer', '@alice Hydrate costs 100 points — you have 30.');
    expect(runAdvancedCommandEffects).not.toHaveBeenCalled();
  });

  it('stays silent for a paid command when loyalty points are off or the viewer is excluded', async () => {
    vi.mocked(db.getLoyaltyPointsConfig).mockResolvedValueOnce(null);
    await executeAdvancedCommandForTwitch(message());
    vi.mocked(db.isExcludedFromLoyaltyPoints).mockResolvedValueOnce(true);
    await executeAdvancedCommandForTwitch(message());
    expect(db.spendAndRecordAdvancedCommandUsage).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('runs a free command without touching loyalty points, needing no acknowledgement', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ pointCost: 0, companionEnabled: false }));
    vi.mocked(runAdvancedCommandEffects).mockResolvedValue('disabled');
    await executeAdvancedCommandForTwitch(message());
    expect(db.getLoyaltyPointsConfig).not.toHaveBeenCalled();
    expect(db.recordAdvancedCommandUsage).toHaveBeenCalledWith(expect.objectContaining({ pointsSpent: 0, status: 'no_ack_needed' }));
    expect(trackAdvancedCommandAck).not.toHaveBeenCalled();
    expect(refundAdvancedCommandUse).not.toHaveBeenCalled();
  });

  it('refunds straight away when no companion app is connected', async () => {
    vi.mocked(runAdvancedCommandEffects).mockResolvedValue('no_companion');
    await executeAdvancedCommandForTwitch(message());
    const { eventId } = vi.mocked(runAdvancedCommandEffects).mock.calls[0]![0];
    expect(refundAdvancedCommandUse).toHaveBeenCalledWith(eventId, 'no_companion', { channel: 'streamer' });
  });

  it('arms the ack timeout to retry when the immediate no-companion refund fails', async () => {
    vi.mocked(runAdvancedCommandEffects).mockResolvedValue('no_companion');
    vi.mocked(refundAdvancedCommandUse).mockRejectedValueOnce(new Error('DB down'));
    await executeAdvancedCommandForTwitch(message());
    const { eventId } = vi.mocked(runAdvancedCommandEffects).mock.calls[0]![0];
    expect(trackAdvancedCommandAck).toHaveBeenCalledWith(eventId, 'streamer');
  });

  it('rethrows without firing when charging and recording the use fails, leaving no compensation to run', async () => {
    vi.mocked(db.spendAndRecordAdvancedCommandUsage).mockRejectedValueOnce(new Error('DB down'));
    await expect(executeAdvancedCommandForTwitch(message())).rejects.toThrow('DB down');
    expect(runAdvancedCommandEffects).not.toHaveBeenCalled();
  });

  it('does not start a cooldown for a use that failed to record, so the viewer can retry', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ userCooldownSeconds: 60 }));
    vi.mocked(db.spendAndRecordAdvancedCommandUsage).mockRejectedValueOnce(new Error('DB down'));
    await expect(executeAdvancedCommandForTwitch(message())).rejects.toThrow('DB down');
    await executeAdvancedCommandForTwitch(message());
    expect(runAdvancedCommandEffects).toHaveBeenCalledOnce();
  });
});

describe('triggerAdvancedCommandFromStreamDeck', () => {
  const streamer = { id: 3, discordId: '99', twitchName: 'Streamer' };

  it('fires free, skipping the gates', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ minRole: 'moderator', liveOnly: true, maxUsesPerStream: 1 }));
    vi.mocked(isChannelLive).mockReturnValue(false);
    expect(await triggerAdvancedCommandFromStreamDeck(streamer, 7)).toBe('ok');
    expect(db.getAdvancedCommand).toHaveBeenCalledWith(3, 7);
    expect(db.spendAndRecordAdvancedCommandUsage).not.toHaveBeenCalled();
    expect(db.countAdvancedCommandUses).not.toHaveBeenCalled();
    expect(db.recordAdvancedCommandUsage).toHaveBeenCalledWith(expect.objectContaining({
      source: 'streamdeck', twitchUsername: null, pointsSpent: 0,
    }));
    expect(vi.mocked(runAdvancedCommandEffects).mock.calls[0]![0]).toMatchObject({ channel: 'streamer', userName: 'Streamer' });
  });

  it('neither starts nor is blocked by a chat cooldown', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ globalCooldownSeconds: 60, userCooldownSeconds: 60 }));
    expect(await triggerAdvancedCommandFromStreamDeck(streamer, 7)).toBe('ok');
    await executeAdvancedCommandForTwitch(message());
    expect(db.spendAndRecordAdvancedCommandUsage).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(await triggerAdvancedCommandFromStreamDeck(streamer, 7)).toBe('ok');
    expect(runAdvancedCommandEffects).toHaveBeenCalledTimes(3);
  });

  it('reports a missing or disabled command', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValueOnce(null);
    expect(await triggerAdvancedCommandFromStreamDeck(streamer, 7)).toBe('command_not_found');
    vi.mocked(db.getAdvancedCommand).mockResolvedValueOnce(command({ isEnabled: false }));
    expect(await triggerAdvancedCommandFromStreamDeck(streamer, 7)).toBe('command_disabled');
    expect(runAdvancedCommandEffects).not.toHaveBeenCalled();
  });
});

describe('executeAdvancedCommandForTwitch — uses arriving together (#1003)', () => {
  /**
   * Backs the usage ledger with an in-memory list whose reads and writes each resolve on a later
   * tick, like a real DB, so two uses started together interleave unless something serialises them.
   */
  function slowLedger(): string[] {
    const recorded: string[] = [];
    const later = <T>(value: () => T): Promise<T> => new Promise((resolve) => { setTimeout(() => resolve(value()), 1); });
    vi.mocked(db.countAdvancedCommandUses).mockImplementation((_id, _window, login?: string) =>
      later(() => recorded.filter((l) => login === undefined || l === login).length));
    vi.mocked(db.spendAndRecordAdvancedCommandUsage).mockImplementation((usage) => later(() => {
      recorded.push(usage.twitchUsername!);
      return 400;
    }));
    return recorded;
  }

  it('lets only one of two simultaneous uses through a global cooldown; the other gets the cooldown notice, uncharged', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ globalCooldownSeconds: 60 }));
    vi.mocked(db.getLoyaltyPointsBalance).mockResolvedValue(400);
    slowLedger();

    await Promise.all([
      executeAdvancedCommandForTwitch(message({ userLogin: 'alice' })),
      executeAdvancedCommandForTwitch(message({ userLogin: 'bob', userName: 'Bob' })),
    ]);

    expect(runAdvancedCommandEffects).toHaveBeenCalledOnce();
    expect(db.spendAndRecordAdvancedCommandUsage).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('streamer', expect.stringContaining('@bob Hydrate is on cooldown'));
  });

  it('lets only one of two simultaneous uses through maxUsesPerStream: 1', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ maxUsesPerStream: 1 }));
    const recorded = slowLedger();

    await Promise.all([
      executeAdvancedCommandForTwitch(message({ userLogin: 'alice' })),
      executeAdvancedCommandForTwitch(message({ userLogin: 'bob', userName: 'Bob' })),
    ]);

    expect(recorded).toEqual(['alice']);
    expect(runAdvancedCommandEffects).toHaveBeenCalledOnce();
    expect(db.spendAndRecordAdvancedCommandUsage).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith('streamer', 'Hydrate has been used the maximum 1 times this stream.');
  });

  it('charges two simultaneous uses the first and second escalating price', async () => {
    vi.mocked(db.getAdvancedCommand).mockResolvedValue(command({ pointCost: 100, priceStep: 50 }));
    slowLedger();

    await Promise.all([
      executeAdvancedCommandForTwitch(message({ userLogin: 'alice' })),
      executeAdvancedCommandForTwitch(message({ userLogin: 'bob', userName: 'Bob' })),
    ]);

    expect(vi.mocked(db.spendAndRecordAdvancedCommandUsage).mock.calls.map((call) => call[0].pointsSpent).sort((a, b) => a - b)).toEqual([100, 150]);
    expect(runAdvancedCommandEffects).toHaveBeenCalledTimes(2);
  });

  it('does not hold one command\'s uses behind another\'s', async () => {
    let releaseFirst!: () => void;
    vi.mocked(db.countAdvancedCommandUses).mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve(0); }));
    vi.mocked(db.getAdvancedCommand).mockImplementation(async (_streamerId, commandId) =>
      command({ id: commandId, maxUsesPerStream: 5 }));
    vi.mocked(db.getAdvancedCommandForTwitchChannel).mockImplementation(async (_channel, trigger) =>
      ({ ...ROUTE, commandId: trigger === '!other' ? 8 : 7 }));

    const blocked = executeAdvancedCommandForTwitch(message());
    await waitFor(() => { expect(db.countAdvancedCommandUses).toHaveBeenCalledOnce(); });
    await executeAdvancedCommandForTwitch(message({ command: '!other', message: '!other' }));
    expect(runAdvancedCommandEffects).toHaveBeenCalledOnce();

    releaseFirst();
    await blocked;
    expect(runAdvancedCommandEffects).toHaveBeenCalledTimes(2);
  });
});
