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
import { sendCatchUpReport } from './ownerAlertReport';
import {
  primeOwnerAlertBaseline,
  startOwnerAlertWatcher,
  stopOwnerAlertWatcher,
  __resetOwnerAlertWatcherForTests,
  DOWN_ALERT_GRACE_MS,
} from './ownerAlertWatcher';

const OWNER_ID = '111222333444555666';
const OWNER_ROW = {
  discord_id: OWNER_ID,
  discord_name: 'Owner',
  is_twitch_bot_enabled: false,
  twitch_name: null,
  access_level: 3,
  is_owner: true,
};

/**
 * Returns the text of the nth message handed to the mocked `send`, failing with a clear assertion
 * (rather than a TypeError) if that many messages were not sent.
 */
function sentText(send: { mock: { calls: unknown[][] } }, n: number): string {
  const call = send.mock.calls[n];
  expect(call, `message ${n} was sent`).toBeDefined();
  return String(call?.[1]);
}

/**
 * Waits enough microtask ticks for the fire-and-forget `sendOwnerAlert` promise chain
 * (resolveOwnerDiscordId's own await chain, then `runtime.send`) to fully settle before
 * assertions run.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Advances the fake clock past the "down" DM's grace-period delay (see `DOWN_ALERT_GRACE_MS`
 *  in `ownerAlertWatcher.ts`) and flushes microtasks, so a pending down alert actually fires. */
async function advanceGrace(): Promise<void> {
  await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS);
  await flush();
}

