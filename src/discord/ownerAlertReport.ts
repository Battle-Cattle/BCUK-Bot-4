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

/** Most undelivered episodes held for the catch-up report; the oldest are dropped past this. */
const MAX_MISSED_EPISODES = 20;

/** Undelivered outages that have already recovered, in order, awaiting a catch-up report. */
let missedEpisodes: MissedEpisode[] = [];

/** True while a catch-up report is being sent, so overlapping triggers don't send it twice. */
let reportInFlight = false;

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
 * as they need attention, then recovered outages. Lines that don't fit are replaced by a count.
 * @param stillDown - Undelivered outages still in progress.
 * @param episodes - Undelivered outages that have recovered.
 * @returns The DM text, and how many of the `stillDown` entries it names.
 */
function formatCatchUpReport(stillDown: MissedEpisode[], episodes: MissedEpisode[]): { text: string; stillDownNamed: number } {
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
  if (omitted > 0) lines.push(`• …and ${omitted} more not shown`);
  return { text: [REPORT_HEADING, ...lines].join('\n'), stillDownNamed: Math.min(stillDown.length, all.length - omitted) };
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
 * Sends one catch-up DM covering the held outages plus `stillDown` (cut to fit Discord's length
 * limit), then forgets the held ones and tells each `stillDown` entry the text names that it was reported. Does nothing if there's nothing to report or
 * a report is already being sent. A failed send keeps everything for the next attempt.
 * @param stillDown - Components still failing whose "down" DM was never delivered.
 * @returns Resolves once the attempt has settled; never rejects.
 */
export async function sendCatchUpReport(stillDown: StillDownEpisode[]): Promise<void> {
  if (reportInFlight || (missedEpisodes.length === 0 && stillDown.length === 0)) return;
  reportInFlight = true;
  // A copy, not an alias: episodes recorded while the send is in flight must survive it.
  const episodes = [...missedEpisodes];
  try {
    const stillDownEpisodes = stillDown.map((s) => ({ componentId: s.componentId, error: s.error, from: s.from, to: null }));
    const { text, stillDownNamed } = formatCatchUpReport(stillDownEpisodes, episodes);
    const delivered = await sendOwnerAlert(text);
    if (!delivered) return;
    missedEpisodes = missedEpisodes.filter((e) => !episodes.includes(e));
    // Only components the delivered text names count as notified; any cut from it are reported next time.
    for (const s of stillDown.slice(0, stillDownNamed)) s.markNotified();
  } finally {
    reportInFlight = false;
  }
}

/**
 * Forgets every held outage, for a deliberate shutdown.
 * @returns void.
 */
export function discardMissedEpisodes(): void {
  missedEpisodes = [];
}

/** Test-only: forgets every held outage and any in-flight marker so each test starts clean. */
export function __resetOwnerAlertReportForTests(): void {
  missedEpisodes = [];
  reportInFlight = false;
}
