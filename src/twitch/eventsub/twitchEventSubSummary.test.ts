import { describe, it, expect } from 'vitest';
import { formatSubscribeSummary, newSubscribeTally, recordAttempt, type SubscribeTally } from './twitchEventSubSummary';

/**
 * Formats a pass of the streamer `ann` on a long session id.
 * @param tally - Fields to set on an empty tally.
 * @param desired - Types wanted.
 * @param pruned - Unwanted subscriptions deleted.
 */
function summarise(tally: Partial<SubscribeTally>, desired: number, pruned = 0) {
  return formatSubscribeSummary({
    name: 'ann', sessionId: 'abcdefghijklmnop', desired, tally: { ...newSubscribeTally(), ...tally }, pruned,
  });
}

describe('recordAttempt', () => {
  it('counts each result under its own field and lists the failures', () => {
    const tally = newSubscribeTally();
    recordAttempt(tally, 'a', { kind: 'live', id: '1', how: 'created' }, true);
    recordAttempt(tally, 'b', { kind: 'live', id: '2', how: 'kept' }, false);
    recordAttempt(tally, 'c', { kind: 'live', id: null, how: 'existed' }, false);
    recordAttempt(tally, 'd', { kind: 'auth' }, false);
    recordAttempt(tally, 'e', { kind: 'transient' }, true);

    expect(tally).toEqual({
      created: 1, kept: 1, existed: 1, replaced: 2,
      failed: [{ type: 'd', kind: 'auth' }, { type: 'e', kind: 'transient' }],
    });
  });
});

describe('formatSubscribeSummary', () => {
  it('logs an all-kept pass at DEBUG', () => {
    expect(summarise({ kept: 14 }, 14)).toEqual({
      level: 'debug',
      message: 'ann: subscribed 14/14 on session abcdefghijkl (0 created, 14 kept, 0 already existed)',
    });
  });

  it('logs a pass recreated after a reconnect at INFO', () => {
    expect(summarise({ created: 14, replaced: 14 }, 14)).toEqual({
      level: 'info',
      message: 'ann: subscribed 14/14 on session abcdefghijkl (14 created, 0 kept, 0 already existed) — deleted 14 stale',
    });
  });

  it('logs a pass of only 409s at DEBUG', () => {
    expect(summarise({ existed: 3 }, 3).level).toBe('debug');
  });

  it('counts a 409 and reports pruned subscriptions', () => {
    const { level, message } = summarise({ created: 11, kept: 2, existed: 1, replaced: 11 }, 14, 2);

    expect(level).toBe('info');
    expect(message).toContain('14/14');
    expect(message).toContain('11 created, 2 kept, 1 already existed');
    expect(message).toContain('— deleted 11 stale, pruned 2 unwanted/duplicate');
  });

  it('logs at INFO when the only change is a prune', () => {
    expect(summarise({ kept: 3 }, 3, 1).level).toBe('info');
  });

  it('names an auth failure at WARN', () => {
    const { level, message } = summarise({ kept: 1, failed: [{ type: 'channel.raid', kind: 'auth' }] }, 2);

    expect(level).toBe('warn');
    expect(message).toContain('1/2');
    expect(message).toContain('— failed: channel.raid (auth, user must reconnect Twitch)');
  });

  it('logs at ERROR when any failure is transient, naming every failed type', () => {
    const { level, message } = summarise({
      failed: [{ type: 'channel.follow', kind: 'transient' }, { type: 'channel.raid', kind: 'auth' }],
    }, 2);

    expect(level).toBe('error');
    expect(message).toContain('0/2');
    expect(message).toContain('channel.follow (transient), channel.raid (auth, user must reconnect Twitch)');
  });
});
