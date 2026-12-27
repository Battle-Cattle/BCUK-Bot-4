import { describe, it, expect } from 'vitest';
import { API_PERMISSIONS, COMPANION_PERMISSION, STREAMDECK_PERMISSIONS, isApiPermission } from './apiPermissions';

describe('apiPermissions', () => {
  it('gives a Stream Deck key the six permissions 0024 ports, never companion events', () => {
    expect(STREAMDECK_PERMISSIONS)
      .toEqual(['sfx.play', 'voice.control', 'commands.trigger', 'commands.manage', 'raffle.start', 'videos.play']);
    expect(API_PERMISSIONS).toEqual(expect.arrayContaining([...STREAMDECK_PERMISSIONS, COMPANION_PERMISSION]));
    expect(STREAMDECK_PERMISSIONS).not.toContain(COMPANION_PERMISSION);
  });

  it('recognises only known permissions', () => {
    expect(isApiPermission('sfx.play')).toBe(true);
    expect(isApiPermission('SFX.play')).toBe(false);
    expect(isApiPermission('admin')).toBe(false);
  });
});
