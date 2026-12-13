import { describe, expect, it } from 'vitest';
import { isUploadId, parseDeclaration } from './chunkedUploadDeclaration';

describe('parseDeclaration', () => {
  it('accepts a name, numeric size and type, keeping only the base name', () => {
    expect(parseDeclaration({ name: '../x/clip.mov', size: '12', type: 'video/quicktime' }))
      .toEqual({ name: 'clip.mov', size: 12, type: 'video/quicktime' });
  });

  it('rejects missing names and non-positive or fractional sizes', () => {
    expect(parseDeclaration({ name: '', size: 1 })).toBeNull();
    expect(parseDeclaration({ name: 'a', size: 0 })).toBeNull();
    expect(parseDeclaration({ name: 'a', size: 1.5 })).toBeNull();
    expect(parseDeclaration(null)).toBeNull();
  });
});

describe('parseDeclaration limits', () => {
  it('enforces the 255-character name limit', () => {
    expect(parseDeclaration({ name: 'a'.repeat(255), size: 1 })).not.toBeNull();
    expect(parseDeclaration({ name: 'a'.repeat(256), size: 1 })).toBeNull();
  });

  it('enforces the 127-character type limit and treats a non-string type as empty', () => {
    expect(parseDeclaration({ name: 'a', size: 1, type: 'a'.repeat(127) })).not.toBeNull();
    expect(parseDeclaration({ name: 'a', size: 1, type: 'a'.repeat(128) })).toBeNull();
    expect(parseDeclaration({ name: 'a', size: 1, type: 5 })).toEqual({ name: 'a', size: 1, type: '' });
  });

  it.each(['/', '.', '..', 'a/..', '/..'])('rejects the name %j, which has no usable base name', (name) => {
    expect(parseDeclaration({ name, size: 1 })).toBeNull();
  });

  it.each(['1e3', '0x10', ' 12 ', '+5', '1.5', '-3', ''])('rejects the string size %j', (size) => {
    expect(parseDeclaration({ name: 'a', size })).toBeNull();
  });

  it('rejects an unsafe-integer size and non-numeric sizes', () => {
    expect(parseDeclaration({ name: 'a', size: Number.MAX_SAFE_INTEGER + 1 })).toBeNull();
    expect(parseDeclaration({ name: 'a', size: String(Number.MAX_SAFE_INTEGER + 1) })).toBeNull();
    expect(parseDeclaration({ name: 'a', size: null })).toBeNull();
  });

  it('accepts a plain decimal string size', () => {
    expect(parseDeclaration({ name: 'a', size: '007' })).toEqual({ name: 'a', size: 7, type: '' });
  });
});

describe('isUploadId', () => {
  it('accepts only UUIDs', () => {
    expect(isUploadId('0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
    expect(isUploadId('../etc/passwd')).toBe(false);
  });
});
