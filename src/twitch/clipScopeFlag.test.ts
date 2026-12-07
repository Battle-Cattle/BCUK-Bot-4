import { describe, it, expect, afterEach } from 'vitest';
import { markClipScopeMissing, hasClipScopeMissing, clearClipScopeMissing, getClipScopeEpoch } from './clipScopeFlag';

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

  describe('a refusal that began before a clear', () => {
    afterEach(() => clearClipScopeMissing(1005));

    it('is ignored, even when both happen in the same millisecond', () => {
      const epoch = getClipScopeEpoch();
      clearClipScopeMissing(1006); // any record: the owner is not known when the epoch is noted

      markClipScopeMissing(1005, epoch);
      expect(hasClipScopeMissing(1005)).toBe(false);
    });

    it('still marks when the epoch was noted after the clear', () => {
      clearClipScopeMissing(1006);
      markClipScopeMissing(1005, getClipScopeEpoch());
      expect(hasClipScopeMissing(1005)).toBe(true);
    });

    it('marks by default, with the current epoch', () => {
      markClipScopeMissing(1005);
      expect(hasClipScopeMissing(1005)).toBe(true);
    });
  });
});
