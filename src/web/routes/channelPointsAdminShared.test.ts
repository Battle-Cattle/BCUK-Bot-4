import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../db', () => ({ getStreamerByDiscordId: vi.fn(), DEFAULT_PRICING_COOLDOWN_SECONDS: 60 }));

import { getStreamerByDiscordId } from '../../db';
import {
  parseHexColorField, parseRoundToNearestField, parseRewardFields, parseRewardEdit,
  effectiveCooldownSeconds, handleRewardDeleteAction,
} from './channelPointsAdminShared';

const VALID_REWARD_ID = '12345678-1234-1234-8234-123456789abc';
const VALID_REWARD_FORM = { title: 'Cool Reward', cost: '200', prompt: '', background_color: '' };

beforeEach(() => {
  vi.clearAllMocks();
});

// requireStreamer, parseRewardIdParam, and parseCheckboxField now live in (and are tested
// by) shared.test.ts — this file only covers channelPointsAdminShared's own helpers plus
// their usage below.

describe('handleRewardDeleteAction', () => {
  const streamer = { id: 1 };
  function makeReqRes(twitchRewardId = VALID_REWARD_ID, discordId = '123') {
    const req = { session: { user: { discordId } }, params: { twitchRewardId } } as any;
    const res = { redirect: vi.fn() } as any;
    return { req, res };
  }
  const opts = { log: { error: vi.fn() } as any, successCode: 'thing_deleted', errorLogLabel: 'delete error:', errorCode: 'delete_failed' };

  it('redirects to not_a_streamer without running the action when the requester is not a streamer', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(null);
    const action = vi.fn();
    const { req, res } = makeReqRes();
    await handleRewardDeleteAction(req, res, action, opts);
    expect(action).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('/channel-points?error=not_a_streamer');
  });

  it('redirects to invalid_reward_id without running the action for a malformed reward id', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(streamer as any);
    const action = vi.fn();
    const { req, res } = makeReqRes('not-a-uuid');
    await handleRewardDeleteAction(req, res, action, opts);
    expect(action).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith('/channel-points?error=invalid_reward_id');
  });

  it('runs the action and redirects to the success code', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(streamer as any);
    const action = vi.fn().mockResolvedValue(undefined);
    const { req, res } = makeReqRes();
    await handleRewardDeleteAction(req, res, action, opts);
    expect(action).toHaveBeenCalledWith(streamer, VALID_REWARD_ID);
    expect(res.redirect).toHaveBeenCalledWith('/channel-points?success=thing_deleted');
  });

  it('logs and redirects to the error code when the action throws', async () => {
    vi.mocked(getStreamerByDiscordId).mockResolvedValue(streamer as any);
    const action = vi.fn().mockRejectedValue(new Error('boom'));
    const { req, res } = makeReqRes();
    await handleRewardDeleteAction(req, res, action, opts);
    expect(opts.log.error).toHaveBeenCalledWith(opts.errorLogLabel, expect.any(Error));
    expect(res.redirect).toHaveBeenCalledWith('/channel-points?error=delete_failed');
  });
});

describe('parseHexColorField', () => {
  it('accepts a valid 6-digit hex color', () => {
    expect(parseHexColorField('#00E5CB')).toBe('#00E5CB');
  });

  it('trims surrounding whitespace before validating', () => {
    expect(parseHexColorField('  #00e5cb  ')).toBe('#00e5cb');
  });

  it('returns undefined for a blank value (no preference)', () => {
    expect(parseHexColorField('')).toBeUndefined();
  });

  it('returns undefined for undefined', () => {
    expect(parseHexColorField(undefined)).toBeUndefined();
  });

  it('returns null for an array (repeated field)', () => {
    expect(parseHexColorField(['#000000', '#111111'])).toBeNull();
  });

  it('returns null for a malformed color', () => {
    expect(parseHexColorField('not-a-color')).toBeNull();
  });

  it('returns null for a hex string missing the leading #', () => {
    expect(parseHexColorField('00E5CB')).toBeNull();
  });
});

describe('parseRoundToNearestField', () => {
  it('accepts 0 (off)', () => {
    expect(parseRoundToNearestField('0')).toBe(0);
  });

  it('accepts 5', () => {
    expect(parseRoundToNearestField('5')).toBe(5);
  });

  it('accepts 10', () => {
    expect(parseRoundToNearestField('10')).toBe(10);
  });

  it('defaults to 0 (off) when undefined, since the setting is optional', () => {
    expect(parseRoundToNearestField(undefined)).toBe(0);
  });

  it('defaults to 0 (off) for a blank string', () => {
    expect(parseRoundToNearestField('')).toBe(0);
  });

  it('rejects a value outside {0, 5, 10}', () => {
    expect(parseRoundToNearestField('7')).toBeNull();
  });

  it('rejects non-numeric input', () => {
    expect(parseRoundToNearestField('abc')).toBeNull();
  });

  it('rejects an array (repeated field)', () => {
    expect(parseRoundToNearestField(['5', '10'])).toBeNull();
  });
});

