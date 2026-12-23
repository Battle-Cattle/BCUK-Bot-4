import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendOwnerAlert = vi.hoisted(() => vi.fn<(message: string | (() => string), isStillRelevant?: () => boolean) => Promise<boolean>>());
vi.mock('./ownerAlerts', () => ({ sendOwnerAlert }));

import { waitFor } from '../test-utils/waitFor';
import {
  recordMissedEpisode,
  sendCatchUpReport,
  settleInFlightOutage,
  collectStillDownUndelivered,
  type OutageState,
  discardMissedEpisodes,
  __resetOwnerAlertReportForTests,
  type StillDownEpisode,
} from './ownerAlertReport';

type SendImpl = (message: string | (() => string), isStillRelevant?: () => boolean) => Promise<boolean>;

/** The text each message function produced when a faithful mock called it, keyed by that function. */
const builtTexts = new Map<() => string, string>();

/**
 * Builds a stand-in for the real `sendOwnerAlert`: it runs the relevance check, then calls the message
 * function once (as the real one does just before sending) and reports `outcome`.
 * @param outcome - Whether the send counts as delivered, once the text has been built.
 * @returns The mock implementation.
 */
function evaluating(outcome: () => boolean | Promise<boolean> = () => true): SendImpl {
  return async (message, isStillRelevant) => {
    if (isStillRelevant && !isStillRelevant()) return false;
    if (typeof message === 'function') builtTexts.set(message, message());
    return outcome();
  };
}

/**
 * Returns the nth report text handed to the mocked `sendOwnerAlert`, failing with a clear assertion
 * (rather than a TypeError) if that many reports were not sent. A message function the mock never
 * called is evaluated now.
 * @param n - Zero-based index of the call.
 * @returns The report text.
 */
function sentText(n: number): string {
  const call = sendOwnerAlert.mock.calls[n];
  expect(call, `report ${n} was sent`).toBeDefined();
  const message = call?.[0];
  if (typeof message !== 'function') return String(message);
  return builtTexts.get(message) ?? message();
}

/** Lets pending promise continuations run, so a fire-and-forget follow-up has had its chance to start. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const T0 = 1_700_000_000_000;

/**
 * Builds still-down entries and a provider that behaves like the watcher's: an entry already
 * marked notified drops out of later calls.
 * @param ids - Component ids that are still down.
 * @param error - Error text for each.
 * @returns The provider, and each entry's `markNotified` mock.
 */
function stillDownProvider(ids: string[], error: string | null = null): { provider: () => StillDownEpisode[]; marks: ReturnType<typeof vi.fn>[] } {
  const entries = ids.map((componentId) => ({ componentId, error, from: T0, markNotified: vi.fn() }));
  return { provider: () => entries.filter((e) => e.markNotified.mock.calls.length === 0), marks: entries.map((e) => e.markNotified) };
}

