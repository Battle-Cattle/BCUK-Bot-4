import { describe, it, expect, vi, afterEach } from 'vitest';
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

  describe('a refusal that began before the record was cleared', () => {
    afterEach(() => {
      vi.useRealTimers();
      clearClipScopeMissing(1005);
    });

    it('is ignored, because the refused token has since been replaced', () => {
      vi.useFakeTimers();
      vi.setSystemTime(10_000);
      const startedAt = Date.now();
      vi.setSystemTime(10_500);
      clearClipScopeMissing(1005);

      markClipScopeMissing(1005, startedAt);
      expect(hasClipScopeMissing(1005)).toBe(false);
    });

    it('still marks when the request began after the clear', () => {
      vi.useFakeTimers();
      vi.setSystemTime(20_000);
      clearClipScopeMissing(1005);
      markClipScopeMissing(1005, 20_100);
      expect(hasClipScopeMissing(1005)).toBe(true);
    });
  });
});
