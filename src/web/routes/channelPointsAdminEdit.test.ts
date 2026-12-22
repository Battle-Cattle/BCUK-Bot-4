import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db', () => ({ getStreamerByDiscordId: vi.fn(), DEFAULT_PRICING_COOLDOWN_SECONDS: 60 }));

import { parseRewardEdit } from './channelPointsAdminEdit';

const VALID_REWARD_ID = '12345678-1234-1234-8234-123456789abc';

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

  it('counts only a cost the streamer changed from the one the form showed', () => {
    const echoed = { ...UNCHANGED, cost: '900', original_cost: '900' };
    expect(parseRewardEdit(echoed, CURRENT)).toEqual({});
    expect(parseRewardEdit({ ...echoed, cost: '250' }, CURRENT)).toEqual({ cost: 250 });
    expect(parseRewardEdit({ ...echoed, original_cost: ['900', '900'] }, CURRENT)).toBeNull();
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
    // A limit that stays on with a new number sends its flag too: Twitch updates the pair together.
    expect(parseRewardEdit({ ...UNCHANGED, max_per_user_per_stream: '4' }, CURRENT))
      .toEqual({ is_max_per_user_per_stream_enabled: true, max_per_user_per_stream: 4 });
    expect(parseRewardEdit({ ...UNCHANGED, global_cooldown_seconds: '600' }, CURRENT))
      .toEqual({ is_global_cooldown_enabled: true, global_cooldown_seconds: 600 });
  });

  it('sends the flag and the number together when a limit is switched on without changing its number', () => {
    const withStoredNumber = { ...CURRENT, max_per_stream_setting: { is_enabled: false, max_per_stream: 5 } };
    expect(parseRewardEdit({ ...UNCHANGED, is_max_per_stream_enabled: 'on', max_per_stream: '5' }, withStoredNumber))
      .toEqual({ is_max_per_stream_enabled: true, max_per_stream: 5 });
    expect(parseRewardEdit({ ...UNCHANGED, is_max_per_stream_enabled: 'on', max_per_stream: '' }, withStoredNumber))
      .toEqual({ is_max_per_stream_enabled: true, max_per_stream: 5 });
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
