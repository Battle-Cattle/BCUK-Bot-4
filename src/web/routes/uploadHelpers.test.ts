import { describe, it, expect, vi } from 'vitest';
import type { Response } from 'express';
import { cleanDisplayName, uploadDisplayName, redirectKnownUploadError } from './uploadHelpers';

describe('cleanDisplayName', () => {
  it('trims and caps at 100 characters, and gives blank for a non-string', () => {
    expect(cleanDisplayName('  Clap  ')).toBe('Clap');
    expect(cleanDisplayName('a'.repeat(150))).toHaveLength(100);
    expect(cleanDisplayName(['a'])).toBe('');
    expect(cleanDisplayName(undefined)).toBe('');
  });
});

describe('uploadDisplayName', () => {
  it('prefers the submitted name and falls back to the file name', () => {
    expect(uploadDisplayName('Mine', 'file.webm')).toBe('Mine');
    expect(uploadDisplayName('   ', ' file.webm ')).toBe('file.webm');
  });
});

describe('redirectKnownUploadError', () => {
  const codes = new Set(['invalid_file']);

  it('redirects with a code the flow reports', () => {
    const res = { redirect: vi.fn() } as unknown as Response;
    expect(redirectKnownUploadError(res, '/x', { code: 'invalid_file' }, codes)).toBe(true);
    expect(res.redirect).toHaveBeenCalledWith('/x?error=invalid_file');
  });

  it('leaves any other error to the caller', () => {
    const res = { redirect: vi.fn() } as unknown as Response;
    expect(redirectKnownUploadError(res, '/x', { code: 'ENOSPC' }, codes)).toBe(false);
    expect(redirectKnownUploadError(res, '/x', new Error('boom'), codes)).toBe(false);
    expect(res.redirect).not.toHaveBeenCalled();
  });
});