describe('ownerAlertWatcher', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string) => Promise<void>>>;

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
    // Baseline every other tracked component healthy first, so each test below can isolate
    // a single component's ok→fail/fail→ok transition without discordConnected/
    // twitchChatConnected's own false-by-default starting state (or `db`'s state left over
    // from a previous test — healthStore itself is a real, un-reset module singleton here)
    // also counting as a (never-seen-before or edge-triggering) transition that sends its
    // own alert. `startOwnerAlertWatcher()`'s listener registration also persists across
    // tests (healthStore.onHealthChanged has no "off"), so these baseline calls are already
    // observed live once a prior test has started the watcher — `flush()` below drains any
    // alert they trigger before `send.mockClear()`, so a late-resolving baseline alert can't
    // land in the mock's call history after it's been cleared.
    healthStore.recordDiscordConnected(true);
    healthStore.recordTwitchChatConnected(true);
    healthStore.recordDbPing(true);
    await flush();
    send.mockClear();
    // Seed the baseline from that healthy state, as production does before starting the watcher,
    // so the tests below that fail 'db' etc. take the tracked-component path whatever order they
    // run in. (Without it, the first test to run in a fresh module would see 'db' as first-seen.)
    await primeOwnerAlertBaseline();
    startOwnerAlertWatcher();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends the down and recovered alerts to push under the component, as well as Discord', async () => {
    push.enabled = true;
    const pushed: Array<{ title: string; body: string; tag: string; component?: string }> = [];
    push.sendOwnerPush.mockImplementation(async (build: () => (typeof pushed)[number] | null) => {
      const alert = build();
      if (alert) pushed.push(alert);
      return alert !== null;
    });
    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();
    expect(pushed.map((p) => [p.component, p.tag, p.body])).toEqual([
      ['db', 'owner-alert:db', expect.stringContaining('db is down')],
      ['db', 'owner-alert:db', expect.stringContaining('db recovered')],
    ]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('drops the recovered push when the component fails again before the push is built', async () => {
    push.enabled = true;
    const builders: Array<() => { body: string } | null> = [];
    push.sendOwnerPush.mockImplementation(async (build: () => { body: string } | null) => {
      builders.push(build);
      return true;
    });
    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();
    healthStore.recordDbPing(false, 'connection refused again'); // a new outage starts before the recovery push is built
    await flush();
    const recovered = builders[1]!;
    expect(recovered()).toBeNull();
  });

  it('pushes the down alert at once while Discord is not ready, but only a delivered DM counts as the down alert', async () => {
    push.enabled = true;
    const pushed: string[] = [];
    push.sendOwnerPush.mockImplementation(async (build: () => { body: string } | null) => {
      const alert = build();
      if (alert) pushed.push(alert.body);
      return alert !== null;
    });
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    registerOwnerAlertRuntime({ send: resolvingSend(send), waitUntilReady: () => gate });
    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();
    expect(pushed).toEqual([expect.stringContaining('db is down')]); // the push did not wait for Discord
    expect(send).not.toHaveBeenCalled();
    openGate();
    await flush();
    expect(send).toHaveBeenCalledExactlyOnceWith(OWNER_ID, expect.stringContaining('db is down')); // the DM follows
    healthStore.recordDbPing(true);
    await flush();
    expect(pushed).toEqual([expect.stringContaining('db is down'), expect.stringContaining('db recovered')]);
    expect(send).toHaveBeenLastCalledWith(OWNER_ID, '✅ db recovered');
  });

  it('sends nothing on either channel for a recovery inside the grace period, with push on', async () => {
    push.enabled = true;
    push.sendOwnerPush.mockResolvedValue(true);
    healthStore.recordDbPing(false, 'connection refused');
    await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS / 2);
    healthStore.recordDbPing(true);
    await advanceGrace();
    expect(push.sendOwnerPush).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not alert at all on a quick reconnect that recovers within the grace period', async () => {
    healthStore.recordDbPing(false, 'connection refused');
    await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS / 2);
    healthStore.recordDbPing(true);
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();
  });

  // These two use an EventSub streamer no other test uses, so the component is genuinely first-seen
  // whatever order the tests run in. 'db' isn't: beforeEach primes it into the watcher's tracked state.
  it('applies the grace period to a component seen failing for the first time, not an immediate alert', async () => {
    try {
      healthStore.recordEventSubConnected('firstseenstreamer', false, 'socket closed');
      await flush();
      expect(send).not.toHaveBeenCalled();
      await advanceGrace();
      expect(send).toHaveBeenCalledExactlyOnceWith(OWNER_ID, expect.stringContaining('eventsub:firstseenstreamer'));
    } finally {
      healthStore.removeEventSubHealth('firstseenstreamer');
    }
  });

  it('sends no alert when a first-seen failing component recovers within the grace period', async () => {
    try {
      healthStore.recordEventSubConnected('quickstreamer', false, 'socket closed');
      await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS / 2);
      healthStore.recordEventSubConnected('quickstreamer', true);
      await advanceGrace();
      expect(send).not.toHaveBeenCalled();
    } finally {
      healthStore.removeEventSubHealth('quickstreamer');
    }
  });

  it('sends exactly one alert on an ok→fail transition that outlasts the grace period', async () => {
    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('🔴'));
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('connection refused'));
  });

  it('does not resend while still failing within the cooldown window', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1);

    healthStore.recordDbPing(false, 'boom again');
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends a recovery alert on a fail→ok transition', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1);

    healthStore.recordDbPing(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(OWNER_ID, expect.stringContaining('✅'));
  });

  it('falls back to the last cached owner ID when findOwnerUser rejects', async () => {
    // First alert resolves normally and populates the cache.
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(OWNER_ID, expect.any(String));

    // Recover, then fail again after findOwnerUser starts rejecting (e.g. DB is down).
    healthStore.recordDbPing(true);
    await flush();

    vi.mocked(findOwnerUser).mockRejectedValue(new Error('db down'));
    healthStore.recordDbPing(false, 'boom again');
    await advanceGrace();

    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith(OWNER_ID, expect.any(String));
  });

  it('skips the alert (does not throw) when findOwnerUser rejects with no cached ID yet', async () => {
    // A previous test's own db-recovery alert (during ITS baseline) can have already
    // populated ownerAlerts.ts's owner-ID cache — reset it again here so this test starts
    // from a genuinely never-resolved cache, matching its name.
    __resetOwnerAlertsForTests();
    vi.mocked(findOwnerUser).mockRejectedValue(new Error('db down'));
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();
  });

  it('treats a successful lookup that returns no owner as authoritative — does not fall back to a stale cached id', async () => {
    // First alert resolves normally and populates the cache.
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith(OWNER_ID, expect.any(String));

    // Recover, then fail again once findOwnerUser successfully resolves null (e.g. ownership
    // was just removed) — the cached id must not be used.
    healthStore.recordDbPing(true);
    await flush();

    vi.mocked(findOwnerUser).mockResolvedValue(null);
    send.mockClear();
    healthStore.recordDbPing(false, 'boom again');
    await advanceGrace();

    expect(send).not.toHaveBeenCalled();
  });

  it('never throws when the runtime send itself rejects', async () => {
    send.mockRejectedValue(new Error('DM failed — user has DMs disabled'));
    healthStore.recordDbPing(false, 'boom');
    await expect(advanceGrace()).resolves.toBeUndefined();
  });

  it('does not send a false recovery DM when the down DM itself failed to deliver', async () => {
    send.mockRejectedValue(new Error('DM failed — user has DMs disabled'));
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1); // the (failed) down DM attempt

    send.mockClear();
    send.mockResolvedValue(undefined);
    healthStore.recordDbPing(true);
    await flush();

    // No down DM was ever actually delivered, so no false "recovered" DM — but the owner does get
    // one catch-up report of the outage they were never told about.
    expect(send).toHaveBeenCalledTimes(1);
    const text = sentText(send, 0);
    expect(text).toContain("couldn't deliver");
    expect(text).not.toContain('recovered');
    expect(text).toContain('db down from');
    expect(text).toContain('boom');
  });

  it('does not send a false recovery DM when the down DM was skipped (no owner to notify)', async () => {
    // findOwnerUser resolves with no owner row, and no ID is cached yet — sendOwnerAlert must
    // skip the down DM for lack of a resolvable owner, which must not count as delivered.
    vi.mocked(findOwnerUser).mockResolvedValue(null);
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();

    healthStore.recordDbPing(true);
    await flush();

    // Nothing can be sent without an owner, so neither a recovery nor a catch-up report goes out.
    expect(send).not.toHaveBeenCalled();
  });

  it('alerts on an EventSub streamer disconnecting, naming the streamer', async () => {
    try {
      healthStore.recordEventSubConnected('streamerX', false, 'socket closed');
      await advanceGrace();

      expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('eventsub:streamerX'));
      expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('socket closed'));
    } finally {
      // healthStore is a real, un-reset module singleton across this file's tests (see the
      // beforeEach comment above) — remove this streamer's entry so it doesn't linger as a
      // permanently-failing component and pollute later tests' baselines/assertions.
      healthStore.removeEventSubHealth('streamerX');
      await flush();
    }
  });

  it('alerts on a scheduler run failing, naming the scheduler', async () => {
    try {
      healthStore.recordSchedulerRun('counter', false, 'archive failed');
      await advanceGrace();

      expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('scheduler:counter'));
      expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('archive failed'));
    } finally {
      // healthStore's scheduler map has no removal operation (schedulers are always one of a
      // fixed set of names, unlike EventSub streamers) — restore it to healthy so it doesn't
      // linger as a permanently-failing component and pollute later tests' baselines.
      healthStore.recordSchedulerRun('counter', true);
      await flush();
    }
  });

  describe('disk', () => {
    const MB = 1024 * 1024;

    afterEach(async () => {
      // healthStore's disk reading has no removal operation: leave it healthy for later tests.
      healthStore.recordDiskSpace('/overlay', 2048 * MB, 1024 * MB);
      await flush();
    });

    it('alerts once when free space drops below the threshold, not on every check, and once on recovery', async () => {
      healthStore.recordDiskSpace('/overlay', 2048 * MB, 1024 * MB);
      await advanceGrace();
      send.mockClear();

      healthStore.recordDiskSpace('/overlay', 500 * MB, 1024 * MB);
      await advanceGrace();
      healthStore.recordDiskSpace('/overlay', 400 * MB, 1024 * MB);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      healthStore.recordDiskSpace('/overlay', 300 * MB, 1024 * MB);
      await flush();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('disk is down: Low disk space: 500 MB free'));

      healthStore.recordDiskSpace('/overlay', 2048 * MB, 1024 * MB);
      await flush();
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith(OWNER_ID, '✅ disk recovered');
    });

    it('alerts once after the grace period when the first reading after startup is already low', async () => {
      // main() starts the disk monitor after the watcher, so its first reading arrives as a
      // component the watcher has never seen. Drop the tracked state to replay that.
      __resetOwnerAlertWatcherForTests();
      startOwnerAlertWatcher();

      healthStore.recordDiskSpace('/overlay', 100 * MB, 1024 * MB);
      await flush();
      expect(send).not.toHaveBeenCalled();
      await advanceGrace();

      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('disk is down: Low disk space: 100 MB free'));
    });

    it('keeps a low reading failing, with no "recovered" DM, while later health changes bring no new reading', async () => {
      healthStore.recordDiskSpace('/overlay', 500 * MB, 1024 * MB);
      await advanceGrace();
      send.mockClear();

      // A failed statfs records nothing, so the next health change (any component) still sees the
      // last real reading: no false "recovered" DM, and no new "down" DM either.
      healthStore.recordDbPing(true);
      await advanceGrace();
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('re-alerts "still down" once the cooldown window has elapsed for a component that never recovered', async () => {
    try {
      healthStore.recordDbPing(false, 'boom');
      await advanceGrace();
      expect(send).toHaveBeenCalledTimes(1);

      // Still failing, but re-notified with a distinct DB error — before the cooldown elapses
      // this must NOT resend (covered by the existing "does not resend..." test); here we
      // advance past the 30-minute cooldown so the "still down" branch fires instead.
      await vi.advanceTimersByTimeAsync(31 * 60_000);
      healthStore.recordDbPing(false, 'still boom');
      await flush();

      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith(OWNER_ID, expect.stringContaining('is still down'));
    } finally {
      healthStore.recordDbPing(true);
      await flush();
    }
  });

  it('ignores every disconnect once stopOwnerAlertWatcher() is called, even outlasting the grace period', async () => {
    try {
      stopOwnerAlertWatcher();
      healthStore.recordDbPing(false, 'shutting down');
      await advanceGrace();
      expect(send).not.toHaveBeenCalled();
    } finally {
      healthStore.recordDbPing(true);
      await flush();
    }
  });

  it('cancels a grace-period timer already pending when stopOwnerAlertWatcher() is called', async () => {
    try {
      healthStore.recordDbPing(false, 'boom');
      await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS / 2);
      stopOwnerAlertWatcher();
      await advanceGrace();
      expect(send).not.toHaveBeenCalled();
    } finally {
      healthStore.recordDbPing(true);
      await flush();
    }
  });

  it('cancels a pending "down" DM for a component removed from health before the grace period ends', async () => {
    healthStore.recordEventSubConnected('removedstreamer', true);
    await flush();
    healthStore.recordEventSubConnected('removedstreamer', false, 'socket closed');
    await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS / 2);

    healthStore.removeEventSubHealth('removedstreamer');
    await advanceGrace();

    expect(send).not.toHaveBeenCalled();
  });

  it('tracks a removed component afresh if it comes back, rather than from its old state', async () => {
    healthStore.recordEventSubConnected('returningstreamer', false, 'socket closed');
    healthStore.removeEventSubHealth('returningstreamer');
    // Seen again as healthy: a first-seen healthy component is stored without any alert.
    healthStore.recordEventSubConnected('returningstreamer', true);
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();

    healthStore.recordEventSubConnected('returningstreamer', false, 'dropped again');
    await advanceGrace();
    expect(send).toHaveBeenCalledExactlyOnceWith(OWNER_ID, expect.stringContaining('dropped again'));
    healthStore.removeEventSubHealth('returningstreamer');
  });

  it('registers its health listener only once, however many times it is started', async () => {
    // A fresh module pair, so the first start is observed (beforeEach already started the shared one)
    // and the listener it adds stays off the healthStore the other tests use.
    vi.resetModules();
    const freshHealthStore = await import('../shared/healthStore.js');
    const spy = vi.spyOn(freshHealthStore, 'onHealthChanged');
    const fresh = await import('./ownerAlertWatcher.js');

    fresh.startOwnerAlertWatcher();
    fresh.startOwnerAlertWatcher();

    expect(spy).toHaveBeenCalledOnce();
  });

  it('drops a "down" DM that was waiting on the runtime when the component recovered meanwhile', async () => {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    registerOwnerAlertRuntime({ send: resolvingSend(send), waitUntilReady: () => ready });

    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();
    // The down DM is now waiting for the runtime; the component recovers before it's ready.
    healthStore.recordDbPing(true);
    await flush();
    markReady();
    await flush();

    // Not the stale "down" DM, nor a "recovered" DM — just one catch-up report.
    expect(send).toHaveBeenCalledTimes(1);
    expect(sentText(send, 0)).toContain('db down from');
    expect(sentText(send, 0)).not.toContain('🔴');
  });

  it('drops a "down" DM when the component recovers while the owner lookup is still pending', async () => {
    healthStore.recordDbPing(false, 'connection refused');
    let resolveOwner!: (row: unknown) => void;
    vi.mocked(findOwnerUser).mockReturnValueOnce(new Promise((resolve) => { resolveOwner = resolve; }) as any);
    await advanceGrace();
    // The down DM is now waiting on findOwnerUser(); the component recovers before it resolves.
    healthStore.recordDbPing(true);
    await flush();
    resolveOwner(OWNER_ROW);
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    expect(sentText(send, 0)).toContain('db down from');
  });

  it('still delivers a waiting "down" DM once the runtime is ready if the component is still failing', async () => {
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    registerOwnerAlertRuntime({ send: resolvingSend(send), waitUntilReady: () => ready });

    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();
    markReady();
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('connection refused'));
  });
});

