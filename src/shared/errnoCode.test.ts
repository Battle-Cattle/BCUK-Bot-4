import { describe, it, expect } from 'vitest';
import { errnoCode } from './errnoCode';

describe('errnoCode', () => {
  it('returns a string code from an Error or a plain object', () => {
    expect(errnoCode(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe('ENOENT');
    expect(errnoCode({ code: 'EEXIST' })).toBe('EEXIST');
  });

  it('returns undefined when there is no string code', () => {
    for (const err of [new Error('x'), { code: 5 }, 'ENOENT', null, undefined]) expect(errnoCode(err)).toBeUndefined();
  });
});
