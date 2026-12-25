// Announcements the startup live-check failed to delete. The stored message ID is overwritten when the stream next goes
// live, so without this list the old "now live" message would never be tried again. In memory only: a process restart
// forgets it.
import { createLogger } from '../../shared/logger';
import { getDiscordClient } from '../../discord/discordClientStore';
import { tryDeleteDiscordMessage } from '../../discord/discordUtils';
import type { LiveState } from './twitchMonitorTypes';

const log = createLogger('TwitchMonitor');

/** How many polls retry one message before it is given up on: about an hour. */
const MAX_ATTEMPTS = 60;

/** Message ID → where it is, and how many retries it has had. */
const undeleted = new Map<string, { channelId: string; attempts: number }>();

/**
 * Keeps a stale announcement whose delete failed, to be retried on later polls.
 * @param channelId - Discord channel holding the message.
 * @param messageId - ID of the message.
 */
export function rememberUndeleted(channelId: string, messageId: string): void {
  undeleted.set(messageId, { channelId, attempts: 0 });
}

/**
 * Retries every remembered delete. A message a live state has since taken over is left alone.
 * @param liveStates - Shared per-streamer live-state map.
 * @returns Resolves once each remembered message has been tried.
 */
export async function retryUndeleted(liveStates: Map<string, LiveState>): Promise<void> {
  if (undeleted.size === 0 || !getDiscordClient()) return;
  const tracked = new Set(Array.from(liveStates.values(), (state) => state.messageId));
  for (const [messageId, entry] of undeleted) {
    if (tracked.has(messageId)) {
      undeleted.delete(messageId);
      continue;
    }
    try {
      await tryDeleteDiscordMessage(entry.channelId, messageId);
      undeleted.delete(messageId);
    } catch {
      // Already logged by tryDeleteDiscordMessage.
      if (++entry.attempts >= MAX_ATTEMPTS) {
        undeleted.delete(messageId);
        log.warn(`Giving up on deleting stale announcement ${messageId} in channel ${entry.channelId}`);
      }
    }
  }
}
