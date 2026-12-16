import type { Request, Response } from 'express';
import type { Logger } from 'winston';
import { DEFAULT_PRICING_COOLDOWN_SECONDS } from '../../db';
import type { DbStreamerEventSub } from '../../db';
import type { CustomRewardInput, TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { trimField, parsePositiveIntId, parseRewardIdParam, parseCheckboxField } from './validation';
import { requireStreamer } from './viewHelpers';
import { logAndRedirectError } from './errorHandling';

/** Redirect target used when the requester isn't a streamer, scoped to the channel-points admin page. */
export const NOT_A_STREAMER_REDIRECT = '/channel-points?error=not_a_streamer';

/**
 * Shared body for reward-scoped "delete" routes (deleting a reward entirely, or just turning
 * off its dynamic pricing): resolves the requester's streamer record and the `:twitchRewardId`
 * route param, runs `action`, then redirects to `/channel-points` with `success=<successCode>`
 * or (on a thrown error) `error=<errorCode>` via `logAndRedirectError`. Shared between
 * `channelPointsAdminMutations.ts` and `channelPointsAdminPricingMutations.ts`.
 * @param req - Request carrying the session user and the `:twitchRewardId` route param.
 * @param res - Response used for the success, validation or error redirect.
 * @param action - The delete to run with the resolved streamer and Twitch reward ID.
 * @param opts - Logger, success code, error log label and error code for the redirects.
 * @returns Resolves once a redirect has been sent (or after `requireStreamer` has redirected).
 */
export async function handleRewardDeleteAction(
  req: Request,
  res: Response,
  action: (streamer: DbStreamerEventSub, twitchRewardId: string) => Promise<void>,
  opts: { log: Logger; successCode: string; errorLogLabel: string; errorCode: string },
): Promise<void> {
  try {
    const streamer = await requireStreamer(req, res, NOT_A_STREAMER_REDIRECT);
    if (!streamer) return;

    const twitchRewardId = parseRewardIdParam(req.params.twitchRewardId);
    if (twitchRewardId === null) return res.redirect('/channel-points?error=invalid_reward_id');

    await action(streamer, twitchRewardId);

    res.redirect(`/channel-points?success=${opts.successCode}`);
  } catch (err) {
    logAndRedirectError({ res, log: opts.log, logLabel: opts.errorLogLabel, err, basePath: '/channel-points', errorCode: opts.errorCode });
  }
}

/**
 * Parses an optional `#rrggbb` hex color form field. Blank/missing input is valid and means
 * "no preference" (`undefined`, so the field is omitted from the Twitch API call). An array
 * (repeated field) or a non-blank value that doesn't match the hex format is a validation
 * error (`null`) — distinct from "not provided" so the caller can reject the whole form.
 * @param value - Raw `background_color` form value (an array when repeated).
 * @returns The trimmed `#rrggbb` color, undefined when blank or missing, or null when malformed or repeated.
 */
export function parseHexColorField(value: string | string[] | undefined): string | null | undefined {
  if (Array.isArray(value)) return null;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (trimmed === '') return undefined;
  return /^#[0-9A-Fa-f]{6}$/.test(trimmed) ? trimmed : null;
}

const VALID_ROUND_TO_NEAREST = new Set([0, 5, 10]);

/**
 * Parses the optional "round to nearest" pricing field (0/5/10 points). Missing or blank
 * input defaults to `0` (rounding off) rather than being rejected, since the setting is
 * optional. An array (repeated field) or any value outside `{0, 5, 10}` is a validation error.
 * @param value - Raw `round_to_nearest` form value (an array when repeated).
 * @returns 0, 5 or 10 (0 when blank or missing), or null when invalid.
 */
export function parseRoundToNearestField(value: string | string[] | undefined): number | null {
  if (Array.isArray(value)) return null;
  if (typeof value !== 'string' || value.trim() === '') return 0;
  const n = Number(value);
  return VALID_ROUND_TO_NEAREST.has(n) ? n : null;
}

/**
 * The cooldown (seconds) dynamic pricing should use for a reward: its own Twitch global
 * cooldown when enabled, otherwise a fallback default — keeps pricing's `cooldown_seconds`
 * mirroring the reward's real Twitch cooldown instead of a separately-edited value.
 * @param reward - The Twitch custom reward, of which only its global cooldown setting is read.
 * @returns The reward's global cooldown in seconds, or `DEFAULT_PRICING_COOLDOWN_SECONDS` when its cooldown is off.
 */
export function effectiveCooldownSeconds(reward: Pick<TwitchCustomReward, 'global_cooldown_setting'>): number {
  return reward.global_cooldown_setting.is_enabled
    ? reward.global_cooldown_setting.global_cooldown_seconds
    : DEFAULT_PRICING_COOLDOWN_SECONDS;
}

const TITLE_MAX_LENGTH = 45; // Twitch's own limit for a custom reward's title
const PROMPT_MAX_LENGTH = 200; // Twitch's own limit for a custom reward's prompt

/**
 * True unless `condition` holds without `requirement` also holding — e.g. a limit's checkbox is checked but its numeric field is missing.
 * @param condition - Whether the triggering option is set (e.g. a limit's checkbox is checked).
 * @param requirement - Whether the dependent value is present and valid.
 * @returns False only when `condition` is true and `requirement` is false.
 */
function impliesTruth(condition: boolean, requirement: boolean): boolean {
  return !condition || requirement;
}

/**
 * Parses and validates the full set of Twitch custom reward fields shared by the create and
 * edit forms. Returns `null` if any field is invalid — including cross-field rules Twitch
 * itself enforces (a prompt is required when user input is required; a limit's numeric value
 * is required when that limit's "enabled" checkbox is checked).
 * @param body - Parsed create/edit reward form body.
 * @returns The validated reward input for the Twitch API, or null when any field is invalid.
 */
export function parseRewardFields(body: Record<string, string | string[] | undefined>): CustomRewardInput | null {
  const title = trimField(body.title);
  const cost = parsePositiveIntId(body.cost);
  const prompt = trimField(body.prompt);
  const isUserInputRequired = parseCheckboxField(body.is_user_input_required);
  const backgroundColor = parseHexColorField(body.background_color); // null = malformed; undefined = not provided (fine)
  const isMaxPerStreamEnabled = parseCheckboxField(body.is_max_per_stream_enabled);
  const maxPerStream = parsePositiveIntId(body.max_per_stream);
  const isMaxPerUserPerStreamEnabled = parseCheckboxField(body.is_max_per_user_per_stream_enabled);
  const maxPerUserPerStream = parsePositiveIntId(body.max_per_user_per_stream);
  const isGlobalCooldownEnabled = parseCheckboxField(body.is_global_cooldown_enabled);
  const globalCooldownSeconds = parsePositiveIntId(body.global_cooldown_seconds);

  const isValid = [
    title !== '' && title.length <= TITLE_MAX_LENGTH,
    cost !== null,
    prompt.length <= PROMPT_MAX_LENGTH,
    backgroundColor !== null,
    impliesTruth(isUserInputRequired, prompt !== ''),
    impliesTruth(isMaxPerStreamEnabled, maxPerStream !== null),
    impliesTruth(isMaxPerUserPerStreamEnabled, maxPerUserPerStream !== null),
    impliesTruth(isGlobalCooldownEnabled, globalCooldownSeconds !== null),
  ].every(Boolean);
  if (!isValid) return null;

  return {
    title,
    cost: cost!,
    prompt: prompt || undefined,
    is_enabled: parseCheckboxField(body.is_enabled),
    background_color: backgroundColor ?? undefined,
    is_user_input_required: isUserInputRequired,
    is_max_per_stream_enabled: isMaxPerStreamEnabled,
    max_per_stream: isMaxPerStreamEnabled ? maxPerStream! : undefined,
    is_max_per_user_per_stream_enabled: isMaxPerUserPerStreamEnabled,
    max_per_user_per_stream: isMaxPerUserPerStreamEnabled ? maxPerUserPerStream! : undefined,
    is_global_cooldown_enabled: isGlobalCooldownEnabled,
    global_cooldown_seconds: isGlobalCooldownEnabled ? globalCooldownSeconds! : undefined,
    should_redemptions_skip_request_queue: parseCheckboxField(body.should_redemptions_skip_request_queue),
  };
}

type FormBody = Record<string, string | string[] | undefined>;

/**
 * Records `value` as a change when one was supplied and it differs from the reward's current value.
 * @param changes - The change set being built; mutated.
 * @param key - The Twitch field the value belongs to.
 * @param value - The supplied value, or undefined when the form left the field blank.
 * @param currentValue - The field's current value on Twitch.
 */
function setIfChanged<K extends keyof CustomRewardInput>(
  changes: Partial<CustomRewardInput>, key: K, value: CustomRewardInput[K] | undefined, currentValue: CustomRewardInput[K] | undefined,
): void {
  if (value !== undefined && value !== currentValue) changes[key] = value;
}

/**
 * Parses the text-like fields of an edit (title, cost, prompt, background colour). A blank field
 * keeps the reward's current value; a supplied one must be valid. Only values that differ from the
 * reward's current state are returned, so the Twitch update touches nothing else.
 * @param body - Parsed edit form body.
 * @param current - The reward's current state on Twitch.
 * @returns The changed text fields (possibly none), or null when a supplied field is invalid.
 */
function parseTextEdit(body: FormBody, current: TwitchCustomReward): Partial<CustomRewardInput> | null {
  // A repeated field is malformed, not blank: trimField would read it as blank and silently keep the current value.
  if ([body.title, body.cost, body.prompt].some(Array.isArray)) return null;
  const title = trimField(body.title);
  const cost = trimField(body.cost) === '' ? undefined : parsePositiveIntId(body.cost);
  const prompt = trimField(body.prompt);
  const color = parseHexColorField(body.background_color); // null = malformed; undefined = blank (keep)
  if (title.length > TITLE_MAX_LENGTH || prompt.length > PROMPT_MAX_LENGTH || cost === null || color === null) return null;

  const changes: Partial<CustomRewardInput> = {};
  setIfChanged(changes, 'title', title || undefined, current.title);
  setIfChanged(changes, 'cost', cost, current.cost);
  setIfChanged(changes, 'prompt', prompt || undefined, current.prompt);
  // Twitch reports the colour in upper case; the form echoes it back, so compare ignoring case.
  setIfChanged(changes, 'background_color', color?.toLowerCase() === current.background_color.toLowerCase() ? undefined : color, current.background_color);
  return changes;
}

/**
 * Resolves one redemption limit of an edit: the limit's checkbox says whether it is on, and when
 * it is on a blank number keeps the reward's current value (when that is a real limit).
 * @param flag - Raw value of the limit's "enabled" checkbox.
 * @param valueRaw - Raw value of the limit's number input.
 * @param current - The limit's current state on Twitch: whether it is on and its number.
 * @returns Whether the limit is on and its number (undefined when off), or null when it is on without a usable number.
 */
function resolveLimitEdit(
  flag: string | string[] | undefined, valueRaw: string | string[] | undefined, current: { enabled: boolean; value: number },
): { enabled: boolean; value: number | undefined } | null {
  if (!parseCheckboxField(flag)) return { enabled: false, value: undefined };
  if (Array.isArray(valueRaw)) return null; // repeated: malformed, not blank
  const supplied = parsePositiveIntId(valueRaw);
  if (supplied !== null) return { enabled: true, value: supplied };
  if (trimField(valueRaw) === '' && current.value > 0) return { enabled: true, value: current.value };
  return null;
}

/** The Twitch fields of one redemption limit: its on/off flag and its number. */
interface LimitKeys {
  enabled: 'is_max_per_stream_enabled' | 'is_max_per_user_per_stream_enabled' | 'is_global_cooldown_enabled';
  value: 'max_per_stream' | 'max_per_user_per_stream' | 'global_cooldown_seconds';
}

/**
 * Resolves one limit of an edit from the form and returns the fields that differ from its current
 * state: the flag when it was switched on or off, and the number when a limit that is on has a new one.
 * @param body - Parsed edit form body.
 * @param keys - The limit's Twitch field names, which are also its form field names (the flag is the `is_…_enabled` key).
 * @param current - The limit's current state on Twitch: whether it is on and its number.
 * @returns The changed fields (possibly none), or null when the limit is on without a usable number.
 */
function limitChanges(body: FormBody, keys: LimitKeys, current: { enabled: boolean; value: number }): Partial<CustomRewardInput> | null {
  const limit = resolveLimitEdit(body[keys.enabled], body[keys.value], current);
  if (!limit) return null;
  const changes: Partial<CustomRewardInput> = {};
  if (limit.enabled !== current.enabled) changes[keys.enabled] = limit.enabled;
  setIfChanged(changes, keys.value, limit.value, current.value);
  return changes;
}

/**
 * Parses the three redemption limits of an edit and returns only those that differ from the
 * reward's current state: a limit switched on or off, or a new number for one that is on.
 * @param body - Parsed edit form body.
 * @param current - The reward's current state on Twitch.
 * @returns The changed limit fields (possibly none), or null when a limit is on without a usable number.
 */
function parseLimitsEdit(body: FormBody, current: TwitchCustomReward): Partial<CustomRewardInput> | null {
  const parts = [
    limitChanges(body, { enabled: 'is_max_per_stream_enabled', value: 'max_per_stream' },
      { enabled: current.max_per_stream_setting.is_enabled, value: current.max_per_stream_setting.max_per_stream }),
    limitChanges(body, { enabled: 'is_max_per_user_per_stream_enabled', value: 'max_per_user_per_stream' },
      { enabled: current.max_per_user_per_stream_setting.is_enabled, value: current.max_per_user_per_stream_setting.max_per_user_per_stream }),
    limitChanges(body, { enabled: 'is_global_cooldown_enabled', value: 'global_cooldown_seconds' },
      { enabled: current.global_cooldown_setting.is_enabled, value: current.global_cooldown_setting.global_cooldown_seconds }),
  ];
  const [perStream, perUser, cooldown] = parts;
  return perStream && perUser && cooldown ? { ...perStream, ...perUser, ...cooldown } : null;
}

/**
 * Parses an edit of an existing custom reward as a partial update. Unlike `parseRewardFields`
 * (create), a blank title, cost, prompt or colour keeps the reward's current value (so an edit
 * cannot clear a prompt, as before: a blank prompt was always left out of the update) and a blank
 * limit number keeps that limit's current number, so changing one setting never forces the others
 * to be filled in. The checkboxes are always rendered with their current state, so an unticked
 * box means off. Twitch's own cross-field rules are checked against the merged state: viewer
 * input needs a prompt (supplied or current), and an enabled limit needs a number.
 * @param body - Parsed edit reward form body.
 * @param current - The reward's current state on Twitch, which blank fields fall back to.
 * @returns Only the fields that differ from `current` (an empty object when nothing changed), or null when a supplied field is invalid.
 */
export function parseRewardEdit(body: FormBody, current: TwitchCustomReward): Partial<CustomRewardInput> | null {
  const text = parseTextEdit(body, current);
  const limits = parseLimitsEdit(body, current);
  if (!text || !limits) return null;

  const isUserInputRequired = parseCheckboxField(body.is_user_input_required);
  if (isUserInputRequired && (text.prompt ?? current.prompt) === '') return null;

  const changes: Partial<CustomRewardInput> = { ...text, ...limits };
  const isEnabled = parseCheckboxField(body.is_enabled);
  const skipQueue = parseCheckboxField(body.should_redemptions_skip_request_queue);
  if (isEnabled !== current.is_enabled) changes.is_enabled = isEnabled;
  if (isUserInputRequired !== current.is_user_input_required) changes.is_user_input_required = isUserInputRequired;
  if (skipQueue !== current.should_redemptions_skip_request_queue) changes.should_redemptions_skip_request_queue = skipQueue;
  return changes;
}
