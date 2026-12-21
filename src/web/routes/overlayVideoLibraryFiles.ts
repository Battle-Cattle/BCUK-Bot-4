import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { OVERLAY_FOLDER } from '../../shared/config';
import { createLogger } from '../../shared/logger';
import { safeResolve, realPathWithin } from '../../shared/pathUtils';
import { withInFlightVideoFile } from './overlayInFlightFiles';
import { errnoCode } from '../../shared/errnoCode';

// File operations for the public overlay video library (#907): copying a video between a
// streamer's folder and the library folder, both under OVERLAY_FOLDER, as a hard link where the
// filesystem allows it, and removing a library file. Each side owns its own link, so deleting one
// (fs.promises.rm) never affects the other.

const log = createLogger('OverlayVideoLibraryFiles');

/**
 * Subfolder of OVERLAY_FOLDER holding the library's own copies, `<OVERLAY_FOLDER>/library/`.
 * Can't collide with a streamer's folder: those are named by the streamer's numeric DB id.
 */
export const LIBRARY_FOLDER = 'library';

/** A stored overlay video: the OVERLAY_FOLDER subfolder it lives in and its filename. */
export interface OverlayVideoLocation {
  /** A streamer's folder (from {@link streamerFolder}) or {@link LIBRARY_FOLDER}. */
  folder: string;
  /** Stored filename, e.g. `<uuid>.webm`. */
  filename: string;
}

/**
 * Names a streamer's overlay video folder under OVERLAY_FOLDER.
 * @param streamerId - DB row ID of the streamer.
 * @returns The folder name: the id as a string.
 */
export function streamerFolder(streamerId: number): string {
  return String(streamerId);
}

/**
 * Checks a folder is one this module may read or write: a streamer's numeric folder or the
 * library folder. Anything else (`.incoming`, `..`, a nested path) is refused.
 * @param folder - Candidate OVERLAY_FOLDER subfolder.
 * @returns True if `folder` is a streamer folder or the library folder.
 */
function isVideoFolder(folder: string): boolean {
  return folder === LIBRARY_FOLDER || /^\d+$/.test(folder);
}

/**
 * Resolves OVERLAY_FOLDER subpath segments to a native path, refusing any that would leave
 * OVERLAY_FOLDER. `safeResolve` is the traversal guard; it works in POSIX paths, so the path used
 * for filesystem calls is built separately with the platform `path` (the same on Linux).
 * @param parts - A video folder, optionally followed by a filename.
 * @returns The native absolute path, or null if the folder isn't a video folder or the path
 *   escapes OVERLAY_FOLDER.
 */
function resolveInOverlayFolder(...parts: [string, ...string[]]): string | null {
  if (!isVideoFolder(parts[0])) return null;
  if (!safeResolve(OVERLAY_FOLDER, ...parts)) return null;
  if (parts.slice(1).some((p) => p !== path.basename(p))) return null; // filenames are one segment
  return path.resolve(OVERLAY_FOLDER, ...parts);
}

/**
 * Hard-links `source` to `dest`, falling back to a copy when the link can't be made (another
 * filesystem — `EXDEV` — or a filesystem/permission setup that refuses hard links). The copy
 * refuses to overwrite an existing `dest`.
 * @param source - Real path of the existing file.
 * @param dest - Path of the new file; must not exist.
 * @returns Resolves once `dest` exists with `source`'s contents.
 * @throws If both the link and the copy fail (the copy's error).
 */
async function linkOrCopy(source: string, dest: string): Promise<void> {
  try {
    await fs.promises.link(source, dest);
  } catch (err) {
    log.debug(`Hard link ${source} -> ${dest} failed (${errnoCode(err)}); copying instead`);
    await fs.promises.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
  }
}

/**
 * Names a new link or copy of a stored video: a new UUID, keeping the source's extension.
 * @param source - The existing video's folder and filename.
 * @returns The new filename.
 */
function newLinkedVideoFilename(source: OverlayVideoLocation): string {
  return `${randomUUID()}${path.extname(source.filename)}`;
}

/**
 * Gives a stored overlay video a second, independent name in another video folder: resolves and
 * checks the source, creates the destination folder, then hard-links the file under a new UUID
 * filename keeping its extension, or copies it where linking fails. Used for contributor → library
 * and library → streamer. Both the source and the destination folder are checked after following
 * symlinks, so a link under OVERLAY_FOLDER pointing outside it can't be read from or written to.
 * As with serving (`streamerFileServing.ts`), a folder swapped for a link between the check and
 * the write would still be followed; keeping OVERLAY_FOLDER writable only by the bot's user is
 * what closes that.
 * @param source - The existing video's folder and filename.
 * @param destFolder - Folder to put the new file in ({@link streamerFolder} or {@link LIBRARY_FOLDER}).
 * @param filename - Name for the new file; a new one from {@link newLinkedVideoFilename} by default.
 * @returns The new file's filename (inside `destFolder`), or null if the source is missing, either
 *   location isn't a video folder, or either one's real path is outside OVERLAY_FOLDER.
 * @throws Filesystem errors from creating the folder or the file.
 */
