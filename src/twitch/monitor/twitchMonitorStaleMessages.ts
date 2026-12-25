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

/** True while a pass is running, so a slow one isn't joined by the next poll's. */
let retrying = false;

/**
 * Retries every remembered delete. A message a live state has since taken over is left alone. Call it without waiting:
 * a delete can spend many seconds on Discord's transient errors, and polling and shutdown must not wait for that.
 * @param liveStates - Shared per-streamer live-state map.
 * @returns Resolves once each remembered message has been tried, or at once if a pass is already running.
 */
export async function retryUndeleted(liveStates: Map<string, LiveState>): Promise<void> {
  if (retrying || undeleted.size === 0 || !getDiscordClient()) return;
  retrying = true;
  try {
    await retryEach(liveStates);
  } finally {
    retrying = false;
  }
}

/**
 * One pass over the remembered deletes, one at a time.
 * @param liveStates - Shared per-streamer live-state map.
 * @returns Resolves once each has been tried.
 */
async function retryEach(liveStates: Map<string, LiveState>): Promise<void> {
  for (const [messageId, entry] of undeleted) {
    if (Array.from(liveStates.values()).some((state) => state.messageId === messageId)) {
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