describe('effectiveCooldownSeconds', () => {
  it('returns the reward global cooldown when enabled', () => {
    expect(effectiveCooldownSeconds({ global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 120 } })).toBe(120);
  });

  it('falls back to the default when the reward has no global cooldown enabled', () => {
    expect(effectiveCooldownSeconds({ global_cooldown_setting: { is_enabled: false, global_cooldown_seconds: 999 } })).toBe(60);
  });
});

describe('parseRewardFields', () => {
  it('accepts a minimal valid form and defaults optional fields', () => {
    const result = parseRewardFields(VALID_REWARD_FORM);
    expect(result).toEqual({
      title: 'Cool Reward',
      cost: 200,
      prompt: undefined,
      is_enabled: false,
      background_color: undefined,
      is_user_input_required: false,
      is_max_per_stream_enabled: false,
      max_per_stream: undefined,
      is_max_per_user_per_stream_enabled: false,
      max_per_user_per_stream: undefined,
      is_global_cooldown_enabled: false,
      global_cooldown_seconds: undefined,
      should_redemptions_skip_request_queue: false,
    });
  });

  it('rejects a blank title', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, title: '  ' })).toBeNull();
  });

  it('rejects a title over 45 characters', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, title: 'x'.repeat(46) })).toBeNull();
  });

  it('rejects an invalid cost', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, cost: '0' })).toBeNull();
  });

  it('rejects a prompt over 200 characters', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, prompt: 'x'.repeat(201) })).toBeNull();
  });

  it('rejects user-input-required with a blank prompt', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, is_user_input_required: 'on', prompt: '' })).toBeNull();
  });

  it('accepts user-input-required with a non-blank prompt', () => {
    const result = parseRewardFields({ ...VALID_REWARD_FORM, is_user_input_required: 'on', prompt: 'Say something' });
    expect(result).not.toBeNull();
    expect(result?.is_user_input_required).toBe(true);
    expect(result?.prompt).toBe('Say something');
  });

  it('rejects a malformed background color', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, background_color: 'not-a-color' })).toBeNull();
  });

  it('rejects a per-stream limit enabled without a value', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, is_max_per_stream_enabled: 'on', max_per_stream: '' })).toBeNull();
  });

  it('accepts a per-stream limit enabled with a value', () => {
    const result = parseRewardFields({ ...VALID_REWARD_FORM, is_max_per_stream_enabled: 'on', max_per_stream: '3' });
    expect(result?.is_max_per_stream_enabled).toBe(true);
    expect(result?.max_per_stream).toBe(3);
  });

  it('rejects a per-user-per-stream limit enabled without a value', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, is_max_per_user_per_stream_enabled: 'on', max_per_user_per_stream: '' })).toBeNull();
  });

  it('rejects a global cooldown enabled without a value', () => {
    expect(parseRewardFields({ ...VALID_REWARD_FORM, is_global_cooldown_enabled: 'on', global_cooldown_seconds: '' })).toBeNull();
  });

  it('accepts a global cooldown enabled with a value', () => {
    const result = parseRewardFields({ ...VALID_REWARD_FORM, is_global_cooldown_enabled: 'on', global_cooldown_seconds: '60' });
    expect(result?.is_global_cooldown_enabled).toBe(true);
    expect(result?.global_cooldown_seconds).toBe(60);
  });
});

