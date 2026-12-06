import { describe, it, expect, vi, beforeEach } from 'vitest';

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
import {
  registerOwnerAlertRuntime,
  sendOwnerAlert,
  announceShutdown,
  announceStartup,
  __resetOwnerAlertsForTests,
} from './ownerAlerts';
import { settleInFlightOutage, __resetOwnerAlertReportForTests } from './ownerAlertReport';

const OWNER_ID = '111222333444555666';
const OWNER_ROW = {
  discord_id: OWNER_ID,
  discord_name: 'Owner',
  is_twitch_bot_enabled: false,
  twitch_name: null,
  access_level: 3,
  is_owner: true,
};

describe('sendOwnerAlert with no runtime registered', () => {
  it('logs and returns without throwing when no runtime has ever been registered', async () => {
    // Uses a fresh module instance (via vi.resetModules() + dynamic import) rather than the
    // file's shared/top-level-imported one, so this test can exercise the "never registered"
    // path without needing to un-register the runtime the other describe blocks depend on —
    // there's no unregister API, and runtimeRegistry has no reset hook of its own.
    vi.resetModules();
    const fresh = await import('./ownerAlerts.js');
    mockLog.warn.mockClear();

    await expect(fresh.sendOwnerAlert('🔴 db is down: boom')).resolves.toBe(false);

    expect(mockLog.warn).toHaveBeenCalledWith('No owner-alert runtime registered — skipping alert:', expect.stringContaining('boom'));
  });
});

