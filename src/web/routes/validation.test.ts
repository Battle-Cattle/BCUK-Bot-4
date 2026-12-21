import { describe, it, expect } from 'vitest';
import {
  parsePositiveIntId,
  parseJsonIdField,
  parseIntField,
  parseDecimalField,
  MAX_INT_COLUMN_VALUE,
  parseCheckboxField,
  trimField,
  normalizeRequiredText,
  normalizeSingleTokenRequiredText,
  normalizeDiscordId,
  parseDiscordIdList,
  filterQueryParam,
  parseRewardIdParam,
  toStringArray,
  parseAlertDurationMs,
  parseDigitsField,
} from './validation';

describe('parseCheckboxField', () => {
  it('returns true when the value is "on"', () => {
    expect(parseCheckboxField('on')).toBe(true);
  });

  it('returns false when undefined (checkbox unchecked)', () => {
    expect(parseCheckboxField(undefined)).toBe(false);
  });

  it('returns false for an array (repeated field)', () => {
    expect(parseCheckboxField(['on', 'on'])).toBe(false);
  });

  it('returns false for any other string value', () => {
    expect(parseCheckboxField('off')).toBe(false);
  });
});

describe('parsePositiveIntId', () => {
  it('returns null for undefined', () => {
    expect(parsePositiveIntId(undefined)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(parsePositiveIntId('')).toBeNull();
  });

  it('returns null for a non-numeric string', () => {
    expect(parsePositiveIntId('abc')).toBeNull();
  });

  it('returns null for zero', () => {
    expect(parsePositiveIntId('0')).toBeNull();
  });

  it('returns null for a negative number string', () => {
    expect(parsePositiveIntId('-1')).toBeNull();
  });

  it('returns the parsed number for a valid positive integer string', () => {
    expect(parsePositiveIntId('42')).toBe(42);
  });

  it('returns null for a single-element array (repeated field)', () => {
    expect(parsePositiveIntId(['7'])).toBeNull();
  });

  it('returns null for a multi-element array (repeated field)', () => {
    expect(parsePositiveIntId(['3', '9'])).toBeNull();
  });
});

describe('parseJsonIdField', () => {
  it.each([[7, 7], ['7', 7], [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], ['007', 7]])('accepts %j as %i', (value, expected) => {
    expect(parseJsonIdField(value)).toBe(expected);
  });

  it.each([
    ['1e3'], ['0x10'], [' 7 '], ['7 '], ['+7'], ['-1'], ['0'], ['1.5'], [''], ['abc'],
    [0], [-1], [1.5], [1e21], [Number.MAX_SAFE_INTEGER + 1], [NaN], [Infinity],
    [undefined], [null], [true], [['7']], [{ id: 7 }], ['9007199254740993'],
  ])('rejects %j', (value) => {
    expect(parseJsonIdField(value)).toBeNull();
  });
});

describe('parseIntField', () => {
  it('accepts a value at either bound', () => {
    expect(parseIntField('60', 60, 100)).toBe(60);
    expect(parseIntField('100', 60, 100)).toBe(100);
  });

  it('rejects a value outside the bounds', () => {
    expect(parseIntField('59', 60, 100)).toBeNull();
    expect(parseIntField('101', 60, 100)).toBeNull();
  });

  it('caps at the INT column maximum when given it', () => {
    expect(parseIntField(String(MAX_INT_COLUMN_VALUE), 0, MAX_INT_COLUMN_VALUE)).toBe(MAX_INT_COLUMN_VALUE);
    expect(parseIntField(String(MAX_INT_COLUMN_VALUE + 1), 0, MAX_INT_COLUMN_VALUE)).toBeNull();
  });

  it('defaults the upper bound to the largest safe integer', () => {
    expect(parseIntField(String(Number.MAX_SAFE_INTEGER), 0)).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseIntField('99999999999999999999', 0)).toBeNull();
  });

  it.each(['', ' 5', '5 ', '-5', '+5', '5.0', '1e3', '0x10', 'abc'])('rejects %j as not plain digits', (value) => {
    expect(parseIntField(value, 0)).toBeNull();
  });

  it('rejects undefined and repeated fields', () => {
    expect(parseIntField(undefined, 0)).toBeNull();
    expect(parseIntField(['5'], 0)).toBeNull();
  });
});

describe('parseDecimalField', () => {
  it('accepts the bound itself when inclusive', () => {
    expect(parseDecimalField('0', { min: 0 })).toBe(0);
  });

  it('rejects the bound itself when exclusive', () => {
    expect(parseDecimalField('0', { min: 0, exclusive: true })).toBeNull();
  });

  it('accepts a decimal above the bound', () => {
    expect(parseDecimalField('4.5', { min: 0 })).toBe(4.5);
    expect(parseDecimalField('1.5', { min: 0, exclusive: true })).toBe(1.5);
  });

  it('rejects a value below the bound', () => {
    expect(parseDecimalField('-1', { min: 0 })).toBeNull();
    expect(parseDecimalField('-1', { min: 0, exclusive: true })).toBeNull();
  });

  it('rejects non-finite input', () => {
    expect(parseDecimalField('abc', { min: 0 })).toBeNull();
    expect(parseDecimalField('Infinity', { min: 0 })).toBeNull();
  });

  it('rejects undefined and repeated fields', () => {
    expect(parseDecimalField(undefined, { min: 0 })).toBeNull();
    expect(parseDecimalField(['1', '2'], { min: 0 })).toBeNull();
  });

  it('rejects empty and whitespace-only input instead of coercing it to 0', () => {
    expect(parseDecimalField('', { min: 0 })).toBeNull();
    expect(parseDecimalField('   ', { min: 0 })).toBeNull();
  });
});

