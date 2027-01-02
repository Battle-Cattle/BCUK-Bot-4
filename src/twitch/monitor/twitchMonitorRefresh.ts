import { createLogger } from '../../shared/logger';
import type { TwitchStream } from '../twitchApi';
import type { LiveState } from './twitchMonitorTypes';
import { editAnnouncement } from './twitchMonitorAnnouncements';
import { saveAnnouncement } from './twitchMonitorPersist';

const log = createLogger('TwitchMonitor');

/**
 * Brings an already posted announcement up to date with the stream just seen: a game change is announced, a title change
 * refreshes the post, and anything else replaces the stored stream and retries a failed write of the announcement.
 * @param liveStates - Shared per-streamer live-state map.
 * @param state - Live state of the announcement.
 * @param stream - The live stream from Helix.
 * @param isCurrent - See `withLoginLock`; false once a newer operation has superseded this one.
 * @returns Resolves once the announcement is up to date, or once the caller has been superseded.
 */
export async function refreshAnnouncement(
  liveStates: Map<string, LiveState>,
  state: LiveState,
  stream: TwitchStream,
  isCurrent: () => boolean,
): Promise<void> {
  if (state.currentGame !== stream.game_name) {
    await editAnnouncement(liveStates, state, stream, 'new_game_message', isCurrent);
    if (isCurrent()) log.info(`${state.login} game changed to ${stream.game_name}`);
  } else if (state.title !== stream.title || state.embedAhead || state.textStale) {
    // Title change, or a post to repair: refresh the existing post without re-announcing a game change
    await editAnnouncement(liveStates, state, stream, 'live_message', isCurrent);
    if (isCurrent()) log.info(`${state.login} title or embed refreshed`);
  } else if (isCurrent()) {
    // Still live, nothing changed: keep currentStream in sync (e.g. thumbnail refresh)
    state.currentGame = stream.game_name;
    state.title = stream.title;
    state.currentStream = stream;
    if (state.unsaved) await saveAnnouncement(liveStates, state, isCurrent);
  }
}
