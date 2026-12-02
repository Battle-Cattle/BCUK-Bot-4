import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendOwnerAlert = vi.hoisted(() => vi.fn<(message: string) => Promise<boolean>>());
vi.mock('./ownerAlerts', () => ({ sendOwnerAlert }));

import { recordMissedEpisode, sendCatchUpReport, discardMissedEpisodes, __resetOwnerAlertReportForTests } from './ownerAlertReport';

/**
 * Returns the nth report text handed to the mocked `sendOwnerAlert`, failing with a clear assertion
 * (rather than a TypeError) if that many reports were not sent.
 * @param n - Zero-based index of the call.
 * @returns The report text.
 */
function sentText(n: number): string {
  const call = sendOwnerAlert.mock.calls[n];
  expect(call, `report ${n} was sent`).toBeDefined();
  return String(call?.[0]);
}

const T0 = 1_700_000_000_000;

describe('ownerAlertReport', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetOwnerAlertReportForTests();
    sendOwnerAlert.mockResolvedValue(true);
  });

  it('sends nothing when there is nothing to report', async () => {
    await sendCatchUpReport([]);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });

  it('lists still-down components before recovered outages, with Discord timestamps and error detail', async () => {
    recordMissedEpisode({ componentId: 'db', error: 'boom', from: T0, to: T0 + 60_000 });
    recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 + 5_000 });
    await sendCatchUpReport([{ componentId: 'twitchChat', error: 'dropped', from: T0, markNotified: vi.fn() }]);

    const text = sentText(0);
    const lines = text.split('\n');
    expect(lines[1]).toBe('• twitchChat still down since <t:1700000000:f> (dropped)');
    expect(lines[2]).toBe('• db down from <t:1700000000:f> to <t:1700000060:f> (boom)');
    expect(lines[3]).toBe('• monitor down from <t:1700000000:f> to <t:1700000005:f>');
  });

  it('keeps the report within the Discord limit: cuts long errors, names how many lines it omitted, and marks only named components notified', async () => {
    const longError = 'x'.repeat(500);
    for (let i = 0; i < 20; i++) recordMissedEpisode({ componentId: `component${i}`, error: longError, from: T0, to: T0 });
    const marks = Array.from({ length: 3 }, () => vi.fn());
    await sendCatchUpReport(marks.map((markNotified, i) => ({ componentId: `down${i}`, error: longError, from: T0, markNotified })));

    const text = sentText(0);
    expect(text.length).toBeLessThanOrEqual(2000);
    expect(text).toContain(`${'x'.repeat(100)}…`);
    expect(text).not.toContain('x'.repeat(101));
    expect(text).toMatch(/…and \d+ more not shown/);
    // Still-down components come first, so all three are named and marked.
    for (const mark of marks) expect(mark).toHaveBeenCalledOnce();
  });

  it('does not mark a still-down component notified when the report was cut before naming it', async () => {
    const longError = 'x'.repeat(500);
    const marks = Array.from({ length: 20 }, () => vi.fn());
    await sendCatchUpReport(marks.map((markNotified, i) => ({ componentId: `down${i}`, error: longError, from: T0, markNotified })));

    const text = sentText(0);
    expect(text.length).toBeLessThanOrEqual(2000);
    const named = (text.match(/• down\d+ still down/g) ?? []).length;
    expect(named).toBeLessThan(20);
    expect(marks.filter((m) => m.mock.calls.length > 0)).toHaveLength(named);
  });

  it('keeps only the newest 20 episodes', async () => {
    for (let i = 0; i < 25; i++) recordMissedEpisode({ componentId: `c${i}`, error: null, from: T0, to: T0 });
    await sendCatchUpReport([]);
    const text = sentText(0);
    expect(text.match(/• c/g)).toHaveLength(20);
    expect(text).not.toContain('c4 ');
    expect(text).toContain('c5 ');
    expect(text).toContain('c24 ');
  });

  it('clears the episodes and marks still-down components notified once delivered', async () => {
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    const markNotified = vi.fn();
    await sendCatchUpReport([{ componentId: 'twitchChat', error: null, from: T0, markNotified }]);
    expect(markNotified).toHaveBeenCalledOnce();

    sendOwnerAlert.mockClear();
    await sendCatchUpReport([]);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });

  it('keeps everything and notifies nobody when the send is not delivered', async () => {
    sendOwnerAlert.mockResolvedValueOnce(false);
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    const markNotified = vi.fn();
    await sendCatchUpReport([{ componentId: 'twitchChat', error: null, from: T0, markNotified }]);
    expect(markNotified).not.toHaveBeenCalled();

    await sendCatchUpReport([]);
    expect(sendOwnerAlert).toHaveBeenCalledTimes(2);
    expect(sentText(1)).toContain('• db down');
  });

  it('does not send a second report while one is in flight, and allows one after it settles', async () => {
    let finish!: (delivered: boolean) => void;
    sendOwnerAlert.mockReturnValueOnce(new Promise<boolean>((resolve) => { finish = resolve; }));
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    const first = sendCatchUpReport([]);
    await sendCatchUpReport([]);
    expect(sendOwnerAlert).toHaveBeenCalledOnce();

    recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 });
    finish(true);
    await first;
    await sendCatchUpReport([]);
    expect(sendOwnerAlert).toHaveBeenCalledTimes(2);
    expect(sentText(1)).toContain('• monitor down');
    expect(sentText(1)).not.toContain('• db down');
  });

  it('forgets everything on discard', async () => {
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    discardMissedEpisodes();
    await sendCatchUpReport([]);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });
});