describe('trimField', () => {
  it('returns empty string for undefined', () => {
    expect(trimField(undefined)).toBe('');
  });

  it('trims leading and trailing whitespace', () => {
    expect(trimField('  hello  ')).toBe('hello');
  });

  it('returns the value unchanged when already trimmed', () => {
    expect(trimField('hello')).toBe('hello');
  });

  it('returns empty string for a whitespace-only string', () => {
    expect(trimField('   ')).toBe('');
  });

  it('returns empty string for an array (Express duplicate-param value)', () => {
    expect(trimField(['a', 'b'])).toBe('');
  });

  it('returns empty string for null', () => {
    expect(trimField(null)).toBe('');
  });
});

describe('normalizeRequiredText', () => {
  it('returns null for undefined', () => {
    expect(normalizeRequiredText(undefined)).toBeNull();
  });

  it('returns null for a non-string (number)', () => {
    expect(normalizeRequiredText(42 as unknown as string)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(normalizeRequiredText('')).toBeNull();
  });

  it('returns null for a whitespace-only string', () => {
    expect(normalizeRequiredText('   ')).toBeNull();
  });

  it('trims and returns a valid string', () => {
    expect(normalizeRequiredText('  hello  ')).toBe('hello');
  });

  it('returns the value unchanged when already trimmed', () => {
    expect(normalizeRequiredText('hello world')).toBe('hello world');
  });
});

describe('normalizeSingleTokenRequiredText', () => {
  it('returns null for undefined', () => {
    expect(normalizeSingleTokenRequiredText(undefined)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(normalizeSingleTokenRequiredText('')).toBeNull();
  });

  it('returns null for a whitespace-only string', () => {
    expect(normalizeSingleTokenRequiredText('   ')).toBeNull();
  });

  it('returns null for a string with internal whitespace', () => {
    expect(normalizeSingleTokenRequiredText('hello world')).toBeNull();
  });

  it('returns null for a string with leading/trailing whitespace that reveals a space', () => {
    expect(normalizeSingleTokenRequiredText('  a b  ')).toBeNull();
  });

  it('lowercases and returns a single-token string', () => {
    expect(normalizeSingleTokenRequiredText('!Clap')).toBe('!clap');
  });

  it('trims surrounding whitespace before checking for tokens', () => {
    expect(normalizeSingleTokenRequiredText('  !cmd  ')).toBe('!cmd');
  });

  it('returns null for a trigger containing angle brackets', () => {
    expect(normalizeSingleTokenRequiredText('!<test>')).toBeNull();
  });

  it('returns null for a trigger containing an ampersand', () => {
    expect(normalizeSingleTokenRequiredText('!test&me')).toBeNull();
  });

  it('returns null for a trigger with only a prefix character', () => {
    expect(normalizeSingleTokenRequiredText('!')).toBeNull();
  });

  it('accepts a #-prefixed trigger', () => {
    expect(normalizeSingleTokenRequiredText('#BlameAndy')).toBe('#blameandy');
  });

  it.each(['hello', '?help', '@cmd', '9b964edf'])('returns null for %o, which has no ! or # prefix', (value) => {
    expect(normalizeSingleTokenRequiredText(value)).toBeNull();
  });

  it('allows valid triggers with hyphens and underscores', () => {
    expect(normalizeSingleTokenRequiredText('!my-cmd_1')).toBe('!my-cmd_1');
  });

  it('returns null for a trigger containing quote characters', () => {
    expect(normalizeSingleTokenRequiredText("!it's")).toBeNull();
    expect(normalizeSingleTokenRequiredText('!say"hi"')).toBeNull();
  });
});

describe('normalizeDiscordId', () => {
  it('returns null for undefined', () => {
    expect(normalizeDiscordId(undefined)).toBeNull();
  });

  it('returns null for a non-string', () => {
    expect(normalizeDiscordId(123)).toBeNull();
  });

  it('returns null for a repeated field arriving as an array', () => {
    expect(normalizeDiscordId(['12345678901234567', '12345678901234568'])).toBeNull();
  });

  it('returns null for a string that is too short (< 17 digits)', () => {
    expect(normalizeDiscordId('1234567890123456')).toBeNull();
  });

  it('returns null for a string that is too long (> 20 digits)', () => {
    expect(normalizeDiscordId('123456789012345678901')).toBeNull();
  });

  it('returns null for a non-numeric string', () => {
    expect(normalizeDiscordId('abcdefghijklmnopqrs')).toBeNull();
  });

  it('returns the trimmed id for a valid 17-digit ID', () => {
    expect(normalizeDiscordId('12345678901234567')).toBe('12345678901234567');
  });

  it('returns the trimmed id for a valid 20-digit ID', () => {
    expect(normalizeDiscordId('12345678901234567890')).toBe('12345678901234567890');
  });

  it('trims surrounding whitespace before validating', () => {
    expect(normalizeDiscordId('  12345678901234567  ')).toBe('12345678901234567');
  });
});

describe('filterQueryParam', () => {
  const ALLOWED = new Set(['known_error', 'another_error']);

  it('returns the value when it is in the allowed set', () => {
    expect(filterQueryParam('known_error', ALLOWED)).toBe('known_error');
  });

  it('returns null for a string not in the allowed set', () => {
    expect(filterQueryParam('<script>alert(1)</script>', ALLOWED)).toBeNull();
  });

  it('returns null for an array (Express duplicate-param value)', () => {
    expect(filterQueryParam(['known_error', 'x'], ALLOWED)).toBeNull();
  });

  it('returns null for undefined', () => {
    expect(filterQueryParam(undefined, ALLOWED)).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(filterQueryParam('', ALLOWED)).toBeNull();
  });

  it('returns null when the allowed set is empty', () => {
    expect(filterQueryParam('known_error', new Set())).toBeNull();
  });
});

describe('parseRewardIdParam', () => {
  const VALID_REWARD_ID = '12345678-1234-1234-8234-123456789abc';

  it('accepts a valid UUID', () => {
    expect(parseRewardIdParam(VALID_REWARD_ID)).toBe(VALID_REWARD_ID);
  });

  it('rejects an array (repeated param)', () => {
    expect(parseRewardIdParam([VALID_REWARD_ID, VALID_REWARD_ID])).toBeNull();
  });

  it('rejects a missing param', () => {
    expect(parseRewardIdParam(undefined)).toBeNull();
  });

  it('rejects a malformed string', () => {
    expect(parseRewardIdParam('not-a-uuid')).toBeNull();
  });
});

describe('parseDiscordIdList', () => {
  const A = '123456789012345678';
  const B = '223456789012345678';

  it('wraps a single submitted ID in a list', () => {
    expect(parseDiscordIdList(A)).toEqual([A]);
  });

  it('keeps an array of IDs in submission order', () => {
    expect(parseDiscordIdList([B, A])).toEqual([B, A]);
  });

  it('returns an empty list for an absent or empty field', () => {
    expect(parseDiscordIdList(undefined)).toEqual([]);
    expect(parseDiscordIdList('')).toEqual([]);
  });

  it('trims IDs and drops invalid or non-string entries', () => {
    expect(parseDiscordIdList([` ${A} `, 'not-an-id', 42, B])).toEqual([A, B]);
  });
});

// ─── toStringArray ────────────────────────────────────────────────────────────

describe('toStringArray', () => {
  it('returns the array unchanged when given an array', () => {
    expect(toStringArray(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it('wraps a string in a single-element array', () => {
    expect(toStringArray('hello')).toEqual(['hello']);
  });

  it('returns an empty array for undefined', () => {
    expect(toStringArray(undefined)).toEqual([]);
  });

  it('returns an empty array for an empty string', () => {
    expect(toStringArray('')).toEqual([]);
  });

  it('preserves an empty array input', () => {
    expect(toStringArray([])).toEqual([]);
  });
});

describe('parseAlertDurationMs', () => {
  it('converts seconds to ms, clamped to 1-60s', () => {
    expect(parseAlertDurationMs('4.5')).toBe(4500);
    expect(parseAlertDurationMs('999')).toBe(60000);
    expect(parseAlertDurationMs('0')).toBe(1000);
  });

  it('uses the 6s default for a blank, whitespace, missing or non-numeric value, not 1s', () => {
    for (const v of ['', '   ', undefined, null, 'abc', ['5']]) expect(parseAlertDurationMs(v)).toBe(6000);
  });

  it('rejects number forms other than a plain decimal', () => {
    for (const v of ['1e3', '0x10', ' 7 ', '-5', '+5', 'Infinity', '.']) expect(parseAlertDurationMs(v)).toBe(6000);
    expect(parseAlertDurationMs('.5')).toBe(1000);
    expect(parseAlertDurationMs('7.')).toBe(7000);
    expect(parseAlertDurationMs('9'.repeat(400))).toBe(6000);
  });
});

describe('parseDigitsField', () => {
  it('accepts plain digits up to the length cap, leading zeros counting towards it', () => {
    expect(parseDigitsField('0', 4)).toBe(0);
    expect(parseDigitsField('9999', 4)).toBe(9999);
    expect(parseDigitsField('00001', 4)).toBeNull();
  });

  it('rejects other number forms, blanks and repeated fields', () => {
    for (const v of ['1e3', '0x10', ' 7 ', '', '-1', ['1'], 7, undefined]) expect(parseDigitsField(v, 15)).toBeNull();
  });
});
