import type { Request, Response } from 'express';
import { getSharedVideoDigest } from '../../db';
import { createLogger } from '../../shared/logger';
import { replySendFailure } from './streamerFileServing';

// HTTP validators for the shared overlay's video routes (#1159). The ETag is the video's recorded
// SHA-256 as a strong, quoted validator, so a cached copy is revalidated against the content
// rather than a name or size. It is only as true as the recorded digest: a file changed on disk
// outside the app keeps its old ETag until its stored hash is reset (#1160).

const log = createLogger('SharedVideoHttpCache');

/**
 * Sent on success responses of a video with a known digest. `immutable` is fair because stored
 * shared videos have `<uuid>.webm` names that are never reused and never rewritten by the app
 * (`shared_overlay_video.filename`, DATABASE-SCHEMA.md). The day-long lifetime, instead of a year,
 * bounds the damage of a file replaced in place outside the app: a cheap 304 revalidates it daily.
 */
export const SHARED_VIDEO_CACHE_CONTROL = 'public, max-age=86400, immutable';

/**
 * Looks up the strong ETag for a shared video file.
 * @param filename - Stored file name of the shared video.
 * @returns The quoted SHA-256 ETag, or null when no digest is recorded (a legacy row not yet
 *   back-filled) or the lookup failed: this unauthenticated route serves the file without
 *   validators rather than failing during a database outage.
 */
export async function lookUpSharedVideoEtag(filename: string): Promise<string | null> {
  try {
    const digest = await getSharedVideoDigest(filename);
    return digest === null ? null : `"${digest}"`;
  } catch (err) {
    log.warn('Shared video digest lookup failed; serving without an ETag:', err);
    return null;
  }
}

/**
 * Whether an `If-None-Match` header matches an ETag (weak comparison: a `W/` prefix is ignored).
 * @param header - The request header value, if any.
 * @param etag - The quoted ETag of the file.
 * @returns True when the header is `*` or lists the ETag.
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const value = header.trim();
  if (value === '*') return true;
  return value.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

/**
 * Whether the `Range` header may be honoured given `If-Range`, which is compared strongly: only
 * the exact ETag keeps the range. A weak or malformed validator, a date (no `Last-Modified` is
 * promised) or another ETag means the client's copy is stale, so the whole file is sent instead.
 * @param header - The `If-Range` request header value, if any.
 * @param etag - The quoted ETag of the file.
 * @returns True when there is no `If-Range` or it is exactly the ETag.
 */
export function ifRangeAllowsRange(header: string | undefined, etag: string): boolean {
  return header === undefined || header.trim() === etag;
}

/**
 * Sends a shared video through `res.sendFile` with the ETag and `Cache-Control` already set, so
 * Express's `send` keeps them and answers `If-None-Match` with a 304 from them. A stale `If-Range`
 * drops the `Range` first (`send` would compare it as a substring, accepting a weak validator).
 * A file removed since it was resolved ends in a 404 that carries neither header.
 * @param req - Express request; its `Range` is dropped when `If-Range` doesn't match.
 * @param res - Express response to send the file on.
 * @param realPath - The file's real path, from `resolveSharedFile`.
 * @param etag - The quoted ETag of the file.
 */
export function sendSharedVideoFile(req: Request, res: Response, realPath: string, etag: string): void {
  if (!ifRangeAllowsRange(req.get('If-Range'), etag)) delete req.headers.range;
  res.set({ ETag: etag, 'Cache-Control': SHARED_VIDEO_CACHE_CONTROL });
  res.sendFile(realPath, (err) => {
    if (err && !res.headersSent) {
      res.removeHeader('ETag');
      res.removeHeader('Cache-Control');
      replySendFailure(res, err);
    }
  });
}
