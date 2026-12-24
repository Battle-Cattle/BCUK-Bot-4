import { describe, it, expect, vi, beforeEach } from 'vitest';

const keys = vi.hoisted(() => vi.fn());
vi.mock('./viewerWelcome', () => ({
  listEnabledViewerWelcomeKeys: keys,
  saveRedeemedViewerWelcome: vi.fn(async () => {}),
  deleteViewerWelcome: vi.fn(async () => true),
  enableViewerWelcomes: vi.fn(async () => true),
  disableViewerWelcomes: vi.fn(async () => {}),
  adoptViewerWelcomeAccount: vi.fn(async () => true),
}));

import { hasViewerWelcome, invalidateViewerWelcomeCache } from './viewerWelcomeCache';
import { saveRedeemedViewerWelcome, deleteViewerWelcome, enableViewerWelcomes, disableViewerWelcomes, adoptViewerWelcomeAccount } from './viewerWelcomeWrites';

beforeEach(() => {
  vi.clearAllMocks();
  invalidateViewerWelcomeCache();
  keys.mockResolvedValue([{ streamerId: 5, twitchUserId: '42' }, { streamerId: 5, twitchUserId: '43' }]);
});

describe('viewer welcome cache', () => {
  it('answers from one load, per streamer', async () => {
    await expect(hasViewerWelcome(5, '42')).resolves.toBe(true);
    await expect(hasViewerWelcome(5, '43')).resolves.toBe(true);
    await expect(hasViewerWelcome(5, '99')).resolves.toBe(false);
    await expect(hasViewerWelcome(6, '42')).resolves.toBe(false);
    expect(keys).toHaveBeenCalledOnce();
  });

  it.each([
    ['a redemption', () => saveRedeemedViewerWelcome(5, { twitchUserId: '42', twitchLogin: 'v', displayName: 'V', message: 'hi', redeemedAt: new Date(0) }, 'acct')],
    ['a removal', () => deleteViewerWelcome(5, '42', 'hi')],
    ['an account change', () => adoptViewerWelcomeAccount(5, 'new-account')],
    ['switching on', () => enableViewerWelcomes(5, 'rwd', 'acct')],
    ['switching off', () => disableViewerWelcomes(5)],
  ])('reloads after %s', async (_label, write) => {
    await hasViewerWelcome(5, '42');
    keys.mockResolvedValue([]);
    await write();
    await expect(hasViewerWelcome(5, '42')).resolves.toBe(false);
  });
});

describe('viewer welcome cache before its first load succeeds', () => {
  it('says nobody has a welcome when the database cannot be read', async () => {
    vi.resetModules();
    keys.mockRejectedValue(new Error('db down'));
    const fresh = await import('./viewerWelcomeCache.js');
    await expect(fresh.hasViewerWelcome(5, '42')).resolves.toBe(false);
  });
});