describe('ownerAlertReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetOwnerAlertReportForTests();
    builtTexts.clear();
    sendOwnerAlert.mockReset();
    sendOwnerAlert.mockImplementation(evaluating());
  });

  it('sends nothing when there is nothing to report', async () => {
    await sendCatchUpReport(() => []);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });

  it('lists still-down components before recovered outages, with Discord timestamps and error detail', async () => {
    recordMissedEpisode({ componentId: 'db', error: 'boom', from: T0, to: T0 + 60_000 });
    recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 + 5_000 });
    await sendCatchUpReport(stillDownProvider(['twitchChat'], 'dropped').provider);

    const text = sentText(0);
    const lines = text.split('\n');
    expect(lines[1]).toBe('• twitchChat still down since <t:1700000000:f> (dropped)');
    expect(lines[2]).toBe('• db down from <t:1700000000:f> to <t:1700000060:f> (boom)');
    expect(lines[3]).toBe('• monitor down from <t:1700000000:f> to <t:1700000005:f>');
  });

  it('keeps every message within the Discord limit: cuts long errors, and sends what was cut in the next message', async () => {
    const longError = 'x'.repeat(500);
    for (let i = 0; i < 20; i++) recordMissedEpisode({ componentId: `component${i}`, error: longError, from: T0, to: T0 });
    const { provider, marks } = stillDownProvider(['down0', 'down1', 'down2'], longError);
    await sendCatchUpReport(provider);

    expect(sendOwnerAlert.mock.calls.length).toBeGreaterThan(1);
    const texts = sendOwnerAlert.mock.calls.map((_, i) => sentText(i));
    for (const text of texts) expect(text.length).toBeLessThanOrEqual(2000);
    expect(texts[0]).toContain(`${'x'.repeat(100)}…`);
    expect(texts[0]).not.toContain('x'.repeat(101));
    expect(texts[0]).toMatch(/…and \d+ more to follow/);
    // Still-down components come first, so all three are named in the first message and marked once.
    for (const mark of marks) expect(mark).toHaveBeenCalledOnce();
    // Every recovered episode ends up named in exactly one message; none are lost.
    const all = texts.join('\n');
    for (let i = 0; i < 20; i++) expect(all.match(new RegExp(`• component${i} down`, 'g'))).toHaveLength(1);
  });

  it('does not mark a still-down component notified until a message names it', async () => {
    const { provider, marks } = stillDownProvider(Array.from({ length: 20 }, (_, i) => `down${i}`), 'x'.repeat(500));
    sendOwnerAlert.mockImplementationOnce(evaluating()).mockImplementation(evaluating(() => false));
    await sendCatchUpReport(provider);

    expect(sendOwnerAlert).toHaveBeenCalledTimes(2); // second send fails, and is not retried straight away
    const named = (sentText(0).match(/• down\d+ still down/g) ?? []).length;
    expect(named).toBeLessThan(20);
    expect(marks.filter((m) => m.mock.calls.length > 0)).toHaveLength(named);
  });

  it('keeps only the newest 20 episodes', async () => {
    for (let i = 0; i < 25; i++) recordMissedEpisode({ componentId: `c${i}`, error: null, from: T0, to: T0 });
    await sendCatchUpReport(() => []);
    const text = sentText(0);
    expect(text.match(/• c/g)).toHaveLength(20);
    expect(text).not.toContain('c4 ');
    expect(text).toContain('c5 ');
    expect(text).toContain('c24 ');
  });

  it('clears the episodes and marks still-down components notified once delivered', async () => {
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    const { provider, marks } = stillDownProvider(['twitchChat']);
    await sendCatchUpReport(provider);
    expect(marks[0]).toHaveBeenCalledOnce();

    sendOwnerAlert.mockClear();
    await sendCatchUpReport(() => []);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });

  it('keeps everything and notifies nobody when the send is not delivered', async () => {
    sendOwnerAlert.mockImplementationOnce(evaluating(() => false));
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    const { provider, marks } = stillDownProvider(['twitchChat']);
    await sendCatchUpReport(provider);
    expect(marks[0]).not.toHaveBeenCalled();
    expect(sendOwnerAlert).toHaveBeenCalledOnce(); // a failed send is not retried straight away

    await sendCatchUpReport(() => []);
    expect(sendOwnerAlert).toHaveBeenCalledTimes(2);
    expect(sentText(1)).toContain('• db down');
  });

  it('sends an episode recorded while a report was in flight in a follow-up message, without a second run starting', async () => {
    let finish!: (delivered: boolean) => void;
    sendOwnerAlert.mockImplementationOnce(evaluating(() => new Promise<boolean>((resolve) => { finish = resolve; })));
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    const first = sendCatchUpReport(() => []);
    await sendCatchUpReport(() => []); // ignored: a run is already in progress
    expect(sendOwnerAlert).toHaveBeenCalledOnce();

    recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 });
    finish(true);
    await first;
    expect(sendOwnerAlert).toHaveBeenCalledTimes(2);
    expect(sentText(0)).toContain('• db down');
    expect(sentText(0)).not.toContain('• monitor down');
    expect(sentText(1)).toContain('• monitor down');
    expect(sentText(1)).not.toContain('• db down');
  });

  it('picks up a still-down component that appeared while a report was in flight', async () => {
    let finish!: (delivered: boolean) => void;
    sendOwnerAlert.mockImplementationOnce(evaluating(() => new Promise<boolean>((resolve) => { finish = resolve; })));
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    let appeared = false;
    const late = stillDownProvider(['twitchChat']);
    const first = sendCatchUpReport(() => (appeared ? late.provider() : []));
    appeared = true;
    finish(true);
    await first;
    expect(sendOwnerAlert).toHaveBeenCalledTimes(2);
    expect(sentText(1)).toContain('• twitchChat still down');
    expect(late.marks[0]).toHaveBeenCalledOnce();
  });

  describe('state that changes while the report waits to send', () => {
    /** Makes the next send wait on a gate, then behave like the real one; returns the gate's opener. */
    function gateNextSend(): () => void {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      sendOwnerAlert.mockImplementationOnce(async (message, isStillRelevant) => {
        await gate;
        return evaluating()(message, isStillRelevant);
      });
      return open;
    }

    it('names a component that began failing during the wait, and marks it notified', async () => {
      recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
      const late = stillDownProvider(['twitchChat']);
      let appeared = false;
      const open = gateNextSend();
      const run = sendCatchUpReport(() => (appeared ? late.provider() : []));
      appeared = true;
      open();
      await run;

      expect(builtTexts.size).toBe(1); // the mock really built (and so sent) the message
      expect(sentText(0)).toContain('• twitchChat still down');
      expect(late.marks[0]).toHaveBeenCalledOnce();
    });

    it('leaves out a component that recovered during the wait, and does not mark it', async () => {
      const gone = stillDownProvider(['twitchChat']);
      let recovered = false;
      const open = gateNextSend();
      const run = sendCatchUpReport(() => (recovered ? [] : gone.provider()));
      recovered = true;
      // The component recovered while the report waited: the watcher records the outage and drops the still-down entry.
      recordMissedEpisode({ componentId: 'twitchChat', error: null, from: T0, to: T0 + 1_000 });
      open();
      await run;

      expect(builtTexts.size).toBe(1); // the mock really built (and so sent) the message
      expect(sentText(0)).not.toContain('still down');
      expect(sentText(0)).toContain('• twitchChat down from');
      expect(gone.marks[0]).not.toHaveBeenCalled();
    });

    it('drops the send as stale, and records nothing, when nothing is left to report after the wait', async () => {
      const entry = stillDownProvider(['twitchChat']);
      let stillThere = true;
      const open = gateNextSend();
      const run = sendCatchUpReport(() => (stillThere ? entry.provider() : []));
      stillThere = false; // e.g. already named by another report while this one waited
      open();
      await run;

      expect(sendOwnerAlert).toHaveBeenCalledOnce();
      expect(builtTexts.size).toBe(0);
      expect(entry.marks[0]).not.toHaveBeenCalled();
    });
  });

  it('records nothing when the send reports delivery without ever building the text', async () => {
    sendOwnerAlert.mockImplementationOnce(async () => true); // a runtime that ignored the message function
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    await sendCatchUpReport(() => []);
    expect(sendOwnerAlert).toHaveBeenCalledOnce();

    await sendCatchUpReport(() => []); // the outage is still held, so the next report names it
    expect(sentText(1)).toContain('• db down');
  });

  it('stops after a bounded number of messages in one run', async () => {
    // Each message names a still-down component but the provider never drops them: it would loop forever.
    const stuck = stillDownProvider(['db']);
    await sendCatchUpReport(() => stuck.provider().map((e) => ({ ...e, markNotified: vi.fn() })));
    expect(sendOwnerAlert).toHaveBeenCalledTimes(5);
  });

  describe('collectStillDownUndelivered', () => {
    /** Builds an alert state that qualifies as a still-down undelivered outage, with `overrides` applied. */
    function state(overrides: Partial<OutageState> = {}): OutageState {
      return { failing: true, downAlertAttempted: true, downAlertSent: false, generation: 1, failingSince: T0, lastError: 'boom', inFlight: null, ...overrides };
    }

    it('lists a failing component whose down DM was attempted but not delivered', () => {
      const found = collectStillDownUndelivered(new Map([['db', state()]]));
      expect(found).toEqual([{ componentId: 'db', error: 'boom', from: T0, markNotified: expect.any(Function) }]);
    });

    it.each([
      ['recovered', { failing: false }],
      ['never attempted', { downAlertAttempted: false }],
      ['already delivered', { downAlertSent: true }],
      ['still being sent', { inFlight: { from: T0, error: null, endedAt: null, isStillDown: () => false } }],
    ])('leaves out a component that is %s', (_label, overrides) => {
      expect(collectStillDownUndelivered(new Map([['db', state(overrides)]]))).toEqual([]);
    });

    it('marks the component notified only while it is still in the same failure episode', () => {
      const current = state();
      const moved = state();
      const found = collectStillDownUndelivered(new Map([['db', current], ['monitor', moved]]));
      moved.generation += 1; // monitor recovered and failed again before the report went out
      for (const entry of found) entry.markNotified();
      expect(current.downAlertSent).toBe(true);
      expect(moved.downAlertSent).toBe(false);
    });
  });

  describe('settleInFlightOutage', () => {
    it('does nothing when the component did not recover during the send', async () => {
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: null, isStillDown: () => false }, false, () => []);
      await sendCatchUpReport(() => []);
      expect(sendOwnerAlert).not.toHaveBeenCalled();
    });

    it('sends the normal recovered DM, and no report, when the send was delivered', () => {
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: T0 + 5_000, isStillDown: () => false }, true, () => []);
      expect(sendOwnerAlert).toHaveBeenCalledOnce();
      expect(sentText(0)).toBe('✅ db recovered');
    });

    it('qualifies the recovered DM with the earlier outage interval when the component is down again', () => {
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: T0 + 5_000, isStillDown: () => true }, true, () => []);
      expect(sendOwnerAlert).toHaveBeenCalledOnce();
      expect(sentText(0)).toBe('✅ db had recovered from an outage <t:1700000000:f> to <t:1700000005:f>, but is down again');
    });

    it('chooses between the plain and the qualified recovered text when the DM is actually sent, not when it is queued', () => {
      sendOwnerAlert.mockImplementationOnce(() => new Promise<boolean>(() => {})); // never builds the text itself
      let down = false;
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: T0 + 5_000, isStillDown: () => down }, true, () => []);
      down = true; // a newer outage begins while the DM waits for Discord to be ready
      expect(sentText(0)).toContain('but is down again');
    });

    it('passes the component, so the recovered push replaces the component\'s down notification', () => {
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: T0 + 5_000, isStillDown: () => false }, true, () => []);
      expect((sendOwnerAlert.mock.calls[0] as unknown[])[2]).toBe('db');
    });

    it('lets each channel build its own recovered text, so one channel failing cannot take the wording the other needs', () => {
      sendOwnerAlert.mockImplementationOnce(() => new Promise<boolean>(() => {}));
      let down = true;
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: T0 + 5_000, isStillDown: () => down }, true, () => []);
      const [message, isStillRelevant, , options] = sendOwnerAlert.mock.calls[0] as unknown as [() => string, unknown, unknown, { shareText: boolean }];
      expect(options).toEqual({ shareText: false });
      expect(isStillRelevant).toBeUndefined(); // no check to drop the alert: whichever channel sends builds a true text
      expect(message()).toContain('but is down again'); // one channel builds it while the component is down
      down = false; // it recovers before the other channel sends, which builds its own
      expect(message()).toBe('✅ db recovered');
    });

    it('tries a queued catch-up report once the recovered DM is delivered, and not when it fails', async () => {
      recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 });
      settleInFlightOutage('db', { from: T0, error: null, endedAt: T0 + 5_000, isStillDown: () => false }, true, () => []);
      await waitFor(() => expect(sendOwnerAlert).toHaveBeenCalledTimes(2));
      expect(sentText(0)).toBe('✅ db recovered');
      expect(sentText(1)).toContain('• monitor down');

      discardMissedEpisodes();
      sendOwnerAlert.mockClear();
      recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 });
      sendOwnerAlert.mockImplementation(evaluating(() => false));
      settleInFlightOutage('db', { from: T0, error: null, endedAt: T0 + 5_000, isStillDown: () => false }, true, () => []);
      await flushMicrotasks();
      expect(sendOwnerAlert).toHaveBeenCalledOnce(); // the recovered DM failed, so no report is tried
    });

    it('records the outage and tries the report when the send failed', async () => {
      settleInFlightOutage('db', { from: T0, error: 'boom', endedAt: T0 + 5_000, isStillDown: () => false }, false, () => []);
      await waitFor(() => expect(sendOwnerAlert).toHaveBeenCalledOnce());
      expect(sentText(0)).toBe(`📋 Alerts I couldn't deliver at the time:\n• db down from <t:1700000000:f> to <t:1700000005:f> (boom)`);
    });
  });

  describe('shutdown invalidation', () => {
    it('passes a relevance check that turns false once the held outages are discarded', async () => {
      let relevant: (() => boolean) | undefined;
      let finish!: (delivered: boolean) => void;
      sendOwnerAlert.mockImplementationOnce((_text, isStillRelevant) => {
        relevant = isStillRelevant;
        return new Promise<boolean>((resolve) => { finish = resolve; });
      });
      recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
      const run = sendCatchUpReport(() => []);
      expect(relevant?.()).toBe(true);

      discardMissedEpisodes(); // shutdown begins while the report waits to send
      expect(relevant?.()).toBe(false);
      finish(false);
      await run;
    });

    it('sends no follow-up message once the held outages were discarded mid-run', async () => {
      const stuck = stillDownProvider(['db']);
      sendOwnerAlert.mockImplementationOnce(async (message) => {
        if (typeof message === 'function') message();
        discardMissedEpisodes(); // shutdown lands while the first message is being delivered
        return true;
      });
      await sendCatchUpReport(() => stuck.provider().map((e) => ({ ...e, markNotified: vi.fn() })));
      expect(sendOwnerAlert).toHaveBeenCalledOnce();
    });
  });

  it('forgets everything on discard', async () => {
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    discardMissedEpisodes();
    await sendCatchUpReport(() => []);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });
});

describe('catch-up report push grouping', () => {
  it('sends every report under one component, even when its text changes', async () => {
    let name = 'db';
    const stillDown = () => [{ componentId: name, error: 'boom', from: 1_700_000_000_000, markNotified: () => {} }];
    sendOwnerAlert.mockReset().mockImplementation(async (message) => {
      if (typeof message === 'function') message();
      return false;
    });
    await sendCatchUpReport(stillDown);
    name = 'twitch';
    await sendCatchUpReport(stillDown);
    expect(sendOwnerAlert.mock.calls.map((call) => (call as unknown[])[2])).toEqual(['catch-up-report', 'catch-up-report']);
  });

  it('makes a report stale once a later one has started', async () => {
    sendOwnerAlert.mockReset().mockResolvedValue(false);
    const stillDown = () => [{ componentId: 'db', error: 'boom', from: 1_700_000_000_000, markNotified: () => {} }];
    await sendCatchUpReport(stillDown);
    const first = sendOwnerAlert.mock.calls[0]![1]!; // the call above was just made
    expect(first()).toBe(true);
    await sendCatchUpReport(stillDown);
    expect(first()).toBe(false);
  });
});
