import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));

const push = vi.hoisted(() => ({
  enabled: false,
  sendOwnerPush: vi.fn(),
  primeOwnerPushSender: vi.fn(),
}));
vi.mock('../push/ownerPushSender', () => ({
  ownerPushEnabled: () => push.enabled,
  sendOwnerPush: push.sendOwnerPush,
  primeOwnerPushSender: push.primeOwnerPushSender,
}));

vi.mock('../db', () => ({
  findOwnerUser: vi.fn(),
}));

import { findOwnerUser } from '../db';
import * as healthStore from '../shared/healthStore';
import { resolvingSend } from '../test-utils/ownerAlertRuntime';
import { registerOwnerAlertRuntime, __resetOwnerAlertsForTests } from './ownerAlerts';
import {
  primeOwnerAlertBaseline,
  startOwnerAlertWatcher,
  stopOwnerAlertWatcher,
  __resetOwnerAlertWatcherForTests,
  DOWN_ALERT_GRACE_MS,
} from './ownerAlertWatcher';

const OWNER_ROW = {
  discord_id: '111222333444555666',
  discord_name: 'Owner',
  is_twitch_bot_enabled: false,
  twitch_name: null,
  access_level: 3,
  is_owner: true,
};

/** Lets pending promise continuations run, so fire-and-forget alert chains settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Advances the fake clock by `ms` and lets the alert chains it triggers settle. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
}

describe('ownerAlertWatcher down-DM retry', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string) => Promise<void>>>;

  /** Texts of every message sent so far, in order. */
  const texts = (): string[] => send.mock.calls.map((c) => c[1]);
  /** How many "db is down" DMs (first attempts and retries) have been sent so far. */
  const downSends = (): number => texts().filter((t) => t.includes('db is down')).length;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    push.enabled = false;
    push.primeOwnerPushSender.mockResolvedValue(undefined);
    __resetOwnerAlertsForTests();
    __resetOwnerAlertWatcherForTests();
    send = vi.fn().mockResolvedValue(undefined);
    registerOwnerAlertRuntime({ send: resolvingSend(send) });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
    healthStore.recordDiscordConnected(true);
    healthStore.recordTwitchChatConnected(true);
    healthStore.recordDbPing(true);
    await flush();
    await primeOwnerAlertBaseline();
    startOwnerAlertWatcher();
    send.mockClear();
  });

  afterEach(() => {
    __resetOwnerAlertWatcherForTests();
    vi.useRealTimers();
  });

  /** Makes every "db is down" DM fail until `failing.value` is set false; other messages are delivered. */
  function failDownDms(): { value: boolean } {
    const failing = { value: true };
    send.mockImplementation((_id, message) => (failing.value && message.includes('db is down') ? Promise.reject(new Error('DMs closed')) : Promise.resolve()));
    return failing;
  }

  it('retries a failed down DM after 15s and delivers it, so the recovery gets its normal DM and no catch-up report', async () => {
    const failing = failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    expect(downSends()).toBe(1); // the grace-timer attempt, which failed

    failing.value = false;
    await advance(14_999);
    expect(downSends()).toBe(1);
    await advance(1);
    expect(downSends()).toBe(2); // the retry, delivered

    await advance(600_000);
    expect(downSends()).toBe(2); // nothing further once delivered

    send.mockClear();
    healthStore.recordDbPing(true);
    await flush();
    expect(texts()).toEqual(['✅ db recovered']);
  });

  it('retries on a 15s, 30s, 60s, 120s, 240s backoff and then stops', async () => {
    failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    expect(downSends()).toBe(1);
    for (const [i, delay] of [15_000, 30_000, 60_000, 120_000, 240_000].entries()) {
      await advance(delay - 1);
      expect(downSends()).toBe(i + 1);
      await advance(1);
      expect(downSends()).toBe(i + 2);
    }

    await advance(600_000);
    expect(downSends()).toBe(6); // five retries, then silence until the still-down re-alert
  });

  it('still falls back to the 30-minute still-down re-alert after the retries are used up', async () => {
    failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS + 600_000);
    expect(downSends()).toBe(6);

    await advance(25 * 60_000);
    healthStore.recordDbPing(false, 'still boom'); // a health change after the cooldown
    await flush();
    expect(texts().some((t) => t.includes('db is still down: still boom'))).toBe(true);
  });

  it('uses the error from a fresh health snapshot for a retry', async () => {
    const failing = failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    healthStore.recordDbPing(false, 'boom again');
    await flush();

    failing.value = false;
    await advance(15_000);
    expect(texts().at(-1)).toContain('boom again');
  });

  it('does not retry once the component has recovered, and reports the outage as missed', async () => {
    failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    await advance(5_000);
    healthStore.recordDbPing(true); // recovered while the retry is pending
    await flush();
    expect(vi.getTimerCount()).toBe(0); // the retry timer was cancelled, not just made a no-op
    await advance(600_000);

    expect(downSends()).toBe(1);
    expect(texts().some((t) => t.includes('db down from'))).toBe(true);
  });

  it('sends exactly one down DM for a new outage that begins while a retry for the old one is pending', async () => {
    const failing = failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    await advance(5_000);
    healthStore.recordDbPing(true);
    failing.value = false;
    healthStore.recordDbPing(false, 'second outage'); // a new episode, 5s into the old retry's delay
    await advance(10_000); // past the old retry's time: it must have been cancelled
    expect(downSends()).toBe(1);

    await advance(DOWN_ALERT_GRACE_MS); // the new episode's own grace period
    expect(downSends()).toBe(2);
    expect(texts().filter((t) => t.includes('db is down')).at(-1)).toContain('second outage');
  });

  it('settles a retry that is in flight when the component recovers: delivered gives the recovered DM once', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let dbDownCalls = 0;
    send.mockImplementation((_id, message) => {
      if (!message.includes('db is down')) return Promise.resolve();
      dbDownCalls += 1;
      return dbDownCalls === 1 ? Promise.reject(new Error('DMs closed')) : held;
    });
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS + 15_000); // the retry is now inside runtime.send
    expect(dbDownCalls).toBe(2);

    healthStore.recordDbPing(true); // recovered while the retry is in flight
    release();
    await advance(1_000);
    expect(texts().filter((t) => t === '✅ db recovered')).toHaveLength(1);

    // A later outage that recovers inside its grace period must not produce a second recovered DM.
    healthStore.recordDbPing(false, 'blip');
    await advance(5_000);
    healthStore.recordDbPing(true);
    await advance(DOWN_ALERT_GRACE_MS * 2);
    expect(texts().filter((t) => t === '✅ db recovered')).toHaveLength(1);
  });

  it('records the outage as missed, and retries no more, when a retry that was in flight at recovery fails', async () => {
    let fail!: () => void;
    const held = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('DMs closed')); });
    let dbDownCalls = 0;
    send.mockImplementation((_id, message) => {
      if (!message.includes('db is down')) return Promise.resolve();
      dbDownCalls += 1;
      return dbDownCalls === 1 ? Promise.reject(new Error('DMs closed')) : held;
    });
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS + 15_000);
    healthStore.recordDbPing(true);
    fail();
    await advance(600_000);

    expect(dbDownCalls).toBe(2);
    expect(texts().some((t) => t.includes('db down from'))).toBe(true);
  });

  it('makes a pending retry a no-op once a catch-up report has named the component, and still sends its recovered DM later', async () => {
    failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS); // db's first attempt fails; a retry is pending
    healthStore.recordDiscordConnected(false); // another component goes down; its DM is delivered
    await advance(DOWN_ALERT_GRACE_MS);
    expect(texts().some((t) => t.includes('db still down since'))).toBe(true);

    const attemptsAtReport = downSends();
    await advance(600_000);
    expect(downSends()).toBe(attemptsAtReport); // the report counts as notified: no more retries

    send.mockClear();
    healthStore.recordDbPing(true);
    await flush();
    expect(texts()).toContain('✅ db recovered');
  });

  it('sends nothing more when shutdown begins while a retry is pending', async () => {
    failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    stopOwnerAlertWatcher();
    expect(vi.getTimerCount()).toBe(0);
    send.mockClear();

    await advance(600_000);
    expect(send).not.toHaveBeenCalled();
  });

  it('schedules no retry when a down DM that was in flight at shutdown then fails', async () => {
    let fail!: () => void;
    const held = new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('DMs closed')); });
    send.mockImplementation((_id, message) => (message.includes('db is down') ? held : Promise.resolve()));
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS); // the down DM is inside runtime.send

    stopOwnerAlertWatcher();
    fail();
    await advance(600_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending retry when the component is removed from health', async () => {
    send.mockImplementation((_id, message) => (message.includes('eventsub:retrystreamer is down') ? Promise.reject(new Error('DMs closed')) : Promise.resolve()));
    healthStore.recordEventSubConnected('retrystreamer', false, 'socket closed');
    await advance(DOWN_ALERT_GRACE_MS);
    expect(send).toHaveBeenCalledOnce(); // the failed first attempt; a retry is now pending
    expect(vi.getTimerCount()).toBe(1);

    healthStore.removeEventSubHealth('retrystreamer');
    await flush();
    expect(vi.getTimerCount()).toBe(0); // the retry timer was cancelled, not just made a no-op

    await advance(600_000);
    expect(send).toHaveBeenCalledOnce();
  });

  it('cancels a pending retry when the watcher is reset', async () => {
    failDownDms();
    healthStore.recordDbPing(false, 'boom');
    await advance(DOWN_ALERT_GRACE_MS);
    __resetOwnerAlertWatcherForTests();
    expect(vi.getTimerCount()).toBe(0);
    send.mockClear();

    await advance(600_000);
    expect(send).not.toHaveBeenCalled();
  });
});
