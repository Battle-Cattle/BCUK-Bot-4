import mysql from 'mysql2/promise';
import { getPool, withTransactionOrNotFound } from './pool';
import { buildInClausePlaceholders } from './utils';

/** One video in the shared overlay list. */
export interface SharedOverlayVideo {
  id: number;
  name: string;
  filename: string;
  /** Lowercase hex SHA-256 of the stored WebM; null for a video recorded before #1158 (unknown). */
  content_sha256: string | null;
  /**
   * Byte size of the stored WebM; null when unknown. `INT UNSIGNED`, not BIGINT, so mysql2 returns a
   * number and the BIGINT-as-string rule doesn't apply.
   */
  size_bytes: number | null;
  /** Discord snowflake of the uploader; null once that user row is gone. */
  uploaded_by: string | null;
  enabled: boolean;
  created_at: Date;
}

/** A shared video with its uploader's Twitch login, for the admin list. */
export interface SharedOverlayVideoWithUploader extends SharedOverlayVideo {
  /** Twitch login of the uploader; null when unknown or they have none. */
  uploader_login: string | null;
}

/**
 * Maps a DB row to a {@link SharedOverlayVideo}.
 * @param r - Row from `shared_overlay_video`.
 * @returns The typed video.
 */
function toVideo(r: mysql.RowDataPacket): SharedOverlayVideo {
  return {
    id: r.id,
    name: r.name,
    filename: r.filename,
    content_sha256: r.content_sha256 ?? null,
    size_bytes: r.size_bytes ?? null,
    uploaded_by: r.uploaded_by ?? null,
    enabled: Boolean(r.enabled),
    created_at: r.created_at,
  };
}

/**
 * Lists every shared video, newest first, with the uploader's Twitch login (admin view).
 * @returns All shared videos, enabled or not.
 */
export async function listSharedVideos(): Promise<SharedOverlayVideoWithUploader[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT v.id, v.name, v.filename, v.content_sha256, v.size_bytes, v.uploaded_by, v.enabled, v.created_at,
            u.twitch_name AS uploader_login
     FROM shared_overlay_video v
     LEFT JOIN \`user\` u ON u.discord_id = v.uploaded_by
     ORDER BY v.created_at DESC, v.id DESC`,
  );
  return rows.map((r) => ({ ...toVideo(r), uploader_login: r.uploader_login ?? null }));
}

/**
 * Lists the enabled shared videos, newest first (overlay and Stream Deck list).
 * @returns Enabled shared videos only.
 */
export async function listEnabledSharedVideos(): Promise<SharedOverlayVideo[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT id, name, filename, content_sha256, size_bytes, uploaded_by, enabled, created_at
     FROM shared_overlay_video WHERE enabled = TRUE
     ORDER BY created_at DESC, id DESC`,
  );
  return rows.map(toVideo);
}

/**
 * Fetches one shared video.
 * @param id - Primary key of the `shared_overlay_video` row.
 * @returns The video, or null if it doesn't exist.
 */
export async function getSharedVideo(id: number): Promise<SharedOverlayVideo | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT id, name, filename, content_sha256, size_bytes, uploaded_by, enabled, created_at
     FROM shared_overlay_video WHERE id = ?`,
    [id],
  );
  return rows[0] ? toVideo(rows[0]) : null;
}

/**
 * Picks out which of the given filenames have a `shared_overlay_video` row, for the sweep of
 * shared-folder files no row refers to (`overlayOrphanSweep.ts`).
 * @param filenames - Stored filenames found in the shared folder; must not be empty.
 * @returns The filenames, as stored in the rows, that have a row.
 */
