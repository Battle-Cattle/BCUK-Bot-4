import type { Response } from 'express';
import { errnoCode } from '../../shared/errnoCode';

/** Longest display name kept for an uploaded video. */
const MAX_NAME_LENGTH = 100;

/**
 * Trims a submitted display name and caps its length.
 * @param value - Raw `name` form field, of any type.
 * @returns The name, or `''` when missing, blank or not a string.
 */
export function cleanDisplayName(value: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, MAX_NAME_LENGTH) : '';
}

/**
 * The display name of an upload: the submitted one, else the file's own name.
 * @param submitted - Raw `name` form field, of any type.
 * @param originalName - Filename the browser sent with the file.
 * @returns The cleaned name.
 */
export function uploadDisplayName(submitted: unknown, originalName: string): string {
  return cleanDisplayName(submitted) || cleanDisplayName(originalName);
}

/**
 * Redirects an upload failure to `?error=<code>` when its code is one the page reports.
 * @param res - Express response to redirect.
 * @param basePath - Settings page to redirect to.
 * @param err - Whatever the upload threw.
 * @param codes - Codes this upload flow reports as themselves.
 * @returns True when it redirected; false when the caller still has to handle `err`.
 */
export function redirectKnownUploadError(res: Response, basePath: string, err: unknown, codes: ReadonlySet<string>): boolean {
  const code = errnoCode(err);
  if (!code || !codes.has(code)) return false;
  res.redirect(`${basePath}?error=${code}`);
  return true;
}
