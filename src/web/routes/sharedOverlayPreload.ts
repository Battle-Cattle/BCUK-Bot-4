import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream';
import type { Request, Response } from 'express';
import { OVERLAY_FOLDER, SHARED_OVERLAY_PRELOAD_KB_PER_SECOND } from '../../shared/config';
import { createLogger } from '../../shared/logger';
import { resolveSharedFile } from './streamerFileServing';
import { createByteBudget, createThrottle } from './sharedOverlayPreloadThrottle';
import { SHARED_FOLDER, SHARED_VIDEO_FILENAME_RE } from './sharedOverlayVideoFiles';
import { lookUpSharedVideoEtag, ifNoneMatchMatches, ifRangeAllowsRange, SHARED_VIDEO_CACHE_CONTROL } from './sharedVideoHttpCache';
import { createSseConnectionPool, releasePoolSlot, tryReservePoolSlot } from './sseConnectionPool';

// The speed-limited variant of the shared video route, `?preload=1` (#917): same files and Range
// support, but every response shares one byte budget. Trigger fallbacks and Manager pushes use the
// normal route at full speed.

const log = createLogger('SharedOverlayPreload');

/** The one budget all preload responses draw from. */
export const preloadBudget = createByteBudget(SHARED_OVERLAY_PRELOAD_KB_PER_SECOND * 1024);

/**
 * Open preload responses allowed at once, per client IP and in total (#1006). The budget above
 * hands out slices to waiting responses in turn, so without a cap one client holding many
 * downloads open would take most of it from the real overlays. An overlay downloads one range at
 * a time (one syncing page per browser), so two per IP leaves room for a second OBS on the same
 * network. A refused request gets 429, and the overlay retries that video later.
 */
const PRELOAD_MAX_PER_IP = 2;
const PRELOAD_MAX_TOTAL = 50;
const preloadSlots = createSseConnectionPool(PRELOAD_MAX_TOTAL, PRELOAD_MAX_PER_IP);
const PRELOAD_RETRY_AFTER_SECONDS = 10;

/**
 * Claims a preload slot for the request's IP, released once when the response closes (finished,
 * refused or the client gone). Sends 429 with `Retry-After` when no slot is free.
 * @param req - Express request; its client IP keys the per-IP limit.
 * @param res - Express response; gets the 429, or the close listener that frees the slot.
 * @returns True when a slot was claimed, false after sending the 429.
 */
function claimPreloadSlot(req: Request, res: Response): boolean {
  const ip = tryReservePoolSlot(preloadSlots, req);
  if (ip === null) {
    res.status(429).set('Retry-After', String(PRELOAD_RETRY_AFTER_SECONDS)).end();
    return false;
  }
  res.once('close', () => { releasePoolSlot(preloadSlots, ip); });
  return true;
}

/**
 * Open preload responses right now. Exported for tests only.
 * @returns How many preload slots are held in total.
 * @internal
 */
export function openPreloadCount(): number {
  return preloadSlots.count;
}

/**
 * Reads a single `bytes=` range of a file.
 * @param header - The `Range` request header, if any.
 * @param size - File size in bytes.
 * @returns The inclusive byte range to send; `null` for no range header (send it all); `'invalid'`
 *   for a malformed or unsatisfiable range, or one with several parts.
 */
export function parseByteRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  let start: number;
  let end: number;
  if (match[1] === '') { // a suffix range: the last N bytes
    start = Math.max(0, size - Number(match[2]));
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  return start > end || start >= size ? 'invalid' : { start, end };
}

/**
 * Serves a shared video through the preload budget, honouring a single `Range`. A client that
 * disconnects stops the file read and gives up its wait for tokens. Each response holds one of
 * the limited preload slots until it closes (see {@link claimPreloadSlot}).
 * @param req - Express request; reads the `filename` route param and the `Range` header.
 * @param res - Express response; sends 200 or 206 with the (throttled) bytes, 304 when `If-None-Match`
 *   matches the video's strong ETag, 416 for a bad range,
 *   429 when the client IP (or the server) has too many preloads open, or the 400/404
 *   `resolveSharedFile` sends for a bad or missing file.
 * @returns Resolves once the response has been started (or refused).
 */
export async function servePreloadVideo(req: Request, res: Response): Promise<void> {
  if (!claimPreloadSlot(req, res)) return;
  // POSIX join, like safeResolve (which resolveSharedFile uses on it) and the bot's Linux target.
  const folder = path.posix.join(OVERLAY_FOLDER, SHARED_FOLDER);
  const file = await resolveSharedFile(res, folder, String(req.params.filename), SHARED_VIDEO_FILENAME_RE);
  if (!file) return;
  let size: number;
  try {
    size = (await fs.promises.stat(file.realPath)).size;
  } catch {
    res.status(404).end();
    return;
  }
  await respondToPreload(req, res, file.realPath, size);
}

/**
 * Answers a preload request for a file that exists: 304 when the client's copy is current, 416
 * for a bad range, else the (range of the) file, with the video's strong ETag and `Cache-Control`
 * when its digest is recorded.
 * @param req - Express request; reads the `filename` param and the `Range`, `If-Range` and
 *   `If-None-Match` headers.
 * @param res - Express response to answer on.
 * @param realPath - The file's real path.
 * @param size - File size in bytes.
 */
async function respondToPreload(req: Request, res: Response, realPath: string, size: number): Promise<void> {
  const etag = await lookUpSharedVideoEtag(String(req.params.filename));
  // The client may have gone while the digest was looked up: its slot is already released, and a
  // pipeline into a destroyed response would leave the file open.
  if (res.destroyed || res.writableEnded) return;
  if (etag !== null) {
    res.set({ ETag: etag, 'Cache-Control': SHARED_VIDEO_CACHE_CONTROL });
    // Even with a `Range`: the client's copy is what it asked about. `end()` closes the response,
    // which frees the slot like every other path.
    if (ifNoneMatchMatches(req.get('If-None-Match'), etag)) { res.status(304).end(); return; }
  }
  // A stale `If-Range` means the whole file, so a range that suited the old copy is not an error.
  const rangeHeader = etag === null || ifRangeAllowsRange(req.get('If-Range'), etag) ? req.headers.range : undefined;
  const range = parseByteRange(rangeHeader, size);
  if (range === 'invalid') {
    res.removeHeader('ETag');
    res.removeHeader('Cache-Control');
    res.status(416).set('Content-Range', `bytes */${size}`).end();
    return;
  }
  sendPreloadBody(res, realPath, size, range);
}

/**
 * Streams a file, or one range of it, through the preload budget.
 * @param res - Express response; gets 206 for a range, else 200, and the throttled bytes.
 * @param realPath - The file's real path.
 * @param size - File size in bytes.
 * @param range - The inclusive byte range to send, or null for the whole file.
 */
function sendPreloadBody(res: Response, realPath: string, size: number, range: { start: number; end: number } | null): void {
  const { start, end } = range ?? { start: 0, end: size - 1 };
  res.status(range ? 206 : 200);
  res.set({ 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': String(end - start + 1) });
  if (range) res.set('Content-Range', `bytes ${start}-${end}/${size}`);
  if (size === 0) { res.end(); return; }
  pipeline(fs.createReadStream(realPath, { start, end }), createThrottle(preloadBudget), res, (err) => {
    // A client going away mid-response is normal (OBS closing); anything else is worth a line.
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log.warn('Preload response failed:', err);
  });
}
