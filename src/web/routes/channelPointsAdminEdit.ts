// Partial edit of an existing channel point reward (#1484): reads the form as a set of changes over the
// reward's current state on Twitch. Create keeps the full-field parser in channelPointsAdminShared.ts.
import type { CustomRewardInput, TwitchCustomReward } from '../../twitch/twitchRewardsApi';
import { trimField, parsePositiveIntId, parseCheckboxField } from './validation';
import { parseHexColorField, TITLE_MAX_LENGTH, PROMPT_MAX_LENGTH } from './channelPointsAdminShared';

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
  if ([body.title, body.cost, body.original_cost, body.prompt].some(Array.isArray)) return null;
  const title = trimField(body.title);
  const cost = trimField(body.cost) === '' ? undefined : parsePositiveIntId(body.cost);
  const prompt = trimField(body.prompt);
  const color = parseHexColorField(body.background_color); // null = malformed; undefined = blank (keep)
  if (title.length > TITLE_MAX_LENGTH || prompt.length > PROMPT_MAX_LENGTH || cost === null || color === null) return null;

  const changes: Partial<CustomRewardInput> = {};
  setIfChanged(changes, 'title', title || undefined, current.title);
  // The form echoes the cost it showed, which may be a dynamic price that has moved since: only a change the streamer
  // made counts. A form without `original_cost` is compared with the reward's cost alone.
  setIfChanged(changes, 'cost', cost === parsePositiveIntId(body.original_cost) ? undefined : cost, current.cost);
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
 * state: the flag when it was switched on or off, and the number when a limit that is on has a new one
 * (sent together with the flag, which Twitch updates as a pair).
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
  // Twitch updates a limit's flag and number as a pair, so a limit that is on and changes at all
  // sends both, rather than leaving Twitch to read a missing flag as off or a missing number as unset.
  if (limit.enabled && (keys.enabled in changes || keys.value in changes)) {
    changes[keys.enabled] = true;
    changes[keys.value] = limit.value;
  }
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
