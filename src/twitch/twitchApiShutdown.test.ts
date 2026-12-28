import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockLogger } from '../test-utils/loggerMock';

vi.mock('../shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('../shared/config', () => ({
  TWITCH_CLIENT_ID: 'test-client-id',
  TWITCH_CLIENT_SECRET: 'test-client-secret',
}));

// The shutdown cut is one-way for the life of a module, so each test loads a fresh one.
let api: typeof import('./twitchApi');

/** A request Twitch never answers on its own: it settles only when the signal fires, as `fetch` does. */
function hang(_url: unknown, init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal as AbortSignal;
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetModules();
  api = await import('./twitchApi.js');
});

describe('abortTwitchReads', () => {
  it('cuts a request that is in flight and does not retry it', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(hang);

    const read = api.fetchHelixWithRetry('https://api.twitch.tv/helix/streams', {});
    api.abortTwitchReads();

    await expect(read).rejects.toThrow('shutting down');
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('cuts a response that is still arriving, so its late end changes nothing', async () => {
    let finish: () => void = () => undefined;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"data":[');
      finish = () => res.end(']}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const res = await api.twitchFetch(`http://127.0.0.1:${port}/`);
    const body = expect(res.json()).rejects.toThrow('shutting down');
    api.abortTwitchReads();
    finish();

    await body;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('cuts the delay before a network retry, so nothing more is requested', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));

    const read = api.fetchHelixWithRetry('https://api.twitch.tv/helix/streams', {});
    const rejected = expect(read).rejects.toThrow('shutting down');
    await vi.advanceTimersByTimeAsync(0);
    api.abortTwitchReads();
    await rejected;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('cuts the wait for a rate limit to reset', async () => {
    vi.useFakeTimers();
    const limited = { status: 429, headers: { get: () => null } } as unknown as Response;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(limited);

    const read = api.fetchHelixWithRetry('https://api.twitch.tv/helix/streams', {});
    const rejected = expect(read).rejects.toThrow('shutting down');
    await vi.advanceTimersByTimeAsync(0);
    api.abortTwitchReads();
    await rejected;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('fails a read started after the cut', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(hang);
    api.abortTwitchReads();

    await expect(api.twitchFetch('https://api.twitch.tv/helix/users')).rejects.toThrow('shutting down');
  });

  it.each(['POST', 'PATCH', 'DELETE'])('leaves a %s to finish', async (method) => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(hang);

    api.twitchFetch('https://api.twitch.tv/helix/channel_points/custom_rewards', { method }).catch(() => undefined);
    api.abortTwitchReads();

    expect(fetchSpy.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  });
});
