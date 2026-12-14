// The Twitch OAuth scopes the bot asks a streamer's broadcaster token for, in one place so the
// connect redirect and the "is a required scope missing?" check can't drift apart. Adding a scope
// here (and its label) makes every streamer whose stored token lacks it get the reconnect prompt.

/** Scopes the bot requests on a streamer's broadcaster token. */
export const REQUIRED_BROADCASTER_SCOPES = [
  'moderator:read:followers',
  'channel:read:subscriptions',
  'channel:read:redemptions',
  'channel:manage:redemptions',
  'clips:edit',
] as const;

/** One of the {@link REQUIRED_BROADCASTER_SCOPES}. */
export type RequiredScope = (typeof REQUIRED_BROADCASTER_SCOPES)[number];

/** The `scope` query value for Twitch's authorize URL. */
export const TWITCH_OAUTH_SCOPE: string = REQUIRED_BROADCASTER_SCOPES.join(' ');

/** What each required scope is for, in words a streamer reads in the reconnect prompt. A new scope must add a label here. */
export const SCOPE_LABELS: Record<RequiredScope, string> = {
  'moderator:read:followers': 'follow alerts',
  'channel:read:subscriptions': 'subscription alerts',
  'channel:read:redemptions': 'channel point redemption alerts',
  'channel:manage:redemptions': 'channel point rewards',
  'clips:edit': 'the !clip command',
};

/**
 * Lists the required scopes a token's granted scopes don't include.
 * @param granted - Scopes Twitch granted on the stored token, or null when they are not known yet.
 * @returns The missing required scopes, in the order they are requested; empty when `granted` is null, because an unknown set must never prompt a reconnect.
 */
export function missingScopes(granted: readonly string[] | null): RequiredScope[] {
  if (granted === null) return [];
  const have = new Set(granted);
  return REQUIRED_BROADCASTER_SCOPES.filter((scope) => !have.has(scope));
}

/**
 * Names the features a set of missing scopes switches off, without repeats.
 * @param missing - Scopes from {@link missingScopes}.
 * @returns Human-readable labels, in the order the scopes are requested.
 */
export function describeMissingScopes(missing: readonly RequiredScope[]): string[] {
  return missing.map((scope) => SCOPE_LABELS[scope]);
}