describe('sendOwnerAlert', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string | (() => string | null)) => Promise<boolean>>>;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetOwnerAlertsForTests();
    send = vi.fn().mockResolvedValue(true);
    registerOwnerAlertRuntime({ send });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
  });

  it('DMs the owner and reports delivery', async () => {
    await expect(sendOwnerAlert('hello')).resolves.toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(OWNER_ID, 'hello');
  });

  it('evaluates a deferred message only after the readiness wait, so the text reflects the state at send time', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    registerOwnerAlertRuntime({ send, waitUntilReady: () => gate });
    let state = 'before';
    const result = sendOwnerAlert(() => `state: ${state}`);
    state = 'after'; // changes while the alert waits for the runtime
    openGate();

    await expect(result).resolves.toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(OWNER_ID, expect.any(Function));
    expect((send.mock.calls[0]![1] as () => string)()).toBe('state: after');
  });

  it('hands a deferred message to the runtime unevaluated, so the runtime can build it after its own last wait', async () => {
    const message = vi.fn(() => 'text');
    await sendOwnerAlert(message);
    expect(message).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledExactlyOnceWith(OWNER_ID, message);
  });

  it('re-checks relevance when the runtime builds the text, so a change during the runtime\'s own wait drops the alert', async () => {
    let relevant = true;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    const text = vi.fn(() => 'report');
    // A runtime that waits (like users.fetch) between the relevance check before it and building the text.
    send.mockImplementation(async (_id, message) => {
      await gate;
      const built = typeof message === 'function' ? message() : message;
      return built !== null;
    });
    const result = sendOwnerAlert(text, () => relevant);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce()); // past the early check, inside the runtime's wait
    relevant = false;
    openGate();

    await expect(result).resolves.toBe(false);
    expect(text).not.toHaveBeenCalled();
  });

  it('applies the relevance check to a plain-text message at the same late moment', async () => {
    let relevant = true;
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    send.mockImplementation(async (_id, message) => {
      await gate;
      return (typeof message === 'function' ? message() : message) !== null;
    });
    const result = sendOwnerAlert('down', () => relevant);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    relevant = false;
    openGate();
    await expect(result).resolves.toBe(false);
  });

  it('never evaluates a deferred message when the alert is skipped', async () => {
    registerOwnerAlertRuntime({ send, waitUntilReady: () => Promise.reject(new Error('timeout')) });
    const text = vi.fn(() => 'unused');

    await expect(sendOwnerAlert(text)).resolves.toBe(false);
    expect(text).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('falls back to the last cached owner ID when the owner lookup rejects', async () => {
    await sendOwnerAlert('first');
    vi.mocked(findOwnerUser).mockRejectedValue(new Error('db down'));

    await expect(sendOwnerAlert('second')).resolves.toBe(true);
    expect(send).toHaveBeenLastCalledWith(OWNER_ID, 'second');
  });

  it('skips the alert when the owner lookup rejects with no cached ID yet', async () => {
    vi.mocked(findOwnerUser).mockRejectedValue(new Error('db down'));

    await expect(sendOwnerAlert('hello')).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('treats a lookup that finds no owner as authoritative, clearing the cached ID', async () => {
    await sendOwnerAlert('first');
    vi.mocked(findOwnerUser).mockResolvedValueOnce(null).mockRejectedValue(new Error('db down'));

    await expect(sendOwnerAlert('no owner')).resolves.toBe(false);
    await expect(sendOwnerAlert('db down, nothing cached')).resolves.toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it('drops the alert when it is no longer relevant by the time it would be sent', async () => {
    await expect(sendOwnerAlert('stale', () => false)).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('reports a rejected send as not delivered, without throwing', async () => {
    send.mockRejectedValue(new Error('DM failed — user has DMs disabled'));
    await expect(sendOwnerAlert('hello')).resolves.toBe(false);
  });
});

describe('announceShutdown / announceStartup', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string | (() => string | null)) => Promise<boolean>>>;

  beforeEach(() => {
    __resetOwnerAlertsForTests();
    send = vi.fn().mockResolvedValue(true);
    registerOwnerAlertRuntime({ send });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
  });

  it('sends an explicit shutdown DM', async () => {
    await announceShutdown();
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('Shutting down'));
  });

  it('sends an explicit back-online DM', async () => {
    await announceStartup();
    expect(send).toHaveBeenCalledWith(OWNER_ID, expect.stringContaining('Back online'));
  });

  it('never throws when the runtime send itself rejects', async () => {
    send.mockRejectedValue(new Error('DM failed — user has DMs disabled'));
    await expect(announceShutdown()).resolves.toBeUndefined();
    await expect(announceStartup()).resolves.toBeUndefined();
  });

  it('skips the alert without throwing when the runtime never becomes ready', async () => {
    registerOwnerAlertRuntime({ send, waitUntilReady: () => Promise.reject(new Error('Discord ready timed out after 30000ms')) });

    await expect(announceStartup()).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });
});

describe('recovery DM text across the runtime\'s own wait', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetOwnerAlertsForTests();
    __resetOwnerAlertReportForTests();
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
  });

  it('qualifies the recovered DM when a newer outage begins while the runtime fetches the user', async () => {
    let openGate!: () => void;
    const gate = new Promise<void>((resolve) => { openGate = resolve; });
    let entered = false;
    const sent: string[] = [];
    // A runtime that waits (like users.fetch) before it builds the text, as src/index.ts does.
    registerOwnerAlertRuntime({
      send: async (_id, message) => {
        entered = true;
        await gate;
        const text = typeof message === 'function' ? message() : message;
        if (text === null) return false;
        sent.push(text);
        return true;
      },
    });
    let down = false;
    settleInFlightOutage('db', { from: 1_700_000_000_000, error: 'boom', endedAt: 1_700_000_005_000, isStillDown: () => down }, true, () => []);
    await vi.waitFor(() => expect(entered).toBe(true));

    down = true; // a newer outage begins while the runtime is still fetching the user
    openGate();
    await vi.waitFor(() => expect(sent).toHaveLength(1));

    expect(sent[0]).toContain('but is down again');
  });
});

