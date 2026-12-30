// Ends a companion event stream once its API key stops working. Authentication only checks a key when
// the stream connects, and the hourly upkeep that renews connected keys can fail (#1707).
import type { Response } from 'express';
import { findCompanionKeyByHash } from '../db';
import { createLogger } from '../shared/logger';
import { chainConnectionCleanup } from './routes/sseChannel';
import { withTimeout } from '../shared/withTimeout';

const log = createLogger('CompanionEvents');

/** Longest gap between two checks, so a key that stopped working without its streams being closed is noticed. */
const RECHECK_MS = 60 * 60 * 1000;

/** How soon a failed check is tried again, while the key is known not to have expired yet. */
const RETRY_MS = 60 * 1000;

/** A lookup that takes longer than this counts as failed, so a stalled one can't hold a stream open. */
const LOOKUP_TIMEOUT_MS = 10 * 1000;

/**
 * Checks an open stream's key now, and again when it is due to expire (at least hourly), until the
 * stream is torn down. A key that is revoked, replaced, expired or no longer holds `companion.events` ends
 * the stream; one renewed since the last check keeps it. If the first check fails the stream is ended,
 * as nothing vouches for it. A later failure is retried, but never past the expiry last read.
 * @param res - The open event stream, already attached with `attachSseConnection`.
 * @param keyHash - Hash of the secret the stream authenticated with.
 * @returns Resolves once the first check has run.
 */
export async function endStreamWithKey(res: Response, keyHash: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  /** When the key expires unless renewed, by this process's clock. */
  let expiresAt = 0;
  /** Stops checking: the stream is gone. */
  const stop = (): void => {
    closed = true;
    clearTimeout(timer);
  };
  // Both are needed: close and error events don't run the chained cleanup, and a failed write can
  // tear the stream down without either.
  res.on('close', stop);
  res.on('error', stop);
  if (!chainConnectionCleanup(res, stop)) stop();

  /**
   * Sets the next check.
   * @param delayMs - Milliseconds from now.
   */
  const schedule = (delayMs: number): void => {
    timer = setTimeout(() => void check(), delayMs);
    timer.unref();
  };

  /**
   * One check: ends the stream, or sets the next one.
   * @returns Resolves once it has done either.
   */
  async function check(): Promise<void> {
    try {
      const key = await withTimeout(findCompanionKeyByHash(keyHash), LOOKUP_TIMEOUT_MS, 'Companion key check');
      if (closed) return;
      if (!key) {
        res.end();
        return;
      }
      // One second over, so a check never lands just ahead of the expiry.
      const leftMs = (key.expiresInSeconds + 1) * 1000;
      expiresAt = Date.now() + leftMs;
      schedule(Math.min(leftMs, RECHECK_MS));
    } catch (err) {
      log.error('Failed to check the key of a companion event stream:', err);
      if (closed) return;
      const leftMs = expiresAt - Date.now();
      if (leftMs > 0) schedule(Math.min(leftMs, RETRY_MS));
      else res.end();
    }
  }

  await check();
}
