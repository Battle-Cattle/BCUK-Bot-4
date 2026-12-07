import { describe, it, expect, afterEach } from 'vitest';
import { markClipScopeMissing, hasClipScopeMissing, clearClipScopeMissing, getClipScopeSequence } from './clipScopeFlag';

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
    afterEach(() => {
      clearClipScopeMissing(1005);
      clearClipScopeMissing(1006);
    });

    it('is ignored when the same streamer was cleared since, even in the same millisecond', () => {
      const sequence = getClipScopeSequence(1005);
      clearClipScopeMissing(1005);

      markClipScopeMissing(1005, sequence);
      expect(hasClipScopeMissing(1005)).toBe(false);
    });

    it('is kept when only another streamer was cleared', () => {
      const sequence = getClipScopeSequence(1005);
      clearClipScopeMissing(1006);

      markClipScopeMissing(1005, sequence);
      expect(hasClipScopeMissing(1005)).toBe(true);
    });

    it('still marks when the sequence was noted after the clear', () => {
      clearClipScopeMissing(1005);
      markClipScopeMissing(1005, getClipScopeSequence(1005));
      expect(hasClipScopeMissing(1005)).toBe(true);
    });

    it('marks by default, with the current sequence', () => {
      markClipScopeMissing(1005);
      expect(hasClipScopeMissing(1005)).toBe(true);
    });
  });
});