export async function getRecordedSharedVideoFilenames(filenames: string[]): Promise<Set<string>> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT filename FROM shared_overlay_video WHERE filename IN (${buildInClausePlaceholders(filenames.length)})`,
    filenames,
  );
  return new Set(rows.map((r) => r.filename as string));
}

/** What a stored shared video's file holds: both come from the same final WebM on disk. */
export interface SharedVideoContent {
  /** Lowercase hex SHA-256 of the file. */
  sha256: string;
  /** Size of the file in bytes; must fit `INT UNSIGNED` (at most 4294967295). */
  size: number;
}

/**
 * Adds a shared video. The caller creates the file at `filename` (new for every upload) and
 * digests it first.
 * @param name - Display name.
 * @param filename - Unique stored filename inside the shared folder.
 * @param uploadedBy - Discord snowflake of the uploader, or null.
 * @param content - SHA-256 and byte size of the stored file.
 * @returns The new row's id.
 */
export async function addSharedVideo(
  name: string,
  filename: string,
  uploadedBy: string | null,
  content: SharedVideoContent,
): Promise<number> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `INSERT INTO shared_overlay_video (name, filename, content_sha256, size_bytes, uploaded_by) VALUES (?, ?, ?, ?, ?)`,
    [name, filename, content.sha256, content.size, uploadedBy],
  );
  return result.insertId;
}

/** A shared video whose hash and size were never recorded, as the back-fill reads it. */
export interface SharedVideoWithoutDigest {
  id: number;
  /** Stored filename inside the shared folder. */
  filename: string;
  /** Size already recorded for the row (without a hash), or null. */
  size_bytes: number | null;
}

/**
 * Lists the shared videos with no recorded hash, oldest first, for the back-fill (#1160).
 * @returns The rows whose `content_sha256` is NULL.
 */
export async function listSharedVideosWithoutDigest(): Promise<SharedVideoWithoutDigest[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT id, filename, size_bytes FROM shared_overlay_video WHERE content_sha256 IS NULL ORDER BY id`,
  );
  return rows.map((r) => ({ id: r.id, filename: r.filename, size_bytes: r.size_bytes ?? null }));
}

/**
 * Records a shared video's hash and size only while it has none, so a row filled meanwhile (or
 * removed) is left alone and a second back-fill run changes nothing.
 * @param id - Primary key of the row.
 * @param content - SHA-256 and byte size of the row's stored file.
 * @returns True if the row was still unhashed and is now filled; false if it was filled or removed meanwhile.
 */
export async function setSharedVideoDigestIfMissing(id: number, content: SharedVideoContent): Promise<boolean> {
  // affectedRows counts matched rows here (the pool sets FOUND_ROWS), and the WHERE only matches an unhashed row.
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE shared_overlay_video SET content_sha256 = ?, size_bytes = ? WHERE id = ? AND content_sha256 IS NULL`,
    [content.sha256, content.size, id],
  );
  return result.affectedRows > 0;
}

/**
 * Renames a shared video.
 * @param id - Primary key of the row.
 * @param name - New display name.
 * @returns True if the video exists, false if not found.
 */
export async function renameSharedVideo(id: number, name: string): Promise<boolean> {
  // MySQL reports affectedRows = matched rows here (the pool sets FOUND_ROWS), so an unchanged name still counts.
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE shared_overlay_video SET name = ? WHERE id = ?`,
    [name, id],
  );
  return result.affectedRows > 0;
}

/**
 * Enables or disables a shared video.
 * @param id - Primary key of the row.
 * @param enabled - New enabled flag.
 * @returns True if the video exists, false if not found.
 */
export async function setSharedVideoEnabled(id: number, enabled: boolean): Promise<boolean> {
  const [result] = await getPool().execute<mysql.ResultSetHeader>(
    `UPDATE shared_overlay_video SET enabled = ? WHERE id = ?`,
    [enabled, id],
  );
  return result.affectedRows > 0;
}

/**
 * Looks up a shared video's recorded content digest by its file name (the shared video route's
 * ETag). Ignores `enabled`: a disabled video is still served.
 * @param filename - Stored file name (`<uuid>.webm`; unique).
 * @returns Lowercase hex SHA-256 of the file, or null when there is no such row or its digest is
 *   not recorded yet.
 */
export async function getSharedVideoDigestByFilename(filename: string): Promise<string | null> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    `SELECT content_sha256 FROM shared_overlay_video WHERE filename = ?`,
    [filename],
  );
  return (rows[0]?.content_sha256 as string | null | undefined) ?? null;
}

/**
 * Removes a shared video.
 * @param id - Primary key of the row.
 * @returns The removed row's filename (for disk cleanup), or null if it didn't exist.
 */
export async function removeSharedVideo(id: number): Promise<string | null> {
  return withTransactionOrNotFound(async (conn, notFound) => {
    const [rows] = await conn.execute<mysql.RowDataPacket[]>(
      `SELECT filename FROM shared_overlay_video WHERE id = ? FOR UPDATE`,
      [id],
    );
    const row = rows[0];
    if (!row) return notFound();
    await conn.execute(`DELETE FROM shared_overlay_video WHERE id = ?`, [id]);
    return row.filename as string;
  });
}