describe('parseRewardEdit', () => {
  const CURRENT = {
    id: VALID_REWARD_ID, title: 'Old Title', cost: 100, is_enabled: true, prompt: 'Old prompt', is_user_input_required: false,
    background_color: '#00E5CB', is_paused: false, is_in_stock: true, should_redemptions_skip_request_queue: false,
    max_per_stream_setting: { is_enabled: false, max_per_stream: 0 },
    max_per_user_per_stream_setting: { is_enabled: true, max_per_user_per_stream: 3 },
    global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 300 },
  };
  /** The form a browser submits for CURRENT: text prefilled, every checkbox in its current state. */
  const UNCHANGED = {
    title: 'Old Title', cost: '100', prompt: 'Old prompt', background_color: '#00e5cb', is_enabled: 'on',
    is_max_per_user_per_stream_enabled: 'on', max_per_user_per_stream: '3',
    is_global_cooldown_enabled: 'on', global_cooldown_seconds: '300',
  };

  it('returns no changes for the form of an untouched reward', () => {
    expect(parseRewardEdit(UNCHANGED, CURRENT)).toEqual({});
  });

  it('keeps the current value for every blank text field', () => {
    expect(parseRewardEdit({ ...UNCHANGED, title: '', cost: '', prompt: '', background_color: '' }, CURRENT)).toEqual({});
  });

  it('returns only the text fields that changed', () => {
    expect(parseRewardEdit({ ...UNCHANGED, title: ' New ', cost: '250', prompt: 'New prompt', background_color: '#112233' }, CURRENT))
      .toEqual({ title: 'New', cost: 250, prompt: 'New prompt', background_color: '#112233' });
  });

  it('rejects a supplied title, cost, prompt or colour that is invalid', () => {
    for (const bad of [{ title: 'x'.repeat(46) }, { cost: '0' }, { cost: 'abc' }, { prompt: 'x'.repeat(201) }, { background_color: 'red' }]) {
      expect(parseRewardEdit({ ...UNCHANGED, ...bad }, CURRENT), JSON.stringify(bad)).toBeNull();
    }
  });

  it('rejects a repeated title, cost or prompt instead of reading it as blank', () => {
    for (const field of ['title', 'cost', 'prompt']) {
      expect(parseRewardEdit({ ...UNCHANGED, [field]: ['a', 'b'] }, CURRENT), field).toBeNull();
    }
  });

  it('reads an unticked checkbox as off and returns the ones that changed', () => {
    const { is_enabled: _enabled, ...withoutEnabled } = UNCHANGED;
    expect(parseRewardEdit({ ...withoutEnabled, is_user_input_required: 'on', should_redemptions_skip_request_queue: 'on' }, CURRENT))
      .toEqual({ is_enabled: false, is_user_input_required: true, should_redemptions_skip_request_queue: true });
  });

  it('needs a prompt for viewer input, supplied or current', () => {
    expect(parseRewardEdit({ ...UNCHANGED, is_user_input_required: 'on' }, CURRENT)).toEqual({ is_user_input_required: true });
    expect(parseRewardEdit({ ...UNCHANGED, prompt: '', is_user_input_required: 'on' }, { ...CURRENT, prompt: '' })).toBeNull();
    expect(parseRewardEdit({ ...UNCHANGED, prompt: 'Now set', is_user_input_required: 'on' }, { ...CURRENT, prompt: '' }))
      .toEqual({ prompt: 'Now set', is_user_input_required: true });
  });

  it('switches a limit on with a number, off by unticking, or to a new number', () => {
    expect(parseRewardEdit({ ...UNCHANGED, is_max_per_stream_enabled: 'on', max_per_stream: '5' }, CURRENT))
      .toEqual({ is_max_per_stream_enabled: true, max_per_stream: 5 });
    const { is_global_cooldown_enabled: _off, ...withoutCooldown } = UNCHANGED;
    expect(parseRewardEdit(withoutCooldown, CURRENT)).toEqual({ is_global_cooldown_enabled: false });
    expect(parseRewardEdit({ ...UNCHANGED, max_per_user_per_stream: '4' }, CURRENT)).toEqual({ max_per_user_per_stream: 4 });
  });

  it('keeps the current number when a limit that is on has a blank number', () => {
    expect(parseRewardEdit({ ...UNCHANGED, max_per_user_per_stream: '', global_cooldown_seconds: '' }, CURRENT)).toEqual({});
  });

  it('rejects a limit that is on with a blank number when the reward has none, or an invalid one', () => {
    expect(parseRewardEdit({ ...UNCHANGED, is_max_per_stream_enabled: 'on', max_per_stream: '' }, CURRENT)).toBeNull();
    expect(parseRewardEdit({ ...UNCHANGED, max_per_user_per_stream: '0' }, CURRENT)).toBeNull();
    expect(parseRewardEdit({ ...UNCHANGED, global_cooldown_seconds: 'abc' }, CURRENT)).toBeNull();
  });

  it('rejects a repeated limit number instead of reading it as blank', () => {
    expect(parseRewardEdit({ ...UNCHANGED, max_per_user_per_stream: ['3', '4'] }, CURRENT)).toBeNull();
  });

  it('ignores the number of a limit that is off', () => {
    expect(parseRewardEdit({ ...UNCHANGED, max_per_stream: 'abc' }, CURRENT)).toEqual({});
  });
});
