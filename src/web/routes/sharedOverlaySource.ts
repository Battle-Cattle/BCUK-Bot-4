import path from 'path';
import type { Response } from 'express';
import { Router } from 'express';
import { createLogger } from '../../shared/logger';
import {
  OVERLAY_FOLDER, OVERLAY_MAX_SSE_PER_CHANNEL, SHARED_OVERLAY_MAX_LATE_SECONDS,
} from '../../shared/config';
import { listEnabledSharedVideos } from '../../db';
import { renderView } from './viewHelpers';
import { sharedOverlayReportLimiter } from '../rateLimits';
import { parseReadinessReport, recordReadinessReport } from './sharedOverlayReadiness';
import { resolveSharedFile, sendStreamerFile } from './streamerFileServing';
import { broadcastToChannel } from './sseChannel';
import { createSseEventsHandler, createLoginValidator } from './sseEventsHandlers';
import { SHARED_FOLDER, SHARED_VIDEO_FILENAME_RE } from './sharedOverlayVideoFiles';
import { servePreloadVideo } from './sharedOverlayPreload';
import { lookUpSharedVideoEtag, sendSharedVideoFile } from './sharedVideoHttpCache';
import { isStreamerLive, noteLiveSent } from './sharedOverlayLiveState';
import { REPORT_NONCE_HEADER, isLiveReportNonce, issueReportNonce } from './sharedOverlayReportNonce';

// The shared video overlay (#917): a separate OBS browser source at /overlay/shared/:login that
// plays the same video on every connected streamer's stream, so it never queues behind
// channel-point videos. Mounted at /overlay/shared, ahead of overlaySource.ts.

const log = createLogger('SharedOverlaySource');
const router = Router();

const LOGIN_RE = /^[a-zA-Z0-9_]{1,25}$/;
// Words reserved for this router's own routes (and later admin paths) — not channel logins.
const RESERVED_LOGINS = new Set(['settings', 'videos']);
const isValidLogin = createLoginValidator(LOGIN_RE, RESERVED_LOGINS);

/** In-memory map of connected shared overlays, keyed by lowercase Twitch login. */
export const sharedConnections = new Map<string, Set<Response>>();

/** URL path a shared video is served from. */
const VIDEO_URL_PREFIX = '/overlay/shared/videos/';

/** One shared video as the overlay sees it. */
interface SharedOverlayVideoEntry {
  id: number;
  name: string;
  /** URL path the video is served from. */
  url: string;
  /** Lowercase hex SHA-256 of the stored file, or null when the server doesn't know it yet. */
  sha256: string | null;
  /** Byte size of the stored file, or null when unknown. */
  size: number | null;
}

/**
 * URL path a shared video is served from.
 * @param filename - Stored filename of the video.
 * @returns The URL path overlays load the video from.
 */
export function sharedVideoUrl(filename: string): string {
  return VIDEO_URL_PREFIX + encodeURIComponent(filename);
}

/**
 * Lists the enabled shared videos in the shape sent to overlays.
 * @returns Enabled videos, newest first.
 */
export async function getSharedVideoEntries(): Promise<SharedOverlayVideoEntry[]> {
  const videos = await listEnabledSharedVideos();
  return videos.map((v) => ({
    id: v.id,
    name: v.name,
    url: sharedVideoUrl(v.filename),
    sha256: v.content_sha256,
    size: v.size_bytes,
  }));
}

/**
 * Overlays whose `init` frame has been written. Until then an overlay doesn't know the server's
 * clock offset or the late-start limit, so it must not be sent a playback time it would misjudge.
 */
const initialised = new WeakSet<Response>();

/**
 * Sends a payload to every connected shared overlay that has received its `init` frame.
 * @param payload - JSON-serialisable message for the overlays.
 * @returns How many overlays were still connected after the send (including any still waiting for `init`).
 */
export function broadcastSharedEvent(payload: unknown): number {
  let reached = 0;
  for (const login of [...sharedConnections.keys()]) {
    reached += broadcastToChannel(sharedConnections, login, payload, (res) => initialised.has(res)) ?? 0;
  }
  return reached;
}

/** Tail of the list-broadcast chain, so each broadcast starts only after the previous one has finished. */
let listBroadcastQueue: Promise<unknown> = Promise.resolve();

/**
 * Sends the current enabled video list to every connected shared overlay, so they catch up after a
 * Manager adds, removes, enables or disables a video without a restart. Broadcasts run one at a
 * time, each reading the list only once the previous send is done, so two overlapping changes
 * cannot leave overlays holding a stale list because an earlier read finished last.
 * @returns How many overlays were still connected after the send; rejects if this broadcast's
 *   list lookup fails (the next broadcast still runs).
 */
export function broadcastSharedVideoList(): Promise<number> {
  const sent = listBroadcastQueue.then(async () => broadcastSharedEvent({ type: 'videos', videos: await getSharedVideoEntries() }));
  listBroadcastQueue = sent.catch(() => undefined);
  return sent;
}

/**
 * Tells every connected shared overlay to play a video at a server time.
 * @param url - URL path of the video.
 * @param playAt - Server epoch milliseconds to start playing at.
 * @returns How many overlays were reached.
 */
export function pushSharedPlay(url: string, playAt: number): number {
  return broadcastSharedEvent({ type: 'play', video: url, playAt });
}

/**
 * Counts connected shared overlays (for the admin page).
 * @returns Total open shared overlay connections.
 */
export function getSharedOverlayConnectionCount(): number {
  let total = 0;
  for (const clients of sharedConnections.values()) total += clients.size;
  return total;
}