describe('ownerAlertWatcher catch-up report', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string) => Promise<void>>>;
  let markReady: () => void;
  let ready: Promise<void>;
  let neverReady: boolean;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    __resetOwnerAlertsForTests();
    __resetOwnerAlertWatcherForTests();
    send = vi.fn().mockResolvedValue(undefined);
    neverReady = false;
    ready = new Promise<void>((resolve) => { markReady = resolve; });
    // A runtime that rejects (as the real waitUntilReady does on timeout) until told otherwise.
    registerOwnerAlertRuntime({ send: resolvingSend(send), waitUntilReady: () => (neverReady ? Promise.reject(new Error('timeout')) : ready) });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
    markReady();
    healthStore.recordDiscordConnected(true);
    healthStore.recordTwitchChatConnected(true);
    healthStore.recordDbPing(true);
    await flush();
    send.mockClear();
    await primeOwnerAlertBaseline();
    startOwnerAlertWatcher();
    neverReady = true;
  });

  afterEach(() => {
    __resetOwnerAlertWatcherForTests();
    vi.useRealTimers();
  });

  it('reports an outage longer than the ready timeout, and a second component that failed during it', async () => {
    healthStore.recordDiscordConnected(false);
    healthStore.recordDbPing(false, 'db gone');
    await advanceGrace();
    expect(send).not.toHaveBeenCalled(); // both down DMs were dropped: the runtime never became ready

    healthStore.recordDbPing(true);
    await flush();
    neverReady = false;
    healthStore.recordDiscordConnected(true);
    await flush();

    expect(send).toHaveBeenCalledTimes(1);
    const text = sentText(send, 0);
    expect(text).toContain('discord down from');
    expect(text).toContain('db down from');
    expect(text).toContain('db gone');
  });

  it('sends nothing when the outage recovers inside the grace period', async () => {
    healthStore.recordDiscordConnected(false);
    await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS - 1);
    healthStore.recordDiscordConnected(true);
    neverReady = false;
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the report for the next trigger when it cannot be delivered, and sends it once only', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();
    expect(send).not.toHaveBeenCalled(); // still not ready

    neverReady = false;
    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);

    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1); // list was cleared by the delivered report
  });

  it('does not repeat a delivered outage in the report, and still sends its normal recovered DM', async () => {
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();
    expect(send.mock.calls.map((c) => c[1])).toEqual([expect.stringContaining('🔴 db is down'), '✅ db recovered']);
  });

  it('reports a component still down after its down DM kept failing, and gives it a recovered DM later', async () => {
    // db's down DM fails every time (including the retries); other alerts are delivered.
    send.mockImplementation((_id, message) => (message.includes('db is down') ? Promise.reject(new Error('DMs closed')) : Promise.resolve()));
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    // A later delivered alert triggers the report, which lists the still-failing db.
    healthStore.recordDiscordConnected(false);
    await advanceGrace();
    expect(send.mock.calls.some((c) => c[1].includes('db still down since'))).toBe(true);

    send.mockClear();
    healthStore.recordDbPing(true);
    await flush();
    expect(send).toHaveBeenCalledWith(OWNER_ID, '✅ db recovered');
  });

  it('caps the held episodes and drops the oldest', async () => {
    for (let i = 0; i < 22; i++) {
      healthStore.recordDbPing(false, `err${i}`);
      await advanceGrace();
      healthStore.recordDbPing(true);
      await flush();
    }
    neverReady = false;
    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    const text = sentText(send, 0);
    expect(text.match(/db down from/g)).toHaveLength(20);
    expect(text).not.toContain('err0)');
    expect(text).toContain('err21)');
  });

  it('reports a second component still failing when Discord recovers, then gives it a recovered DM', async () => {
    healthStore.recordDiscordConnected(false);
    healthStore.recordDbPing(false, 'db gone');
    await advanceGrace();
    expect(send).not.toHaveBeenCalled();

    neverReady = false;
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(sentText(send, 0)).toContain('discord down from');
    expect(sentText(send, 0)).toContain('db still down since');

    send.mockClear();
    healthStore.recordDbPing(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, '✅ db recovered');
  });

  it('keeps the episodes when the report send itself rejects, and re-sends them on the next trigger', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();

    neverReady = false;
    send.mockRejectedValueOnce(new Error('DMs closed'));
    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);

    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(sentText(send, 1)).toContain('db down from');

    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('forgets held episodes on reset', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();
    __resetOwnerAlertWatcherForTests();
    await primeOwnerAlertBaseline();
    startOwnerAlertWatcher();
    neverReady = false;
    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves a component whose own down DM is still being sent out of the catch-up report, but names it again if that send fails", async () => {
    // twitchChat's down DM stays in flight while db's is delivered; db's delivery triggers a report.
    let settle!: (outcome: 'resolve' | 'reject') => void;
    const twitchSend = new Promise<void>((resolve, reject) => { settle = (o) => (o === 'resolve' ? resolve() : reject(new Error('DMs closed'))); });
    send.mockImplementation((_id, message) => (message.includes('twitchChat') ? twitchSend : Promise.resolve()));
    neverReady = false;
    healthStore.recordTwitchChatConnected(false);
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();

    // db's DM went out; the report it triggered must not name twitchChat, whose own DM is pending.
    expect(send.mock.calls.map((_, i) => sentText(send, i)).filter((t) => t.includes("couldn't deliver"))).toHaveLength(0);

    // That send fails, so twitchChat becomes an undelivered outage again; the next delivered alert reports it.
    settle('reject');
    await flush();
    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true);
    await flush();
    expect(send.mock.calls.map((_, i) => sentText(send, i)).some((t) => t.includes('twitchChat still down'))).toBe(true);
  });

  /**
   * Fails db, lets its down DM reach `runtime.send`, recovers db while that send is in flight, then
   * settles the send.
   * @param outcome - Whether the held send is then delivered or rejected.
   * @returns The text of every message sent, in order.
   */
  async function recoverDuringSend(outcome: 'delivered' | 'failed'): Promise<string[]> {
    let settle!: () => void;
    const dbSend = new Promise<void>((resolve, reject) => { settle = outcome === 'delivered' ? resolve : () => reject(new Error('DMs closed')); });
    send.mockImplementation((_id, message) => (message.includes('db is down') ? dbSend : Promise.resolve()));
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace(); // the down DM is now inside runtime.send
    healthStore.recordDbPing(true); // recovery lands while that send is in flight
    await flush();
    expect(send).toHaveBeenCalledTimes(1);

    settle();
    await flush();
    await flush();
    return send.mock.calls.map((_, i) => sentText(send, i));
  }

  it('sends the normal recovered DM, and no catch-up report, when the component recovers while its down DM is being sent and the send is delivered', async () => {
    const texts = await recoverDuringSend('delivered');
    expect(texts).toEqual([expect.stringContaining('🔴 db is down'), '✅ db recovered']);
  });

  it('records the outage as missed and reports it when the component recovers while its down DM is being sent and the send fails', async () => {
    const texts = await recoverDuringSend('failed');
    expect(texts).toHaveLength(2);
    expect(texts[1]).toContain('db down from');
    expect(texts[1]).toContain('boom');
    expect(texts[1]).not.toContain('recovered');
  });

  it('does not start a second down DM for a component whose first is still in flight, and settles the first normally', async () => {
    let settle!: () => void;
    const dbSend = new Promise<void>((resolve) => { settle = resolve; });
    send.mockImplementation((_id, message) => (message.includes('db is') ? dbSend : Promise.resolve()));
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace(); // first down DM now inside runtime.send, held

    await vi.advanceTimersByTimeAsync(31 * 60_000); // past the re-alert cooldown, send still held
    healthStore.recordDbPing(false, 'still boom'); // health change that would normally start the "still down" DM
    await flush();
    expect(send).toHaveBeenCalledTimes(1);

    healthStore.recordDbPing(true); // recovery while the first send is still in flight
    await flush();
    settle();
    await flush();
    await flush();
    const texts = send.mock.calls.map((_, i) => sentText(send, i));
    expect(texts).toEqual([expect.stringContaining('🔴 db is down'), '✅ db recovered']);
  });

  it('sends no catch-up report when a down DM that was in flight at recovery fails after shutdown has begun', async () => {
    let settle!: () => void;
    const dbSend = new Promise<void>((_resolve, reject) => { settle = () => reject(new Error('DMs closed')); });
    send.mockImplementation((_id, message) => (message.includes('db is down') ? dbSend : Promise.resolve()));
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace(); // the down DM is inside runtime.send
    healthStore.recordDbPing(true); // recovery lands while it is in flight
    await flush();

    stopOwnerAlertWatcher();
    settle(); // the send fails after shutdown began
    await flush();
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('still sends the recovered DM when a down DM that was in flight at recovery is delivered after shutdown has begun', async () => {
    let settle!: () => void;
    const dbSend = new Promise<void>((resolve) => { settle = resolve; });
    send.mockImplementation((_id, message) => (message.includes('db is down') ? dbSend : Promise.resolve()));
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();

    stopOwnerAlertWatcher();
    settle();
    await flush();
    await flush();
    const texts = send.mock.calls.map((_, i) => sentText(send, i));
    expect(texts).toEqual([expect.stringContaining('🔴 db is down'), '✅ db recovered']);
  });

  it('qualifies the recovered DM when a down DM from an earlier outage resolves after a newer outage began', async () => {
    let settleFirst!: () => void;
    const firstSend = new Promise<void>((resolve) => { settleFirst = resolve; });
    let dbDownSends = 0;
    send.mockImplementation((_id, message) => {
      if (!message.includes('db is down')) return Promise.resolve();
      dbDownSends += 1;
      return dbDownSends === 1 ? firstSend : Promise.resolve();
    });
    neverReady = false;
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace(); // outage A's down DM is held inside runtime.send
    healthStore.recordDbPing(true); // A recovers while it is held
    await flush();
    healthStore.recordDbPing(false, 'boom again'); // outage B begins and its own down DM goes out
    await advanceGrace();
    expect(dbDownSends).toBe(2);

    settleFirst(); // A's send resolves now, while B is still active
    await flush();
    await flush();
    const texts = send.mock.calls.map((_, i) => sentText(send, i));
    expect(texts.filter((t) => t === '✅ db recovered')).toHaveLength(0);
    expect(texts.some((t) => t.includes('had recovered from an outage') && t.includes('but is down again'))).toBe(true);
  });

  it('sends no catch-up report when stop lands while the report is waiting for Discord to be ready', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true); // missed outage recorded; its report cannot go out (never ready)
    await flush();

    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    registerOwnerAlertRuntime({ send: resolvingSend(send), waitUntilReady: () => gate });
    healthStore.recordDiscordConnected(false);
    healthStore.recordDiscordConnected(true); // triggers a report that now waits on the gate
    await flush();

    stopOwnerAlertWatcher();
    openGate();
    await flush();
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends no catch-up report after stop, even when an alert in flight is delivered afterwards', async () => {
    // Two components fail; twitchChat's down DM is rejected (so it stays an undelivered outage),
    // db's is held until the gate opens and then delivered, which would normally trigger a report.
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    send.mockImplementation((_id, message) => (message.includes('twitchChat') ? Promise.reject(new Error('DMs closed')) : Promise.resolve()));
    registerOwnerAlertRuntime({ send: resolvingSend(send), waitUntilReady: () => gate });
    healthStore.recordTwitchChatConnected(false);
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();

    stopOwnerAlertWatcher();
    openGate();
    await flush();

    const texts = send.mock.calls.map((_, i) => sentText(send, i));
    expect(texts.some((t) => t.includes("couldn't deliver"))).toBe(false);
  });

  it('forgets held episodes on stop', async () => {
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();
    healthStore.recordDbPing(true);
    await flush();
    stopOwnerAlertWatcher();
    neverReady = false;
    // Asked directly, bypassing the watcher's own shutdown guard: nothing may be left to report.
    await sendCatchUpReport(() => []);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('primeOwnerAlertBaseline', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string) => Promise<void>>>;

  async function flush(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  async function advanceGrace(): Promise<void> {
    await vi.advanceTimersByTimeAsync(DOWN_ALERT_GRACE_MS);
    await flush();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    __resetOwnerAlertsForTests();
    __resetOwnerAlertWatcherForTests();
    send = vi.fn().mockResolvedValue(undefined);
    registerOwnerAlertRuntime({ send: resolvingSend(send) });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads the push sender while priming, so the first alert has subscriptions to use', async () => {
    await primeOwnerAlertBaseline();
    expect(push.primeOwnerPushSender).toHaveBeenCalledTimes(1);
  });

  it('seeds the baseline from a currently-unhealthy component without alerting', async () => {
    // The watcher's listener is a single persistent function attached to the real, un-reset
    // `healthStore` module for the lifetime of this test file (see the `ownerAlertWatcher` describe
    // block's beforeEach comment above) — so this setup mutation may itself be observed by a
    // watcher instance left listening from an earlier test. Settle and clear it before
    // asserting what THIS test cares about: that `primeOwnerAlertBaseline()` itself never alerts.
    healthStore.recordTwitchChatConnected(false);
    await flush();
    send.mockClear();

    await primeOwnerAlertBaseline();
    startOwnerAlertWatcher();
    await flush();
    expect(send).not.toHaveBeenCalled();

    // Later, once it actually connects — since no "down" DM was ever sent for this
    // startup-seeded failure (e.g. twitchChat, still connecting when the watcher started), this
    // must NOT fire a false "recovered" DM either.
    healthStore.recordTwitchChatConnected(true);
    await flush();
    expect(send).not.toHaveBeenCalled();

    // A genuine later failure, though, must still alert normally.
    healthStore.recordTwitchChatConnected(false);
    await advanceGrace();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('🔴'));

    // ...and its recovery now alerts too, since a real "down" DM was sent this time.
    send.mockClear();
    healthStore.recordTwitchChatConnected(true);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('✅'));
  });

  it('warms the cached owner id up front, so the first real failure can still alert even if findOwnerUser then rejects', async () => {
    healthStore.recordDbPing(true);
    await flush();
    send.mockClear();

    await primeOwnerAlertBaseline();
    startOwnerAlertWatcher();

    vi.mocked(findOwnerUser).mockRejectedValue(new Error('db down'));
    healthStore.recordDbPing(false, 'connection refused');
    await advanceGrace();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('connection refused'));
  });

  it('seeds the baseline from the state as of when owner resolution finishes, not from a stale snapshot taken before it', async () => {
    // Settle db healthy too — a prior test in this file may have left it failing, which would
    // make this test's own recordDbPing(false, ...) transition a no-op (already-failing state)
    // instead of the fresh ok→fail edge it's meant to exercise.
    healthStore.recordDiscordConnected(false);
    healthStore.recordDbPing(true);
    await flush();
    send.mockClear();

    let resolveLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => { resolveLookup = resolve; });
    vi.mocked(findOwnerUser).mockImplementation(async () => {
      await lookupGate;
      return OWNER_ROW as any;
    });

    const primePromise = primeOwnerAlertBaseline();

    // Discord finishes connecting while owner resolution is still pending — if the baseline
    // snapshot were taken up front (before this await), it would capture the old
    // discordConnected: false state and treat it as the primed baseline.
    healthStore.recordDiscordConnected(true);
    resolveLookup();
    await primePromise;
    startOwnerAlertWatcher();
    await flush();
    send.mockClear();

    // An unrelated transition must not trigger a false "discord recovered" alert from a stale
    // (pre-connect) baseline.
    healthStore.recordDbPing(false, 'boom');
    await advanceGrace();

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('db is down'));
    expect(send).not.toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('discord'));
  });
});
