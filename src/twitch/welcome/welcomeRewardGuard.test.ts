import { describe, it, expect, vi } from 'vitest';

vi.mock('../../db', () => ({ getViewerWelcomeSettings: vi.fn() }));

import { runWelcomeExclusive } from './welcomeRewardGuard';
import { deferred } from '../../test-utils/deferredPromise';

describe('runWelcomeExclusive', () => {
  it('holds a streamer\'s next change until the earlier one finishes, but not another streamer\'s', async () => {
    const gate = deferred();
    const order: string[] = [];
    const first = runWelcomeExclusive(1, async () => { await gate.promise; order.push('save'); });
    const second = runWelcomeExclusive(1, async () => { order.push('delete'); });
    await runWelcomeExclusive(2, async () => { order.push('other'); });
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['other', 'save', 'delete']);
  });
});
