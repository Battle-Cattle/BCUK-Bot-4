import { describe, it, expect, vi, beforeEach } from 'vitest';

const { logMock } = vi.hoisted(() => ({
  logMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../shared/logger', () => ({ createLogger: () => logMock }));
vi.mock('./twitchApiEventSub', () => ({
  createEventSubSubscription: vi.fn(),
  deleteEventSubSubscription: vi.fn(),
}));
vi.mock('../twitchUserTokens', () => ({ TwitchAuthError: class TwitchAuthError extends Error {} }));

import { ensureSubscription, clearAuthFailedSubs } from './twitchEventSubCreate';
import { createEventSubSubscription, deleteEventSubSubscription } from './twitchApiEventSub';
import { TwitchAuthError } from '../twitchUserTokens';

const spec = { type: 'channel.follow', version: '2', condition: { broadcaster_user_id: 'u' } };

beforeEach(() => {
  vi.clearAllMocks();
  clearAuthFailedSubs('ann');
  vi.mocked(createEventSubSubscription).mockResolvedValue('new-id');
  vi.mocked(deleteEventSubSubscription).mockResolvedValue(true);
});

describe('ensureSubscription', () => {
  it('reports an enabled subscription on the live session as kept, logging nothing', async () => {
    const out = await ensureSubscription('s', spec, 't', 'ann', { id: 'old', sessionId: 's', status: 'enabled' });

    expect(out).toEqual({ result: { kind: 'live', id: 'old', how: 'kept' }, deleted: false, replaced: false });
    expect(logMock.info).not.toHaveBeenCalled();
  });

  it('reports a replacement of a previous session’s subscription as created, with no INFO lines', async () => {
    const out = await ensureSubscription('s', spec, 't', 'ann', { id: 'old', sessionId: 'gone', status: 'enabled' });

    expect(out).toEqual({ result: { kind: 'live', id: 'new-id', how: 'created' }, deleted: true, replaced: true });
    expect(logMock.info).not.toHaveBeenCalled();
    expect(logMock.warn).not.toHaveBeenCalled();
  });

  it('treats an already-gone stale subscription as deleted but not replaced', async () => {
    vi.mocked(deleteEventSubSubscription).mockResolvedValue(false);

    const out = await ensureSubscription('s', spec, 't', 'ann', { id: 'old', sessionId: 'gone', status: 'enabled' });

    expect(out).toMatchObject({ deleted: true, replaced: false });
  });

  it('reports a 409 as existed, with no INFO line', async () => {
    vi.mocked(createEventSubSubscription).mockResolvedValue(null);

    const { result } = await ensureSubscription('s', spec, 't', 'ann', undefined);

    expect(result).toEqual({ kind: 'live', id: null, how: 'existed' });
    expect(logMock.info).not.toHaveBeenCalled();
  });

  it('warns when the subscription is on the live session but not enabled', async () => {
    await ensureSubscription('s', spec, 't', 'ann', { id: 'old', sessionId: 's', status: 'authorization_revoked' });

    expect(logMock.warn).toHaveBeenCalledWith(expect.stringContaining('bound to the live session but not enabled'));
  });

  it('logs a failed stale delete at ERROR and still creates', async () => {
    vi.mocked(deleteEventSubSubscription).mockRejectedValue(new Error('boom'));

    const out = await ensureSubscription('s', spec, 't', 'ann', { id: 'old', sessionId: 'gone', status: 'enabled' });

    expect(out).toEqual({ result: { kind: 'live', id: 'new-id', how: 'created' }, deleted: false, replaced: false });
    expect(logMock.error).toHaveBeenCalledWith(
      'Failed to delete stale channel.follow subscription for ann:', expect.any(Error),
    );
  });

  it('warns once when a create fails on auth', async () => {
    vi.mocked(createEventSubSubscription).mockRejectedValue(new TwitchAuthError('403'));

    const first = await ensureSubscription('s', spec, 't', 'ann', undefined);
    const second = await ensureSubscription('s', spec, 't', 'ann', undefined);

    expect([first.result, second.result]).toEqual([{ kind: 'auth' }, { kind: 'auth' }]);
    expect(logMock.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('authorization missing'));
  });
});
