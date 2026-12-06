// The Web Push side of an owner alert, plus the helpers that run it alongside the Discord DM (see `ownerAlerts.ts`).
// Kept apart so `ownerAlerts.ts` stays about the Discord channel and its readiness and owner lookup.
import { sendOwnerPush } from '../push/ownerPushSender';
import type { OwnerPushAlert } from '../push/ownerPushSender';
import { createLogger } from '../shared/logger';

const log = createLogger('OwnerAlertPush');

/** Title every owner push carries; the text goes in the body. */
const PUSH_TITLE = 'BCUK Bot alert';
/** Where tapping an owner push goes: the panel's home page. */
const PUSH_URL = '/';

/**
 * Wraps an alert's text so it is built at most once however many channels ask for it. A text function can have side
 * effects (the catch-up report records which outages it named), so two channels building separate texts could leave it
 * recording one message and sending another. A throw is remembered and rethrown to every caller.
 * @param message - The alert text, or a function building it.
 * @returns A function returning the text, which runs `message` on its first call only.
 */
export function shareAlertText(message: string | (() => string)): () => string {
  if (typeof message === 'string') return () => message;
  let outcome: { text: string } | { error: unknown } | null = null;
  return () => {
    if (!outcome) {
      try {
        outcome = { text: message() };
      } catch (error) {
        outcome = { error };
      }
    }
    if ('error' in outcome) throw outcome.error;
    return outcome.text;
  };
}

/**
 * Resolves true as soon as one channel reports delivery, and false once every channel has finished without. A channel
 * that rejects counts as not delivered. A slower channel keeps running after the result is known.
 * @param channels - One promise per channel, each resolving true when that channel delivered the alert.
 * @returns Whether any channel delivered; never rejects.
 */
export function firstDelivered(channels: Array<Promise<boolean>>): Promise<boolean> {
  return new Promise((resolve) => {
    let pending = channels.length;
    if (pending === 0) resolve(false);
    for (const channel of channels) {
      void channel.then((delivered) => delivered, () => false).then((delivered) => {
        pending -= 1;
        if (delivered) resolve(true);
        else if (pending === 0) resolve(false);
      });
    }
  });
}

/**
 * Turns Discord's `<t:UNIX:f>` timestamp markup, which a notification would show literally, into readable UTC.
 * @param text - Alert text that may contain Discord timestamp markup.
 * @returns The text with each timestamp as `YYYY-MM-DD HH:MM UTC`.
 */
export function discordTimestampsToText(text: string): string {
  return text.replace(/<t:(\d{1,15})(?::[tTdDfFR])?>/g, (_match: string, seconds: string) => {
    const date = new Date(Number(seconds) * 1000);
    // A huge number is outside the range a Date can hold; leave the markup alone rather than throw.
    if (Number.isNaN(date.getTime())) return _match;
    const iso = date.toISOString();
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  });
}

/**
 * Builds the push notification for an alert's text.
 * @param text - The alert text, as sent to Discord.
 * @param component - Component the alert is about, if known.
 * @returns The notification. Alerts about one component share a tag, so "recovered" replaces "down" on the device; an
 *   alert with no component gets an empty tag so it never replaces an unrelated one.
 */
export function buildPushAlert(text: string, component: string | undefined): OwnerPushAlert {
  return {
    title: PUSH_TITLE,
    body: discordTimestampsToText(text),
    tag: component ? `owner-alert:${component}` : '',
    url: PUSH_URL,
    ...(component ? { component } : {}),
  };
}

/**
 * Sends an alert as Web Push to the owner's subscribed browsers. The relevance check runs, with the text built, just
 * before sending, after the subscriptions are loaded, so the push is judged at its own send time like the DM.
 * @param text - Returns the alert text; shared with the Discord channel (see {@link shareAlertText}).
 * @param isStillRelevant - Optional staleness check; false drops the alert.
 * @param component - Component the alert is about, if known.
 * @returns True when a push service accepted the alert; false when none did or the alert went stale. Never rejects.
 */
export async function sendAlertAsPush(text: () => string, isStillRelevant: (() => boolean) | undefined, component: string | undefined): Promise<boolean> {
  try {
    return await sendOwnerPush(() => (isStillRelevant && !isStillRelevant() ? null : buildPushAlert(text(), component)));
  } catch (err) {
    log.error('Failed to send owner alert as push:', err);
    return false;
  }
}
