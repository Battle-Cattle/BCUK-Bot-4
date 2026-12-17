// Decides when the offline reward pause acts (#1485): pure functions of one login's timer state and the latest reading,
// kept apart from `rewardOfflinePause.ts`, which holds the per-login state and starts the Twitch passes.

/** How long a stream must keep reading offline before its rewards are paused (matches the monitor's `OFFLINE_GRACE_MS`). */
export const OFFLINE_PAUSE_GRACE_MS = 5 * 60 * 1000;

/** How often an offline stretch is scanned again for rewards the streamer enabled or created after the last pause pass. */
export const OFFLINE_RESCAN_MS = 10 * 60 * 1000;

/** What to do for one login after a stats update. */
export type PauseAction = 'pause' | 'unpause' | 'none';

/** The part of a login's state that decides what to do. */
export interface PauseDecisionState {
  /** When the stream was first seen offline in the current stretch, or null while live (or not yet seen). */
  offlineSince: number | null;
  /** True once the rewards are paused, false once unpaused, null when this process hasn't applied either yet (a restart) or a pass is under way. */
  paused: boolean | null;
  /** When a pause pass last ran to the end, so the offline stretch is scanned again for rewards enabled or created since. */
  scannedAt?: number;
}

/**
 * Decides what an update means for one login, and updates its offline timer.
 * @param state - The login's state; `offlineSince` is set or cleared here.
 * @param live - Whether the stream is live now.
 * @param enabled - Whether the streamer has the offline pause turned on (and their bot is enabled).
 * @param now - Current time in epoch milliseconds.
 * @returns `unpause` when live or switched off and the rewards may still be paused (or it isn't known yet), `pause` once
 *   the stream has been offline for the grace period and they aren't paused, or again every rescan interval while they are
 *   (a reward enabled or created since is then picked up), otherwise `none`.
 */
export function decidePauseAction(
  state: PauseDecisionState, live: boolean, enabled: boolean, now: number,
): PauseAction {
  if (live) state.offlineSince = null;
  else state.offlineSince ??= now;
  if (live || !enabled) return state.paused !== false ? 'unpause' : 'none';
  return offlineDecision(state, now);
}

/**
 * Decides for a stream that is offline with the switch on: pause after the grace period, or scan again while paused.
 * @param state - The login's state, with `offlineSince` already set.
 * @param now - Current time in epoch milliseconds.
 * @returns `pause` when due, otherwise `none`.
 */
function offlineDecision(state: PauseDecisionState, now: number): PauseAction {
  // The grace period of this offline stretch comes first: after a partly failed unpause `paused` is still true, and the
  // last scan belongs to the stretch before.
  if (now - (state.offlineSince ?? now) < OFFLINE_PAUSE_GRACE_MS) return 'none';
  if (state.paused === true) return now - (state.scannedAt ?? now) >= OFFLINE_RESCAN_MS ? 'pause' : 'none';
  return 'pause';
}
