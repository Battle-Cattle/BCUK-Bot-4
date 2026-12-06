import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from '../test-utils/loggerMock';

vi.mock('../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../shared/config', () => ({
  TWITCH_CLIENT_ID: 'test-client-id',
  TWITCH_CLIENT_SECRET: 'test-client-secret',
}));

import {
  createClip, getClip, waitForClip, ClipOfflineError, ClipMissingScopeError, ClipRateLimitError,
} from './twitchClips';

function mockResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    headers: { get: (key: string) => headers[key] ?? null },
  } as unknown as Response;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(globalThis, 'fetch');
});

describe('createClip', () => {
  it('POSTs to Create Clip with the user token and returns the clip id', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(202, { data: [{ id: 'abc', edit_url: 'x' }] }));
    await expect(createClip('123', 'utok')).resolves.toBe('abc');
    const [url, init] = vi.mocked(globalThis.fetch).mock.calls[0]!;
    expect(String(url)).toBe('https://api.twitch.tv/helix/clips?broadcaster_id=123');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer utok');
  });

  it('throws ClipOfflineError on 404', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(404, {}));
    await expect(createClip('123', 'u')).rejects.toBeInstanceOf(ClipOfflineError);
  });

  it.each([401, 403])('throws ClipMissingScopeError on %i', async (status) => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(status, {}));
    await expect(createClip('123', 'u')).rejects.toBeInstanceOf(ClipMissingScopeError);
  });

  it('throws ClipRateLimitError on 429 without retrying', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(429, {}));
    await expect(createClip('123', 'u')).rejects.toBeInstanceOf(ClipRateLimitError);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('throws a generic error on other failures and on an empty response', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(500, {}));
    await expect(createClip('123', 'u')).rejects.toThrow('createClip failed: 500');
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(202, { data: [] }));
    await expect(createClip('123', 'u')).rejects.toThrow('no clip id');
  });
});

describe('getClip', () => {
  it('returns the clip, or null while it is not readable', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(200, { data: [{ id: 'abc', url: 'https://clips.twitch.tv/abc' }] }));
    await expect(getClip('abc', 'u')).resolves.toEqual({ id: 'abc', url: 'https://clips.twitch.tv/abc' });
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(200, { data: [] }));
    await expect(getClip('abc', 'u')).resolves.toBeNull();
  });

  it('throws ClipRateLimitError on 429', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(429, {}));
    await expect(getClip('abc', 'u')).rejects.toBeInstanceOf(ClipRateLimitError);
  });

  it('throws on a non-OK response', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(401, {}));
    await expect(getClip('abc', 'u')).rejects.toThrow('getClip failed: 401');
  });
});

describe('waitForClip', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('returns the url once the clip appears', async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(mockResponse(200, { data: [] }))
      .mockResolvedValueOnce(mockResponse(200, { data: [{ id: 'abc', url: 'https://clips.twitch.tv/abc' }] }));
    const p = waitForClip('abc', 'u');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toBe('https://clips.twitch.tv/abc');
  });

  it('returns null at the 15 second deadline without the clip', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(mockResponse(200, { data: [] }));
    const p = waitForClip('abc', 'u');
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(p).resolves.toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledTimes(14);
  });

  it('keeps polling after a 429 and returns the clip once it appears', async () => {
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(mockResponse(429, {}))
      .mockResolvedValueOnce(mockResponse(200, { data: [{ id: 'abc', url: 'https://clips.twitch.tv/abc' }] }));
    const p = waitForClip('abc', 'u');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(p).resolves.toBe('https://clips.twitch.tv/abc');
  });

  it('rejects when a poll fails with a non-429 error', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(mockResponse(500, {}));
    const p = waitForClip('abc', 'u');
    const assertion = expect(p).rejects.toThrow('getClip failed: 500');
    await vi.advanceTimersByTimeAsync(1_000);
    await assertion;
  });

  it('never starts a lookup at the deadline and still returns at 15s', async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(mockResponse(429, {}));
    const p = waitForClip('abc', 'u');
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(p).resolves.toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledTimes(14);
  });

  it('cuts off a lookup that starts with under a second left and stays pending', async () => {
    // The first lookup (started at 1s) answers "not ready" at 13.2s, so the second starts at 14.2s with 800ms left.
    vi.mocked(globalThis.fetch)
      .mockImplementationOnce(() => new Promise((resolve) => {
        setTimeout(() => resolve(mockResponse(200, { data: [] })), 12_200);
      }))
      .mockReturnValueOnce(new Promise(() => undefined));
    let settledAt = -1;
    const start = Date.now();
    const p = waitForClip('abc', 'u').then((url) => { settledAt = Date.now() - start; return url; });
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(p).resolves.toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(settledAt).toBe(15_000);
  });

  it('gives up at exactly the deadline when a lookup is stuck', async () => {
    vi.mocked(globalThis.fetch).mockReturnValue(new Promise(() => undefined));
    const p = waitForClip('abc', 'u');
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(p).resolves.toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});
