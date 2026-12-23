// Holds the outages the owner was never told about (their "down" DM never reached them) and
// sends one catch-up DM for them. Kept apart from `ownerAlertWatcher.ts`, which decides when an
// outage counts as missed and when to try the report; this module knows nothing about component
// state, so the two don't import each other.
import { sendOwnerAlert } from './ownerAlerts';

/** An outage whose "down" DM never reached the owner, kept until a catch-up report delivers it. */
interface MissedEpisode {
  componentId: string;
  error: string | null;
  from: number;
  /** When the component recovered, or null for one still failing when the report was built. */
  to: number | null;
}

/** A component still failing whose "down" DM was never delivered, as handed in by the watcher. */
export interface StillDownEpisode {
  componentId: string;
  error: string | null;
  /** Timestamp (ms) at which the failure began. */
  from: number;
  /** Called once a report that names this component is delivered, so its later recovery gets a normal "recovered" DM. */
  markNotified: () => void;
}

/** A "down" DM that is still being sent, kept so a recovery during the send can be settled afterwards. */
export interface InFlightOutage {
  /** Timestamp (ms) at which the failure began. */
  from: number;
  /** The error text the "down" DM carries, if any. */
  error: string | null;
  /** When the component recovered while the send was in flight, or null if it hasn't. */
  endedAt: number | null;
  /** Whether the component is failing again by the time the send resolves (a newer outage has begun). */
  isStillDown: () => boolean;
}

/** The part of a component's alert state the catch-up report reads and updates. */
export interface OutageState {
  failing: boolean;
  downAlertAttempted: boolean;
  downAlertSent: boolean;
  generation: number;
  failingSince: number;
  lastError: string | null;
  /** The "down" DM still being sent for the current failure, or null. */
  inFlight: InFlightOutage | null;
}

/** Most undelivered episodes held for the catch-up report; the oldest are dropped past this. */
const MAX_MISSED_EPISODES = 20;

/** Undelivered outages that have already recovered, in order, awaiting a catch-up report. */
let missedEpisodes: MissedEpisode[] = [];

/** Most catch-up messages one run sends back to back (each names at least one outage, so a run always ends). */
const MAX_REPORTS_PER_RUN = 5;

/** True while a catch-up report is being sent, so overlapping triggers don't send it twice. */
let reportInFlight = false;

/** Bumped when the held outages are discarded at shutdown; a report run that began under an older value sends nothing more. */
let runEpoch = 0;

/**
 * Formats a timestamp as a Discord timestamp markup, which renders in the reader's local time.
 * @param ms - Epoch milliseconds.
 * @returns The `<t:…:f>` markup for that moment.
 */
function discordTime(ms: number): string {
  return `<t:${Math.floor(ms / 1000)}:f>`;
}

/** Longest error text kept per report line; the rest is cut with an ellipsis. */
const MAX_ERROR_LENGTH = 100;

/** Longest report text, under Discord's 2000-character DM limit with room for the omitted-lines note. */
const MAX_REPORT_LENGTH = 1800;

/** Heading line of every catch-up report. */
const REPORT_HEADING = "📋 Alerts I couldn't deliver at the time:";

/**
 * Formats one report line for an outage.
 * @param e - The outage to describe.
 * @returns The bullet line, with the error cut to {@link MAX_ERROR_LENGTH} characters.
 */
function formatEpisodeLine(e: MissedEpisode): string {
  const window = e.to === null ? `still down since ${discordTime(e.from)}` : `down from ${discordTime(e.from)} to ${discordTime(e.to)}`;
  const error = e.error && e.error.length > MAX_ERROR_LENGTH ? `${e.error.slice(0, MAX_ERROR_LENGTH)}…` : e.error;
  const detail = error ? ` (${error})` : '';
  return `• ${e.componentId} ${window}${detail}`;
}

/**
 * Builds the catch-up report text within {@link MAX_REPORT_LENGTH}: components still down first,
 * as they need attention, then recovered outages. Lines that don't fit are replaced by a count,
 * and the outages they would have named stay for the next report.
 * @param stillDown - Undelivered outages still in progress.
 * @param episodes - Undelivered outages that have recovered.
 * @returns The DM text, and how many of `stillDown` and then of `episodes` (in order) it names.
 */
