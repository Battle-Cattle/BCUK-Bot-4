import { describe, it, expect } from 'vitest';
import { markClipScopeMissing, hasClipScopeMissing, clearClipScopeMissing } from './clipScopeFlag';

describe('clipScopeFlag', () => {
  it('is unset until marked', () => {
    expect(hasClipScopeMissing(1001)).toBe(false);
  });

  it('marks and clears one streamer without touching another', () => {
    markClipScopeMissing(1002);
    markClipScopeMissing(1003);
    expect(hasClipScopeMissing(1002)).toBe(true);
    clearClipScopeMissing(1002);
    expect(hasClipScopeMissing(1002)).toBe(false);
    expect(hasClipScopeMissing(1003)).toBe(true);
    clearClipScopeMissing(1003);
  });

  it('clearing an unmarked streamer is a no-op', () => {
    expect(() => clearClipScopeMissing(1004)).not.toThrow();
  });
});
