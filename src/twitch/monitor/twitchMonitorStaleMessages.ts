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

/** Message ID → the channel holding it. */
const undeleted = new Map<string, string>();

/** Message ID → how many retries of it have failed. Outlives a claim, so that being remembered again doesn't reset it. */
const failures = new Map<string, number>();

/**
 * Keeps a stale announcement whose delete failed, to be retried on later polls. One already given up on stays so.
 * @param channelId - Discord channel holding the message.
 * @param messageId - ID of the message.
 */
export function rememberUndeleted(channelId: string, messageId: string): void {
  if ((failures.get(messageId) ?? 0) < MAX_ATTEMPTS) undeleted.set(messageId, channelId);
}

/**
 * Message ID → a retry's delete of it: one still running, or one that succeeded, kept so that a caller holding an ID
 * loaded earlier learns the message is gone. Resolves to whether it deleted; never rejects.
 */
const deleting = new Map<string, Promise<boolean>>();

/**
 * Takes a message back from the retry list, for a caller about to use it, and waits for a delete of it already running.
 * @param messageId - ID of the message.
 * @returns For a delete running or done, resolves to whether it deleted the message; undefined when there is none, so
 *   that the usual caller waits for nothing.
 */
export function claimMessage(messageId: string): Promise<boolean> | undefined {
  undeleted.delete(messageId);
  return deleting.get(messageId);
}

/** Message ID → the newest claim holding an owed delete of it. */
const owedClaims = new Map<string, symbol>();

/**
 * Takes over the delete owed for a message, for a caller about to use it. Call it before {@link claimMessage}, which
 * takes the message off the retry list. A later call for the same message takes the delete over from this one.
 * @param channelId - Discord channel holding the message.
 * @param messageId - ID of the message.
 * @returns Undefined when no delete is owed. Otherwise a function to call once done, with true if the message was
 *   adopted or deleted; with false, the delete is remembered again, unless a later caller has taken it over.
 */
export function takeOwedDelete(channelId: string, messageId: string): ((settled: boolean) => void) | undefined {
  if (!undeleted.has(messageId) && !owedClaims.has(messageId)) return undefined;
  const claim = Symbol(messageId);
  owedClaims.set(messageId, claim);
  return (settled) => {
    if (owedClaims.get(messageId) !== claim) return;
    owedClaims.delete(messageId);
    if (!settled) rememberUndeleted(channelId, messageId);
  };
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
 * Retries the remembered deletes on a tick that polls nothing: removing the last streamer can leave some owed, and with
 * none configured the poll ends before its own retry.
 * @param liveStates - Shared per-streamer live-state map.
 * @param watchedCount - How many streamer rows the monitor holds; with any, the poll retries instead.
 */
export function retryWithNothingWatched(liveStates: Map<string, LiveState>, watchedCount: number): void {
  if (watchedCount > 0) return;
  void retryUndeleted(liveStates).catch((err: unknown) => log.error('Retrying stale announcement deletes failed:', err));
}

/**
 * One pass over the remembered deletes, one at a time.
 * @param liveStates - Shared per-streamer live-state map.
 * @returns Resolves once each has been tried.
 */
async function retryEach(liveStates: Map<string, LiveState>): Promise<void> {
  for (const [messageId, channelId] of undeleted) {
    if (Array.from(liveStates.values()).some((state) => state.messageId === messageId)) {
      undeleted.delete(messageId);
      continue;
    }
    // A client lost mid-pass would make the delete a no-op that looks like success.
    if (!getDiscordClient()) return;
    try {
      const run = tryDeleteDiscordMessage(channelId, messageId);
      deleting.set(messageId, run.then(() => true, () => {
        deleting.delete(messageId);
        return false;
      }));
      await run;
      undeleted.delete(messageId);
    } catch {
      // Already logged by tryDeleteDiscordMessage.
      const failed = (failures.get(messageId) ?? 0) + 1;
      failures.set(messageId, failed);
      if (failed >= MAX_ATTEMPTS) {
        undeleted.delete(messageId);
        log.warn(`Giving up on deleting stale announcement ${messageId} in channel ${channelId}`);
      }
    }
  }
}
