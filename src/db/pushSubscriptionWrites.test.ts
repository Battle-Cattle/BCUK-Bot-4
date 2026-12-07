import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./pushSubscriptions', () => ({
  upsertPushSubscription: vi.fn(),
  deletePushSubscriptionByHash: vi.fn(),
  deleteUserPushSubscription: vi.fn(),
}));
vi.mock('./pushSubscriptionEvents', () => ({ notifyPushSubscriptionsChanged: vi.fn() }));

import {
  upsertPushSubscription as upsertRecord,
  deletePushSubscriptionByHash as deleteByHashRecord,
  deleteUserPushSubscription as deleteUserRecord,
} from './pushSubscriptions';
import { notifyPushSubscriptionsChanged } from './pushSubscriptionEvents';
import { upsertPushSubscription, deletePushSubscriptionByHash, deleteUserPushSubscription } from './pushSubscriptionWrites';

const INPUT = { endpoint: 'e', p256dh: 'p', auth: 'a', vapidKeyId: 'k', userAgentLabel: null };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(upsertRecord).mockResolvedValue(undefined);
  vi.mocked(deleteByHashRecord).mockResolvedValue(true);
  vi.mocked(deleteUserRecord).mockResolvedValue(false);
});

describe('push subscription write wrappers', () => {
  it('upsert passes its arguments through and notifies listeners', async () => {
    await upsertPushSubscription('1', INPUT);
    expect(upsertRecord).toHaveBeenCalledWith('1', INPUT);
    expect(notifyPushSubscriptionsChanged).toHaveBeenCalledTimes(1);
  });

  it('delete-by-hash returns the record result and notifies listeners', async () => {
    expect(await deletePushSubscriptionByHash('h')).toBe(true);
    expect(deleteByHashRecord).toHaveBeenCalledWith('h');
    expect(notifyPushSubscriptionsChanged).toHaveBeenCalledTimes(1);
  });

  it('delete-for-user returns the record result and notifies listeners', async () => {
    expect(await deleteUserPushSubscription('1', 'h')).toBe(false);
    expect(deleteUserRecord).toHaveBeenCalledWith('1', 'h');
    expect(notifyPushSubscriptionsChanged).toHaveBeenCalledTimes(1);
  });

  it('does not notify when the write fails', async () => {
    vi.mocked(upsertRecord).mockRejectedValue(new Error('db down'));
    await expect(upsertPushSubscription('1', INPUT)).rejects.toThrow('db down');
    expect(notifyPushSubscriptionsChanged).not.toHaveBeenCalled();
  });
});