describe('sendOwnerAlert with Web Push on', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string | (() => string | null)) => Promise<boolean>>>;
  /** The alerts the push channel was asked to send, as built by the sender's builder. */
  let pushed: Array<{ title: string; body: string; tag: string; url: string; component?: string }>;
  /** What the push channel reports for the next alert. */
  let pushResult: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetOwnerAlertsForTests();
    push.enabled = true;
    pushed = [];
    pushResult = true;
    push.sendOwnerPush.mockImplementation(async (alert: unknown) => {
      const built = typeof alert === 'function' ? (alert as () => typeof pushed[number] | null)() : alert;
      if (!built) return false;
      pushed.push(built as (typeof pushed)[number]);
      return pushResult;
    });
    send = vi.fn().mockResolvedValue(true);
    registerOwnerAlertRuntime({ send });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
  });

  /** A runtime gate held shut until the returned function opens it, standing in for Discord that is not ready. */
  function stuckDiscord(): () => void {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    registerOwnerAlertRuntime({ send, waitUntilReady: () => gate });
    return open;
  }

  it('sends the alert on both channels and reports delivery', async () => {
    await expect(sendOwnerAlert('🔴 db is down: boom', undefined, 'db')).resolves.toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(OWNER_ID, '🔴 db is down: boom'));
    expect(pushed).toEqual([{ title: 'BCUK Bot alert', body: '🔴 db is down: boom', tag: 'owner-alert:db', url: '/', component: 'db' }]);
  });

  it('sends the push at once without waiting for Discord, and resolves with the DM result', async () => {
    const openGate = stuckDiscord();
    const result = sendOwnerAlert('🔴 db is down', undefined, 'db');
    await vi.waitFor(() => expect(pushed).toHaveLength(1)); // pushed while Discord is still not ready
    expect(send).not.toHaveBeenCalled();
    openGate();
    await expect(result).resolves.toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });

  it('resolves true when Discord delivers and push does not', async () => {
    pushResult = false;
    await expect(sendOwnerAlert('hello')).resolves.toBe(true);
  });

  it('resolves false when the DM fails even though push delivered, so the DM retry and catch-up still apply', async () => {
    send.mockResolvedValue(false);
    await expect(sendOwnerAlert('hello')).resolves.toBe(false);
    expect(pushed).toHaveLength(1);
  });

  it('still pushes when no Discord runtime was ever registered', async () => {
    vi.resetModules();
    const fresh = await import('./ownerAlerts.js');
    await expect(fresh.sendOwnerAlert('🔴 db is down')).resolves.toBe(false); // no DM without a runtime
    expect(pushed).toHaveLength(1);
  });

  it('builds a deferred message once for both channels', async () => {
    const message = vi.fn(() => 'report');
    await expect(sendOwnerAlert(message)).resolves.toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    // The runtime builds the text itself when it sends; that and the push channel share one build.
    expect((send.mock.calls[0]![1] as () => string | null)()).toBe('report');
    expect(pushed[0]!.body).toBe('report');
    expect(message).toHaveBeenCalledOnce();
  });

  it('shares the one text with Discord even when push built it first', async () => {
    const openGate = stuckDiscord();
    const message = vi.fn(() => 'built once');
    const result = sendOwnerAlert(message); // push builds the text while Discord waits
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    openGate();
    await result;
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect((send.mock.calls[0]![1] as () => string | null)()).toBe('built once');
    expect(message).toHaveBeenCalledOnce();
  });

  it('lets each channel build its own text when the caller opts out of sharing, so a failed push cannot take its wording', async () => {
    pushResult = false; // push builds the text first and then fails
    const openGate = stuckDiscord();
    let state = 'down again';
    const message = vi.fn(() => `state: ${state}`);
    const result = sendOwnerAlert(message, undefined, undefined, { shareText: false }); // can't settle while Discord waits
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0]!.body).toBe('state: down again');
    state = 'recovered'; // the component recovers while Discord still waits
    openGate();
    await expect(result).resolves.toBe(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect((send.mock.calls[0]![1] as () => string | null)()).toBe('state: recovered');
    expect(message).toHaveBeenCalledTimes(2);
  });

  it('does not build the text when the alert is stale on both channels', async () => {
    const message = vi.fn(() => 'unused');
    await expect(sendOwnerAlert(message, () => false)).resolves.toBe(false);
    expect(message).not.toHaveBeenCalled();
    expect(pushed).toEqual([]);
    expect(send).not.toHaveBeenCalled();
  });

  it('judges staleness on each channel at its own send time', async () => {
    const openGate = stuckDiscord();
    let relevant = true;
    const result = sendOwnerAlert('🔴 db is down', () => relevant);
    await vi.waitFor(() => expect(pushed).toHaveLength(1)); // pushed while still relevant
    relevant = false; // recovers while Discord is still not ready
    openGate();
    // Discord now judges it stale and sends nothing, so the owner sees no 'down' DM for a component that has recovered.
    await expect(result).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws when the text function throws', async () => {
    // A runtime that builds the text, as the real one does just before sending.
    send.mockImplementation(async (_id, message) => {
      if (typeof message === 'function') message();
      return true;
    });
    await expect(sendOwnerAlert(() => { throw new Error('boom'); })).resolves.toBe(false);
  });

  it('gives an alert with no component an empty tag, so it never replaces an unrelated notification', async () => {
    await sendOwnerAlert('🟡 something');
    expect(pushed[0]!.tag).toBe('');
  });

  it('never rejects when the push channel does', async () => {
    push.sendOwnerPush.mockRejectedValue(new Error('push exploded'));
    await expect(sendOwnerAlert('hello')).resolves.toBe(true); // Discord still delivers
  });
});

