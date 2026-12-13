// ghFetch: reads one part of a PR through `gh api` for status.mjs, retrying a transient GitHub 5xx
// and reporting a part that stays unreadable instead of throwing, so the parts that did load still
// print (#1401). `readPart` takes the call and the delay as arguments so selftest.mjs runs it with no
// network.

import { execFileSync } from 'node:child_process';

/** Attempts a part gets before it is reported unavailable. */
export const ATTEMPTS = 3;

/** Milliseconds to wait between attempts. */
const RETRY_DELAY_MS = 1000;

/**
 * Blocks the thread for a short time between attempts.
 * @param ms milliseconds to wait
 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Reads the HTTP status `gh api` reported in a failure.
 * @param error the error `execFileSync` threw
 * @returns the status code, or null when the failure wasn't an HTTP answer (gh missing, no network)
 */
function httpStatus(error) {
  const text = `${error?.stderr ?? ''}${error?.stdout ?? ''}${error?.message ?? ''}`;
  const m = /HTTP (\d{3})/.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * Runs one read, retrying a 5xx answer and turning a persistent HTTP failure into a marker.
 * @param run function that performs the read and returns its data
 * @param sleep function that waits the given milliseconds between attempts
 * @returns `{ data }` on success, or `{ unavailable: 'HTTP <status>' }` after the last failed attempt
 * @throws the original error when the failure carries no HTTP status (a broken `gh`, no network)
 */
export function readPart(run, sleep = sleepSync) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { data: run() };
    } catch (error) {
      const status = httpStatus(error);
      if (status === null) throw error;
      if (status < 500 || attempt >= ATTEMPTS) return { unavailable: `HTTP ${status}` };
      sleep(RETRY_DELAY_MS);
    }
  }
}

/**
 * Calls the GitHub REST API through `gh`, following pagination.
 * @param route the API path under the repository, e.g. `pulls/12`
 * @returns the parsed JSON of each page
 */
export function ghPages(route) {
  const url = `repos/Battle-Cattle/BCUK-Bot-4/${route}${route.includes('?') ? '&' : '?'}per_page=100`;
  return JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp', url], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
