import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { log } = vi.hoisted(() => ({ log: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock('../db', () => ({ touchApiKeys: vi.fn(), deleteDeadApiKeys: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => log }));
vi.mock('./routes/companionEvents', () => ({ connectedCompanionKeyIds: () => [3, 5] }));

import { startApiKeyMaintenance, stopApiKeyMaintenance } from './apiKeyMaintenance';
import { deleteDeadApiKeys, touchApiKeys } from '../db';

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(touchApiKeys).mockResolvedValue();
  vi.mocked(deleteDeadApiKeys).mockResolvedValue(0);
});

afterEach(() => {
  stopApiKeyMaintenance();
  vi.useRealTimers();
});

describe('API key maintenance', () => {
  it('runs at once and then hourly, until stopped', async () => {
    startApiKeyMaintenance();
    startApiKeyMaintenance();
    await vi.advanceTimersByTimeAsync(0);
    expect(touchApiKeys).toHaveBeenCalledExactlyOnceWith([3, 5]);
    expect(deleteDeadApiKeys).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(HOUR);
    expect(touchApiKeys).toHaveBeenCalledTimes(2);

    stopApiKeyMaintenance();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(touchApiKeys).toHaveBeenCalledTimes(2);
  });

  it('still deletes when recording use fails, and logs both kinds of failure', async () => {
    vi.mocked(touchApiKeys).mockRejectedValue(new Error('db down'));
    vi.mocked(deleteDeadApiKeys).mockRejectedValue(new Error('db down'));

    startApiKeyMaintenance();
    await vi.advanceTimersByTimeAsync(0);

    expect(deleteDeadApiKeys).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledTimes(2);
  });

  it('says how many keys it deleted', async () => {
    vi.mocked(deleteDeadApiKeys).mockResolvedValue(2);

    startApiKeyMaintenance();
    await vi.advanceTimersByTimeAsync(0);

    expect(log.info).toHaveBeenCalledWith(expect.stringContaining('2 API key(s)'));
  });
});