describe('announceShutdown / announceStartup with Web Push on', () => {
  let send: ReturnType<typeof vi.fn<(discordId: string, message: string | (() => string | null)) => Promise<boolean>>>;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetOwnerAlertsForTests();
    push.enabled = true;
    push.sendOwnerPush.mockImplementation(async (alert: unknown) => {
      if (typeof alert === 'function') (alert as () => unknown)();
      return true;
    });
    vi.mocked(findOwnerUser).mockResolvedValue(OWNER_ROW as any);
    send = vi.fn();
  });

  it('announceShutdown waits for the DM even though push delivers first, so shutdown cannot cut it off', async () => {
    let finishDm!: () => void;
    send.mockImplementation(() => new Promise<boolean>((resolve) => { finishDm = () => resolve(true); }));
    registerOwnerAlertRuntime({ send });
    let settled = false;
    const done = announceShutdown().then(() => { settled = true; });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(push.sendOwnerPush).toHaveBeenCalledOnce();
    expect(settled).toBe(false); // push already delivered, but the DM has not finished
    finishDm();
    await done;
    expect(settled).toBe(true);
  });

  it('announceShutdown also waits for a push that is still pending after the DM has finished', async () => {
    let finishPush!: () => void;
    push.sendOwnerPush.mockImplementation(() => new Promise<boolean>((resolve) => { finishPush = () => resolve(true); }));
    registerOwnerAlertRuntime({ send: send.mockResolvedValue(true) });
    let settled = false;
    const done = announceShutdown().then(() => { settled = true; });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    await new Promise<void>((resolve) => { setTimeout(resolve, 20); });
    expect(settled).toBe(false); // the DM is done, but the push attempt is not
    finishPush();
    await done;
    expect(settled).toBe(true);
  });

  it('announceStartup pushes at once and still waits for Discord to be ready before the DM', async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    registerOwnerAlertRuntime({ send: send.mockResolvedValue(true), waitUntilReady: () => gate });
    const done = announceStartup();
    await vi.waitFor(() => expect(push.sendOwnerPush).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalled();
    open();
    await done;
    expect(send).toHaveBeenCalledOnce();
  });
});
