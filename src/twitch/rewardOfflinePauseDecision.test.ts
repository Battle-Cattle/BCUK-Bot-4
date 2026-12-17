import { describe, it, expect } from 'vitest';
import { decidePauseAction, OFFLINE_PAUSE_GRACE_MS, OFFLINE_RESCAN_MS } from './rewardOfflinePauseDecision';

const T0 = 1_700_000_000_000;

describe('decidePauseAction', () => {
  const fresh = () => ({ offlineSince: null as number | null, paused: null as boolean | null });

  it('waits out the grace period, then pauses once', () => {
    const s = { ...fresh(), paused: false };
    expect(decidePauseAction(s, false, true, T0)).toBe('none');
    expect(s.offlineSince).toBe(T0);
    expect(decidePauseAction(s, false, true, T0 + OFFLINE_PAUSE_GRACE_MS - 1)).toBe('none');
    expect(decidePauseAction(s, false, true, T0 + OFFLINE_PAUSE_GRACE_MS)).toBe('pause');
    s.paused = true;
    expect(decidePauseAction(s, false, true, T0 + OFFLINE_PAUSE_GRACE_MS * 2)).toBe('none');
  });

  it('unpauses when live, and forgets the offline start', () => {
    const s = { offlineSince: T0 as number | null, paused: true as boolean | null };
    expect(decidePauseAction(s, true, true, T0 + 1)).toBe('unpause');
    expect(s.offlineSince).toBeNull();
    s.paused = false;
    expect(decidePauseAction(s, true, true, T0 + 2)).toBe('none');
  });

  it('unpauses on the first update after a restart (state unknown), live or switched off', () => {
    expect(decidePauseAction(fresh(), true, true, T0)).toBe('unpause');
    expect(decidePauseAction(fresh(), false, false, T0)).toBe('unpause');
  });

  it('restarts the grace period after a restart while offline instead of pausing at once', () => {
    expect(decidePauseAction(fresh(), false, true, T0)).toBe('none');
  });

  it('unpauses what it paused when the switch is turned off', () => {
    expect(decidePauseAction({ offlineSince: T0, paused: true }, false, false, T0 + 1)).toBe('unpause');
  });

  it('never pauses a streamer who switched it off', () => {
    expect(decidePauseAction({ offlineSince: T0, paused: false }, false, false, T0 + OFFLINE_PAUSE_GRACE_MS)).toBe('none');
  });

  it('scans again only once the rescan interval has passed since the last scan', () => {
    const s = { offlineSince: T0 as number | null, paused: true as boolean | null, scannedAt: T0 + OFFLINE_PAUSE_GRACE_MS };
    expect(decidePauseAction(s, false, true, s.scannedAt + OFFLINE_RESCAN_MS - 1)).toBe('none');
    expect(decidePauseAction(s, false, true, s.scannedAt + OFFLINE_RESCAN_MS)).toBe('pause');
  });

  it('gives a new offline stretch its grace period before an old scan time can trigger a rescan', () => {
    const s = { offlineSince: null as number | null, paused: true as boolean | null, scannedAt: T0 };
    const newStretch = T0 + OFFLINE_RESCAN_MS * 2;
    expect(decidePauseAction(s, false, true, newStretch)).toBe('none');
    expect(decidePauseAction(s, false, true, newStretch + OFFLINE_PAUSE_GRACE_MS - 1)).toBe('none');
    expect(decidePauseAction(s, false, true, newStretch + OFFLINE_PAUSE_GRACE_MS)).toBe('pause');
  });
});
