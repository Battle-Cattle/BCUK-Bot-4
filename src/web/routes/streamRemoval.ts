// The shared body of the two streamer removal routes (one streamer, or a stream group with its streamers): unpause what
// the offline reward pause holds for them, delete, then restart the monitor.
import type { Request, Response } from 'express';
import type { createLogger } from '../../shared/logger';
import { listGuildStreamerIds } from '../../db';
import { withRewardsReleased } from '../../twitch/rewardOfflinePauseRelease';
import { getCurrentGuildId } from '../session';
import { parsePositiveIntId } from './validation';
import { redirectStreamsInvalid, redirectStreamsFailure, type StreamsErrorCode } from './streamsErrors';
import { afterStreamersRemoved } from './streamRestart';

/** What differs between the two removal routes. */
export interface StreamRemoval {
  /** The id as the form sent it. */
  rawId: string | undefined;
  /** Which streamers the removal affects, for the parsed id. */
  target: (id: number) => { streamerId: number } | { groupId: number };
  /** Deletes within the guild; false when the id isn't the guild's or the streamers changed since they were listed. */
  remove: (id: number, guildId: string, releasedIds: number[]) => Promise<boolean>;
  /** The `?error=` code when nothing was removed or the delete failed. */
  errorCode: StreamsErrorCode;
  /** Prefix of the log line for a failure. */
  logLabel: string;
}

/**
 * Removes streamers for a removal route, unpausing their rewards first.
 * @param req - Express request; the caller's current guild scopes the removal.
 * @param res - Express response; redirects to `/admin/streams`, with `?error=` for a missing or invalid id or a failure.
 * @param log - The route's logger.
 * @param removal - What to remove and how to report it.
 * @returns Resolves once the response has been sent.
 */
export async function handleStreamRemoval(req: Request, res: Response, log: ReturnType<typeof createLogger>, removal: StreamRemoval): Promise<void> {
  const { rawId, target, remove, errorCode, logLabel } = removal;
  if (!rawId) return redirectStreamsInvalid(res, 'missing_fields');
  const id = parsePositiveIntId(rawId);
  if (id === null) return redirectStreamsInvalid(res, 'invalid_id');

  try {
    const guildId = getCurrentGuildId(req);
    const ids = await listGuildStreamerIds(guildId, target(id));
    const removed = await withRewardsReleased(ids, () => remove(id, guildId, ids));
    if (!removed) return redirectStreamsInvalid(res, errorCode);
    afterStreamersRemoved();
  } catch (err) {
    return redirectStreamsFailure(res, log, logLabel, err, errorCode);
  }
  res.redirect('/admin/streams');
}