function formatCatchUpReport(
  stillDown: MissedEpisode[],
  episodes: MissedEpisode[],
): { text: string; stillDownNamed: number; episodesNamed: number } {
  const all = [...stillDown, ...episodes];
  const lines: string[] = [];
  let length = REPORT_HEADING.length;
  for (const e of all) {
    const line = formatEpisodeLine(e);
    if (length + 1 + line.length > MAX_REPORT_LENGTH) break;
    lines.push(line);
    length += 1 + line.length;
  }
  const omitted = all.length - lines.length;
  if (omitted > 0) lines.push(`• …and ${omitted} more to follow`);
  const stillDownNamed = Math.min(stillDown.length, all.length - omitted);
  return { text: [REPORT_HEADING, ...lines].join('\n'), stillDownNamed, episodesNamed: all.length - omitted - stillDownNamed };
}

/**
 * Remembers an outage the owner was never told about, keeping only the newest
 * {@link MAX_MISSED_EPISODES}.
 * @param episode - The outage: component id, last error, and when it began and ended (ms).
 * @returns void.
 */
export function recordMissedEpisode(episode: { componentId: string; error: string | null; from: number; to: number }): void {
  missedEpisodes.push(episode);
  if (missedEpisodes.length > MAX_MISSED_EPISODES) {
    missedEpisodes = missedEpisodes.slice(-MAX_MISSED_EPISODES);
  }
}

/**
 * Lists the components still failing whose "down" DM was attempted but never delivered and isn't
 * still being sent, so the catch-up report can say they are still down. Read-only.
 * @param states - Each tracked component's alert state, by component id.
 * @returns One entry per such component; its `markNotified` records that a report named it, unless
 *   the component has since left that failure episode.
 */
export function collectStillDownUndelivered(states: Map<string, OutageState>): StillDownEpisode[] {
  const found: StillDownEpisode[] = [];
  for (const [componentId, state] of states) {
    if (!state.failing || !state.downAlertAttempted || state.downAlertSent || state.inFlight) continue;
    const generation = state.generation;
    found.push({
      componentId,
      error: state.lastError,
      from: state.failingSince,
      markNotified: () => {
        if (state.generation === generation) state.downAlertSent = true;
      },
    });
  }
  return found;
}

/**
 * Settles an outage whose component recovered while its "down" DM was being sent, now that the send
 * has resolved. A delivered DM gets its normal "recovered" DM (qualified if the component is down again); a failed one is an outage the owner
 * was never told about, so it goes into the catch-up report, which is then tried. Does nothing
 * when the component didn't recover during the send.
 * @param componentId - The component's stable id.
 * @param outage - The in-flight record the send was dispatched with.
 * @param delivered - Whether the "down" DM was delivered.
 * @param getStillDown - Provider for the catch-up report, as for {@link sendCatchUpReport}.
 * @returns void — any follow-up DM is sent asynchronously.
 */
export function settleInFlightOutage(componentId: string, outage: InFlightOutage, delivered: boolean, getStillDown: () => StillDownEpisode[]): void {
  if (outage.endedAt === null) return;
  if (delivered) {
    // Chosen at send time, after the readiness wait: a newer outage may have begun by then, and an
    // unqualified "recovered" would be wrong. The text has no side effects, so each channel builds its own at its own
    // send time instead of sharing one build: a channel never sends wording that was true only for the other one.
    const endedAt = outage.endedAt;
    void sendOwnerAlert(
      () => outage.isStillDown()
        ? `✅ ${componentId} had recovered from an outage ${discordTime(outage.from)} to ${discordTime(endedAt)}, but is down again`
        : `✅ ${componentId} recovered`,
      undefined,
      componentId,
      { shareText: false },
    ).then((sent) => {
      // A delivered DM shows the channel works, so try any queued catch-up report; a failed one isn't retried straight away.
      if (sent) void sendCatchUpReport(getStillDown);
    });
    return;
  }
  recordMissedEpisode({ componentId, error: outage.error, from: outage.from, to: outage.endedAt });
  void sendCatchUpReport(getStillDown);
}

/**
 * Sends one catch-up DM covering the held outages plus the still-down components, cut to fit
 * Discord's length limit. Forgets the held outages the text names and tells each still-down entry
 * it names that it was reported. If anything is left (outages cut from the text, or ones recorded
 * while the send was in flight) it asks again and sends another, up to {@link MAX_REPORTS_PER_RUN}
 * in a row. Does nothing if a run is already in progress — that run re-checks before it ends.
 * A failed send keeps everything for the next trigger and is not retried straight away.
 * @param getStillDown - Returns the components currently failing whose "down" DM was never
 *   delivered, minus any already reported; called afresh when each message is built, after its waits.
 * @returns Resolves once the run has settled; never rejects.
 */
