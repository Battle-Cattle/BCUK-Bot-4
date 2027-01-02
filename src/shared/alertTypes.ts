// The one definition of each alert type: what the alerts settings page calls it, the message a
// new streamer is seeded with, the `{placeholder}` values it accepts, and where its events come
// from. Dependency-free, so the DB layer, the web routes and tests can all import it.

/** What the bot knows about one type of alert. */
export interface AlertTypeDefinition {
  /** Name shown on the alerts settings page. */
  label: string;
  /** Message template seeded for a new streamer. */
  defaultMessage: string;
  /**
   * Every placeholder the type's messages can use, with a realistic sample value for "Send Test
   * Alert". The keys must match the variables the type's real handler builds.
   */
  sampleVars: Readonly<Record<string, string>>;
  /** True when a Twitch EventSub notification raises it, so it needs a subscription. */
  fromTwitch: boolean;
}

/**
 * Types the table by its own keys while keeping every definition's fields as wide as the interface.
 * @param types - The definitions, keyed by event type.
 * @returns The same object.
 */
function defineAlertTypes<K extends string>(types: Record<K, AlertTypeDefinition>): Record<K, AlertTypeDefinition> {
  return types;
}

/** Every alert type, in the order the settings page shows them. */
export const ALERT_TYPES = defineAlertTypes({
  follow: {
    label: 'Follow',
    defaultMessage: 'Thanks {display_name} for the follow!',
    sampleVars: { username: 'testuser', display_name: 'TestUser' },
    fromTwitch: true,
  },
  sub: {
    label: 'Sub',
    defaultMessage: 'Thanks {display_name} for subscribing! ({tier_name})',
    sampleVars: { username: 'testuser', display_name: 'TestUser', tier: '1000', tier_name: 'Tier 1' },
    fromTwitch: true,
  },
  resub: {
    label: 'Resub',
    defaultMessage: 'Thanks {display_name} for {months} months! ({tier_name})',
    sampleVars: { username: 'testuser', display_name: 'TestUser', tier: '1000', tier_name: 'Tier 1', months: '6', streak: '3' },
    fromTwitch: true,
  },
  giftsub: {
    label: 'Gift Sub',
    defaultMessage: '{gifter_display} gifted {count} sub(s) to the community!',
    sampleVars: { gifter: 'testgifter', gifter_display: 'TestGifter', count: '5', tier: '1000', tier_name: 'Tier 1' },
    fromTwitch: true,
  },
  raid: {
    label: 'Raid',
    defaultMessage: 'Welcome raiders from {from_display}! Thank you for the {viewers} person raid!',
    sampleVars: { from_channel: 'testraider', from_display: 'TestRaider', viewers: '42' },
    fromTwitch: true,
  },
});

/** Event types the alerts overlay can react to. */
export type AlertEventType = keyof typeof ALERT_TYPES;

/** All alert event types, in the order the settings page shows them. */
export const ALERT_EVENT_TYPES = Object.keys(ALERT_TYPES) as readonly AlertEventType[];

/** The alert types raised by Twitch EventSub notifications. */
export const TWITCH_ALERT_EVENT_TYPES: readonly AlertEventType[] =
  ALERT_EVENT_TYPES.filter((type) => ALERT_TYPES[type].fromTwitch);