export async function linkVideoFile(
  source: OverlayVideoLocation,
  destFolder: string,
  filename = newLinkedVideoFilename(source),
): Promise<string | null> {
  const sourcePath = resolveInOverlayFolder(source.folder, source.filename);
  const destDir = resolveInOverlayFolder(destFolder);
  if (!sourcePath || !destDir) return null;
  const realSource = await realPathWithin(OVERLAY_FOLDER, sourcePath);
  if (!realSource) return null;

  await fs.promises.mkdir(destDir, { recursive: true });
  const realDestDir = await realPathWithin(OVERLAY_FOLDER, destDir);
  if (!realDestDir) return null;

  await linkOrCopy(realSource, path.join(realDestDir, filename));
  return filename;
}

/**
 * Measures a stored overlay video file, following the same folder checks as {@link linkVideoFile}.
 * A hard link reports the full size of the data it shares.
 * @param location - The file's folder and filename.
 * @returns The file's size in bytes, or null if it's missing, the folder isn't a video folder, or
 *   its real path is outside OVERLAY_FOLDER.
 * @throws Filesystem errors other than a missing file.
 */
export async function videoFileSize(location: OverlayVideoLocation): Promise<number | null> {
  const filePath = resolveInOverlayFolder(location.folder, location.filename);
  if (!filePath) return null;
  const realPath = await realPathWithin(OVERLAY_FOLDER, filePath);
  if (!realPath) return null;
  try {
    return (await fs.promises.stat(realPath)).size;
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Removes a stored overlay video file, logging instead of throwing (as `removeDeletedVideoFile`
 * does for a deleted video): a leftover file is harmless, a failed request over one isn't worth it.
 * The folder's real path must be inside OVERLAY_FOLDER, so a folder linked to somewhere outside
 * it can't be used to delete a file there. The directory entry itself is removed (`rm` doesn't
 * follow a final symlink), so a filename that is a link removes the link, never its target.
 * @param location - The file's folder and filename.
 * @returns Resolves once removal has been attempted; never rejects.
 */
export async function removeVideoFile(location: OverlayVideoLocation): Promise<void> {
  const filePath = resolveInOverlayFolder(location.folder, location.filename);
  if (!filePath) return;
  try {
    const realDir = await realPathWithin(OVERLAY_FOLDER, path.dirname(filePath));
    if (realDir) await fs.promises.rm(path.join(realDir, location.filename), { force: true });
  } catch (err) {
    log.error(`Failed to remove overlay video file ${filePath}:`, err);
  }
}

/**
 * Removes a library file, e.g. after an Admin removes its library entry.
 * @param filename - The library entry's stored filename.
 * @returns Resolves once removal has been attempted; never rejects.
 */
export async function removeLibraryVideoFile(filename: string): Promise<void> {
  await removeVideoFile({ folder: LIBRARY_FOLDER, filename });
}

/** What a {@link withLinkedVideoFile} DB step reports: whether it recorded the file, and its result. */
export interface LinkedVideoDbStepResult<T> {
  /** True if the step wrote the row that refers to the file; false leaves no row, so the file goes. */
  keepFile: boolean;
  /** The step's own result, handed back to the caller. */
  result: T;
}

/** Outcome of {@link withLinkedVideoFile}. */
export type LinkedVideoFileResult<T> =
  | { status: 'linked'; filename: string; keptFile: boolean; result: T }
  | { status: 'source_missing' };

/**
 * Creates the file first, then runs the DB step that records it, and removes the file again if
 * the step throws or reports it wrote no row, so a failure can't leave a row without its file,
 * nor (beyond a failed removal, which is logged) a file without its row. The step decides whether
 * the file stays in the same value it returns, so nothing can fail between the DB write and that
 * decision. The new file is marked in flight (`overlayInFlightFiles.ts`) from before it's created
 * until the DB step and any removal have settled, so the sweep of files no row refers to can't
 * remove it while the DB step is still running, however long that takes.
 * @param source - The existing video to link from.
 * @param destFolder - Folder for the new file.
 * @param dbStep - Records the new file, given its filename. It must only throw when it wrote no
 *   row (e.g. a rolled-back transaction); its rejection is rethrown after the file is removed.
 * @returns `linked` with the new filename, whether it was kept, and the DB step's result, or
 *   `source_missing` if {@link linkVideoFile} refused the source (the DB step isn't run).
 * @throws The DB step's error, or a filesystem error from creating the file.
 */
export async function withLinkedVideoFile<T>(
  source: OverlayVideoLocation,
  destFolder: string,
  dbStep: (filename: string) => Promise<LinkedVideoDbStepResult<T>>,
): Promise<LinkedVideoFileResult<T>> {
  const created = { folder: destFolder, filename: newLinkedVideoFilename(source) };
  return withInFlightVideoFile(created, async (): Promise<LinkedVideoFileResult<T>> => {
    const filename = await linkVideoFile(source, destFolder, created.filename);
    if (!filename) return { status: 'source_missing' };
    let step: LinkedVideoDbStepResult<T>;
    try {
      step = await dbStep(filename);
    } catch (err) {
      await removeVideoFile(created);
      throw err;
    }
    if (!step.keepFile) await removeVideoFile(created);
    return { status: 'linked', filename, keptFile: step.keepFile, result: step.result };
  });
}