export async function sendCatchUpReport(getStillDown: () => StillDownEpisode[]): Promise<void> {
  if (reportInFlight) return;
  reportInFlight = true;
  const epoch = runEpoch;
  // False once a shutdown has invalidated this run since it began.
  const isCurrent = (): boolean => epoch === runEpoch;
  try {
    for (let sent = 0; sent < MAX_REPORTS_PER_RUN && isCurrent(); sent++) {
      if (!(await sendOneReport(getStillDown, isCurrent))) return;
    }
  } finally {
    reportInFlight = false;
  }
}

/** What one catch-up message names, taken in a single moment so its text and the bookkeeping after delivery agree. */
interface ReportSnapshot {
  text: string;
  /** The held outages the text names. */
  reported: MissedEpisode[];
  /** The still-down components the text names. */
  notify: StillDownEpisode[];
}

/**
 * Takes a snapshot of the held outages and the components still down, and formats the report for it.
 * @param getStillDown - Returns the components currently failing whose "down" DM was never delivered.
 * @returns The report text and what it names.
 */
function takeReportSnapshot(getStillDown: () => StillDownEpisode[]): ReportSnapshot {
  const stillDown = getStillDown();
  // A copy, not an alias: episodes recorded while the send is in flight must survive it.
  const episodes = [...missedEpisodes];
  const stillDownEpisodes = stillDown.map((s) => ({ componentId: s.componentId, error: s.error, from: s.from, to: null }));
  const { text, stillDownNamed, episodesNamed } = formatCatchUpReport(stillDownEpisodes, episodes);
  return { text, reported: episodes.slice(0, episodesNamed), notify: stillDown.slice(0, stillDownNamed) };
}

/** Number of the most recently started catch-up message. */
let latestReport = 0;

/**
 * Sends one catch-up message for the held outages plus the components still down, and records what it
 * named. The report is built by whichever channel sends first, after that channel's readiness wait, owner lookup and
 * last wait, so a component that recovered or began failing during them is described as it is at that moment; it is
 * built once and shared (it records what it named), so a channel that sends later may carry a slightly older snapshot.
 * @param getStillDown - Returns the components currently failing whose "down" DM was never delivered.
 * @param isCurrent - Whether the run this message belongs to is still valid; checked again just before sending.
 * @returns True if a message was delivered, false if there was nothing to report or the send failed.
 */
async function sendOneReport(getStillDown: () => StillDownEpisode[], isCurrent: () => boolean): Promise<boolean> {
  // Cheap first check, so nothing waits on Discord when there is nothing to say; checked again after the waits.
  const somethingToReport = (): boolean => missedEpisodes.length > 0 || getStillDown().length > 0;
  if (!somethingToReport()) return false;
  // Set by the message function, so the bookkeeping below uses the same snapshot as the text that was sent.
  const taken: { snapshot: ReportSnapshot | null } = { snapshot: null };
  const number = ++latestReport;
  const delivered = await sendOwnerAlert(
    () => {
      taken.snapshot = takeReportSnapshot(getStillDown);
      return taken.snapshot.text;
    },
    // A later report supersedes this one, so a slow push retry can't replace the newer notification.
    () => isCurrent() && somethingToReport() && number === latestReport,
    // A push tag of its own, so a resent report replaces the earlier one on the device instead of stacking.
    'catch-up-report',
  );
  const { snapshot } = taken;
  if (!delivered || !snapshot) return false;
  missedEpisodes = missedEpisodes.filter((e) => !snapshot.reported.includes(e));
  for (const s of snapshot.notify) s.markNotified();
  return true;
}

/**
 * Forgets every held outage and invalidates any report run still waiting to send, for a deliberate
 * shutdown.
 * @returns void.
 */
export function discardMissedEpisodes(): void {
  missedEpisodes = [];
  runEpoch += 1;
}

/** Test-only: forgets every held outage and any in-flight marker so each test starts clean. */
export function __resetOwnerAlertReportForTests(): void {
  missedEpisodes = [];
  reportInFlight = false;
  runEpoch += 1;
}
