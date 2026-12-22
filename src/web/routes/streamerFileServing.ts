// Serves a file a streamer uploaded (overlay videos, alert assets) from `<folder>/<streamerId>/<filename>`,
// with the path checks both unauthenticated file routes share. Used by overlaySource.ts and
// alertsOverlaySource.ts; resolveSharedFile does the same for a folder not split per streamer
// (the overlay video library previews in overlayAdmin.ts).
import type { Response } from 'express';
import { safeResolve, realPathWithin } from '../../shared/pathUtils';

/** A validated, symlink-resolved file ready for {@link sendStreamerFile}. */
export interface ResolvedStreamerFile {
  /** Real path of the file, inside the folder. */
  realPath: string;
  /** The filename's match against the route's filename pattern (for its captured extension). */
  match: RegExpExecArray;
}

/** The `:streamerId`/`:filename` route params of a streamer file route. */
export interface StreamerFileParams {
  /** The streamer's DB id, as the raw route param. */
  streamerId: string;
  /** The requested file's name, as the raw route param. */
  filename: string;
}

/**
 * Validates a streamer file request and resolves it to a real path inside `folder`, replying
 * itself when it can't: 400 for a non-numeric `streamerId`, a filename not matching
 * `filenamePattern` or a lexically unsafe path; 404 when the file doesn't exist or its real path
 * (following symlinks) is outside `folder`.
 * @param res - Express response; only used to reply 400/404.
 * @param folder - Base folder holding one subfolder per streamer id.
 * @param params - The raw `streamerId` and `filename` route params.
 * @param filenamePattern - Allowed filenames; its first capture group should be the extension.
 * @returns The resolved file, or null once a 400/404 has been sent.
 */
export async function resolveStreamerFile(
  res: Response,
  folder: string,
  params: StreamerFileParams,
  filenamePattern: RegExp,
): Promise<ResolvedStreamerFile | null> {
  if (!/^\d+$/.test(params.streamerId)) {
    res.status(400).end();
    return null;
  }
  return resolveFolderFile(res, folder, [params.streamerId], params.filename, filenamePattern);
}

/**
 * Resolves a file directly inside a folder that isn't split per streamer (e.g. the overlay
 * video library), with the same checks and replies as {@link resolveStreamerFile}: 400 for a
 * filename not matching `filenamePattern` or a lexically unsafe path, 404 when the file doesn't
 * exist or its real path is outside `folder`.
 * @param res - Express response; only used to reply 400/404.
 * @param folder - Folder holding the files.
 * @param filename - The raw `filename` route param.
 * @param filenamePattern - Allowed filenames; its first capture group should be the extension.
 * @returns The resolved file, or null once a 400/404 has been sent.
 */
export async function resolveSharedFile(
  res: Response,
  folder: string,
  filename: string,
  filenamePattern: RegExp,
): Promise<ResolvedStreamerFile | null> {
  return resolveFolderFile(res, folder, [], filename, filenamePattern);
}

/**
 * Shared body of {@link resolveStreamerFile} and {@link resolveSharedFile}: checks `filename`
 * against `filenamePattern`, resolves `folder/...subfolders/filename` lexically, then follows
 * symlinks and re-checks containment.
 * @param res - Express response; only used to reply 400/404.
 * @param folder - Base folder the file must stay inside.
 * @param subfolders - Already-validated path segments between `folder` and the file.
 * @param filename - The raw `filename` route param.
 * @param filenamePattern - Allowed filenames; its first capture group should be the extension.
 * @returns The resolved file, or null once a 400/404 has been sent.
 */
async function resolveFolderFile(
  res: Response,
  folder: string,
  subfolders: string[],
  filename: string,
  filenamePattern: RegExp,
): Promise<ResolvedStreamerFile | null> {
  const match = filenamePattern.exec(filename);
  const resolved = match ? safeResolve(folder, ...subfolders, filename) : null;
  if (!match || !resolved) {
    res.status(400).end();
    return null;
  }

  // safeResolve is purely lexical; also follow symlinks and re-check containment, since
  // sendFile would follow a link under the folder that points outside it. Not atomic with the
  // open inside sendFile: a path component swapped for a link in between would still be
  // followed. Closing that needs fd-based serving (losing sendFile's Range/ETag handling, which
  // videos rely on), and exploiting it needs write access to the folder — which already allows
  // replacing the served files. Keeping the folder writable only by the bot's user (README,
  // "Deployment") is what actually closes it. `uploadFolderPermissions.ts` checks part of that at
  // startup: it warns the owner when an upload folder itself is group- or world-writable or owned
  // by another user (not its parent directories or subfolders).
  const realPath = await realPathWithin(folder, resolved).catch(() => null);
  if (!realPath) {
    res.status(404).end();
    return null;
  }
  return { realPath, match };
}

/**
 * Replies to a failed `res.sendFile`, without the validator, caching and range headers that
 * described the file. `send` reports an unsatisfiable `Range` (416) and a failed
 * precondition (412) as errors, so those keep their status and headers (a 416's `Content-Range`);
 * anything else, such as a file removed since it was resolved, is a 404. Call only while headers
 * are unsent.
 * @param res - Express response to reply on.
 * @param err - The error `sendFile` passed its callback.
 */
export function replySendFailure(res: Response, err: Error): void {
  const { status, headers } = err as Error & { status?: number; headers?: Record<string, string> };
  for (const name of ['ETag', 'Cache-Control', 'Last-Modified', 'Content-Range']) res.removeHeader(name);
  if (status !== 412 && status !== 416) {
    res.status(404).end();
    return;
  }
  if (headers) res.set(headers);
  res.status(status).end();
}

/**
 * Sends a file resolved by {@link resolveStreamerFile}. A TOCTOU race is possible: the file can be
 * removed (e.g. by a concurrent delete) between the realpath check and sendFile() reading it.
 * Passing a callback stops Express from falling through to the default error handler (a 500)
 * for that race — this replies through {@link replySendFailure}, as long as headers haven't
 * already gone out.
 * @param res - Express response to send the file on.
 * @param realPath - The file's real path, from {@link resolveStreamerFile}.
 */
export function sendStreamerFile(res: Response, realPath: string): void {
  res.sendFile(realPath, (err) => {
    if (err && !res.headersSent) {
      replySendFailure(res, err);
    }
  });
}
