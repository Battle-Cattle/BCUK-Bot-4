import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendOwnerAlert = vi.hoisted(() => vi.fn<(message: string) => Promise<boolean>>());
vi.mock('./ownerAlerts', () => ({ sendOwnerAlert }));

import { recordMissedEpisode, sendCatchUpReport, discardMissedEpisodes, __resetOwnerAlertReportForTests } from './ownerAlertReport';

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

  it('lists recovered outages before still-down ones, with Discord timestamps and error detail', async () => {
    recordMissedEpisode({ componentId: 'db', error: 'boom', from: T0, to: T0 + 60_000 });
    recordMissedEpisode({ componentId: 'monitor', error: null, from: T0, to: T0 + 5_000 });
    await sendCatchUpReport([{ componentId: 'twitchChat', error: 'dropped', from: T0, markNotified: vi.fn() }]);

    const text = sendOwnerAlert.mock.calls[0]![0];
    const lines = text.split('\n');
    expect(lines[1]).toBe('• db down from <t:1700000000:f> to <t:1700000060:f> (boom)');
    expect(lines[2]).toBe('• monitor down from <t:1700000000:f> to <t:1700000005:f>');
    expect(lines[3]).toBe('• twitchChat still down since <t:1700000000:f> (dropped)');
  });

  it('keeps only the newest 20 episodes', async () => {
    for (let i = 0; i < 25; i++) recordMissedEpisode({ componentId: `c${i}`, error: null, from: T0, to: T0 });
    await sendCatchUpReport([]);
    const text = sendOwnerAlert.mock.calls[0]![0];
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
    expect(sendOwnerAlert.mock.calls[1]![0]).toContain('• db down');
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
    expect(sendOwnerAlert.mock.calls[1]![0]).toContain('• monitor down');
    expect(sendOwnerAlert.mock.calls[1]![0]).not.toContain('• db down');
  });

  it('forgets everything on discard', async () => {
    recordMissedEpisode({ componentId: 'db', error: null, from: T0, to: T0 });
    discardMissedEpisodes();
    await sendCatchUpReport([]);
    expect(sendOwnerAlert).not.toHaveBeenCalled();
  });
});
