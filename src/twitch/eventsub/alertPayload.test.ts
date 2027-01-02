import { describe, it, expect } from 'vitest';
import { alertAssetUrl, alertConfigAppearance, buildAlertPayload } from './alertPayload';

const appearance = alertConfigAppearance({
  id: 1,
  streamer_id: 7,
  event_type: 'follow',
  enabled: true,
  message_template: 'Hi {display_name} {typo}',
  image_filename: 'boom.gif',
  sound_filename: null,
  duration_ms: 4000,
  text_animation: 'wave',
});

describe('buildAlertPayload', () => {
  it('keeps an unknown placeholder in "keep" mode and resolves the asset URLs', () => {
    expect(buildAlertPayload('follow', 7, appearance, { display_name: 'Ann' }, 'keep')).toEqual({
      type: 'follow',
      message: 'Hi Ann {typo}',
      imageUrl: '/alerts/assets/7/boom.gif',
      soundUrl: null,
      durationMs: 4000,
      textAnimation: 'wave',
    });
  });

  it('blanks an unknown placeholder in "empty" mode', () => {
    const payload = buildAlertPayload('advanced_command', 7, appearance, { display_name: 'Ann' }, 'empty');
    expect(payload.message).toBe('Hi Ann ');
  });
});

describe('alertAssetUrl', () => {
  it('builds the asset URL for a stored filename', () => {
    expect(alertAssetUrl(7, 'boom.gif')).toBe('/alerts/assets/7/boom.gif');
  });

  it('returns null when there is no asset', () => {
    expect(alertAssetUrl(7, null)).toBeNull();
  });
});
