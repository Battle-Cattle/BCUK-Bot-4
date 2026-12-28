// Hourly upkeep of API keys: an open companion event stream counts as use, and keys dead for over
// a year are deleted.
import { deleteDeadApiKeys, touchApiKeys } from '../db';
import { createLogger } from '../shared/logger';
import { connectedCompanionKeyIds } from './routes/companionEvents';

const log = createLogger('ApiKeys');

const INTERVAL_MS = 60 * 60 * 1000;
let timer: ReturnType<typeof setInterval> | null = null;

/**
 * One round of upkeep. Each step logs its own failure, so it is retried next hour.
 * @returns Resolves once both steps have run.
 */
async function run(): Promise<void> {
  try {
    await touchApiKeys(connectedCompanionKeyIds());
  } catch (err) {
    log.error('Failed to record the use of connected companion keys:', err);
  }
  try {
    const deleted = await deleteDeadApiKeys();
    if (deleted > 0) log.info(`Deleted ${deleted} API key(s) dead for over a year.`);
  } catch (err) {
    log.error('Failed to delete dead API keys:', err);
  }
}

/** Runs the upkeep now and then hourly. A second call does nothing. */
export function startApiKeyMaintenance(): void {
  if (timer) return;
  timer = setInterval(() => void run(), INTERVAL_MS);
  timer.unref();
  void run();
}

/** Stops the hourly upkeep. */
export function stopApiKeyMaintenance(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