/**
 * Sends a newly connected overlay its server time (for the clock offset), the late-start limit,
 * the enabled video list, whether its streamer is live, and the nonce its readiness reports must
 * carry (#1052). On a failed list lookup the connection is closed so the overlay's
 * reconnect backoff retries, rather than leaving it without a list.
 * @param res - The overlay's SSE response.
 * @param login - Lowercase Twitch login the overlay is connected for, to tell it whether they are live.
 */
async function sendInit(res: Response, login: string): Promise<void> {
  try {
    const videos = await getSharedVideoEntries();
    const live = isStreamerLive(login);
    const init = {
      type: 'init', serverTime: Date.now(), maxLateMs: SHARED_OVERLAY_MAX_LATE_SECONDS * 1000, videos, live,
      reportNonce: issueReportNonce(res),
    };
    if (!res.writableEnded) {
      noteLiveSent(login, live);
      res.write(`data: ${JSON.stringify(init)}\n\n`);
      initialised.add(res);
    }
  } catch (err) {
    log.error('Failed to send shared overlay init:', err);
    res.end();
  }
}

/**
 * GET /overlay/shared/videos/:filename — serves a shared video from the shared folder (no auth;
 * filenames are unguessable and never reused). Range requests work via `sendFile`. With
 * `?preload=1` the same file is served through the shared preload speed limit instead (background
 * syncs); trigger fallbacks and Manager pushes use this route without it, at full speed. A video
 * with a recorded digest carries its strong ETag and `Cache-Control` (see `sharedVideoHttpCache`).
 * @param req - Express request; reads the `filename` route param.
 * @param res - Express response; sends the file, or 400 for a malformed name / 404 if missing.
 */
router.get('/videos/:filename', async (req, res) => {
  if (req.query.preload === '1') { await servePreloadVideo(req, res); return; }
  // POSIX join, like safeResolve (which the file helpers use on it) and the bot's Linux target.
  const folder = path.posix.join(OVERLAY_FOLDER, SHARED_FOLDER);
  const file = await resolveSharedFile(res, folder, req.params.filename, SHARED_VIDEO_FILENAME_RE);
  if (!file) return;
  // A video with a recorded digest gets a strong ETag and `Cache-Control: immutable`; one without
  // (not yet back-filled) is sent as before, with `sendFile`'s own weak ETag.
  const etag = await lookUpSharedVideoEtag(req.params.filename);
  if (etag === null) sendStreamerFile(res, file.realPath);
  else sendSharedVideoFile(req, res, file.realPath, etag);
});

/**
 * GET /overlay/shared/:login — renders the shared overlay browser source page.
 * @param req - Express request; reads the `login` route param.
 * @param res - Express response; renders `sharedOverlaySource`, or falls through via `next()`
 *   for a malformed or reserved login.
 */
router.get('/:login', (req, res, next) => {
  const login = isValidLogin(req.params.login);
  if (login === null) { next(); return; }
  renderView(res, 'sharedOverlaySource', { login });
});

/**
 * POST /overlay/shared/:login/report — an overlay reports which shared videos it has stored and its
 * current download, for the admin page's readiness stats. No login (OBS can't log in), so it is
 * rate-limited per overlay, accepts only ids on the current list, and only with the nonce an open
 * shared overlay connection for that login was sent in its `init` frame, so nobody else can fake
 * an overlay's readiness (#1052). An overlay page loaded before the nonce existed has no script
 * to send one (reconnecting doesn't reload it), so its reports are refused until its OBS browser
 * source is refreshed. The stats are self-reported and only drive what the admin
 * page shows, never what plays.
 * @param req - Express request; JSON body `{ stored: number[], downloading: {id, percent} | null }`
 *   and the connection's nonce in the `X-Shared-Overlay-Nonce` header.
 * @param res - 204 when recorded; 404 for a malformed login or one with no connected overlay; 403
 *   for a missing nonce or one not held by an open connection for that login; 400 for a malformed
 *   report or an id not on the list; 500 if the list can't be read.
 */
router.post('/:login/report', sharedOverlayReportLimiter, async (req, res) => {
  const login = isValidLogin(String(req.params.login));
  const connections = login === null ? undefined : sharedConnections.get(login);
  if (login === null || !connections?.size) { res.status(404).end(); return; }
  const nonce = req.get(REPORT_NONCE_HEADER);
  if (!isLiveReportNonce(nonce, connections)) { res.status(403).end(); return; }
  try {
    const validIds = new Set((await getSharedVideoEntries()).map((v) => v.id));
    // Check again: the connection may have closed while the list was read.
    if (!isLiveReportNonce(nonce, sharedConnections.get(login))) { res.status(403).end(); return; }
    const report = parseReadinessReport(req.body, validIds);
    if (!report) { res.status(400).end(); return; }
    recordReadinessReport(login, report);
    res.status(204).end();
  } catch (err) {
    log.error('Failed to record shared overlay report:', err);
    res.status(500).end();
  }
});

/**
 * GET /overlay/shared/:login/events — SSE stream for a shared overlay. Sends `init` on connect,
 * then whatever {@link broadcastSharedEvent} pushes. Unauthenticated overlay pool and per-channel
 * limit, like the reward-video overlay.
 */
router.get('/:login/events', createSseEventsHandler({
  connections: sharedConnections,
  isValidLogin,
  maxPerChannel: OVERLAY_MAX_SSE_PER_CHANNEL,
  onConnected: sendInit,
}));

export default router;
