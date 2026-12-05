import { describe, it, expect, vi } from 'vitest';
import { mockLogger } from '../test-utils/loggerMock';

vi.mock('../shared/logger', () => ({ createLogger: mockLogger }));

import { onPushSubscriptionsChanged, notifyPushSubscriptionsChanged } from './pushSubscriptionEvents';

describe('push subscription events', () => {
  it('calls every listener, and stops calling one once it is removed', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onPushSubscriptionsChanged(a);
    const offB = onPushSubscriptionsChanged(b);
    notifyPushSubscriptionsChanged();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    notifyPushSubscriptionsChanged();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    offB();
  });

  it('keeps going when a listener throws', () => {
    const after = vi.fn();
    const offs = [
      onPushSubscriptionsChanged(() => { throw new Error('boom'); }),
      onPushSubscriptionsChanged(after),
    ];
    expect(() => notifyPushSubscriptionsChanged()).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    offs.forEach((off) => off());
  });
});
