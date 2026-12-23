import { describe, it, expect } from 'vitest';
import { checkWelcomeMessage, WELCOME_MESSAGE_MAX_LENGTH } from './welcomeMessageValidation';

describe('checkWelcomeMessage', () => {
  it('returns an allowed message trimmed', () => {
    expect(checkWelcomeMessage('  Hello there! 👋  ')).toEqual({ ok: true, message: 'Hello there! 👋' });
  });

  it.each(['hi.there', 'wait...what', 'e.g. this', 'version 2.0', 'co-op time', 'and/or', 'stop.it'])('does not take %s for a link', (input) => {
    expect(checkWelcomeMessage(input)).toEqual({ ok: true, message: input });
  });

  it('counts length in characters, not UTF-16 units', () => {
    expect(checkWelcomeMessage('😀'.repeat(WELCOME_MESSAGE_MAX_LENGTH)).ok).toBe(true);
    expect(checkWelcomeMessage('a'.repeat(WELCOME_MESSAGE_MAX_LENGTH + 1))).toEqual({ ok: false, problem: 'too_long' });
  });

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['\u200B\u200D', 'empty'],
    ['!sr song', 'command'],
    ['/ban someone', 'command'],
    ['.timeout someone', 'command'],
    ['  /me waves', 'command'],
    ['hi @streamer', 'mention'],
    ['see https://example.test/x', 'link'],
    ['go to www.example', 'link'],
    ['buy at cheapviewers.com', 'link'],
    ['discord.gg/abc', 'link'],
    ['visit example.edu', 'link'],
    ['visit example.dev', 'link'],
    ['t.example/abc', 'link'],
    ['two\nlines', 'control_character'],
    ['right\u202Eleft', 'control_character'],
  ])('rejects %j as %s', (input, problem) => {
    expect(checkWelcomeMessage(input)).toEqual({ ok: false, problem });
  });
});
