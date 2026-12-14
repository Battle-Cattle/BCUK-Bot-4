import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const source = fs.readFileSync(path.join(__dirname, '../../public/shared-overlay-storage.js'), 'utf8');
const context: Record<string, any> = { Response, Blob, URL };
vm.createContext(context);
vm.runInContext(`${source}\nthis.api = { idbTransactionDone, sharedStorageAvailable }; this.createSharedStorage = createSharedStorage;`, context);
const { idbTransactionDone, sharedStorageAvailable } = context.api;

/** A fake IndexedDB transaction whose handlers the test fires by hand. */
function fakeTransaction(): Record<string, any> {
  return { oncomplete: null, onerror: null, onabort: null, error: null };
}

describe('idbTransactionDone', () => {
  it('resolves only when the transaction commits', async () => {
    const tx = fakeTransaction();
    let done = false;
    const waiting = idbTransactionDone(tx).then(() => { done = true; });
    await Promise.resolve();
    expect(done).toBe(false);
    tx.oncomplete();
    await waiting;
    expect(done).toBe(true);
  });

  it('rejects with the transaction error when it errors', async () => {
    const tx = fakeTransaction();
    const failure = new Error('quota');
    tx.error = failure;
    const waiting = idbTransactionDone(tx);
    tx.onerror();
    await expect(waiting).rejects.toBe(failure);
  });

  it('rejects when the transaction aborts while committing', async () => {
    const tx = fakeTransaction();
    const waiting = idbTransactionDone(tx);
    tx.onabort();
    await expect(waiting).rejects.toThrow('IndexedDB transaction aborted');
  });

  it('rejects with the abort reason when there is one', async () => {
    const tx = fakeTransaction();
    const reason = new Error('constraint');
    tx.error = reason;
    const waiting = idbTransactionDone(tx);
    tx.onabort();
    await expect(waiting).rejects.toBe(reason);
  });
});

describe('sharedStorageAvailable', () => {
  it('needs Cache Storage, IndexedDB and crypto.subtle', () => {
    expect(sharedStorageAvailable()).toBe(false); // none exists in this bare context
    vm.runInContext('this.caches = {}', context);
    expect(sharedStorageAvailable()).toBe(false);
    vm.runInContext('this.indexedDB = {}', context);
    expect(sharedStorageAvailable()).toBe(false); // an insecure page has no crypto.subtle
    vm.runInContext('this.crypto = {}', context);
    expect(sharedStorageAvailable()).toBe(false);
    vm.runInContext('this.crypto = { subtle: {} }', context);
    expect(sharedStorageAvailable()).toBe(true);
  });
});

describe('putVideo', () => {
  /** Runs `putVideo` against a fake cache and returns what it stored. */
  async function put(meta: { sha256: string | null } | undefined) {
    const stored: Array<{ url: string; response: Response }> = [];
    context.caches = { open: async () => ({ put: async (url: string, response: Response) => { stored.push({ url, response }); } }) };
    context.indexedDB = { open: () => ({}) };
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    await context.createSharedStorage().putVideo('/v.webm', bytes, meta);
    const first = stored[0];
    if (stored.length !== 1 || !first) throw new Error('putVideo should have written exactly one cache entry');
    return first;
  }

  it('keeps the checked length and hash with the cached copy', async () => {
    const { url, response } = await put({ sha256: 'ab'.repeat(32) });
    expect(url).toBe('/v.webm');
    expect(response.headers.get('X-Shared-Sha256')).toBe('ab'.repeat(32));
    expect(response.headers.get('Content-Length')).toBe('5');
    expect(response.headers.get('Content-Type')).toBe('video/webm');
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3, 4, 5]);
  });

  it('leaves the hash header out when the hash is unknown', async () => {
    expect((await put({ sha256: null })).response.headers.has('X-Shared-Sha256')).toBe(false);
    expect((await put(undefined)).response.headers.has('X-Shared-Sha256')).toBe(false);
  });
});

describe('reading cached videos', () => {
  /** A fake cache holding `entries`; each response's body read is counted. */
  function fakeCache(entries: Record<string, { headers: Record<string, string>; body?: number[] }>) {
    const reads = { bodies: 0 };
    const responseFor = (key: string) => {
      const entry = entries[key];
      if (!entry) return undefined;
      const response = new Response(new Uint8Array(entry.body ?? [1, 2, 3]), { headers: entry.headers });
      const blob = response.blob.bind(response);
      response.blob = async () => { reads.bodies++; return blob(); };
      return response;
    };
    context.caches = {
      open: async () => ({
        keys: async () => Object.keys(entries).map((u) => ({ url: `https://overlay.example${u}` })),
        match: async (key: string | { url: string }) => responseFor(typeof key === 'string' ? key : new URL(key.url).pathname),
      }),
    };
    context.indexedDB = { open: () => ({}) };
    return { reads, storage: context.createSharedStorage() };
  }

  it('lists the digest and length written with each copy without reading any body', async () => {
    const { reads, storage } = fakeCache({
      '/a.webm': { headers: { 'Content-Length': '5', 'X-Shared-Sha256': 'ab'.repeat(32) } },
    });
    expect(await storage.listVideos()).toEqual([{ url: '/a.webm', sha256: 'ab'.repeat(32), size: 5 }]);
    expect(reads.bodies).toBe(0);
  });

  it('lists null fields for a copy stored before they were written', async () => {
    const { storage } = fakeCache({ '/old.webm': { headers: {} }, '/odd.webm': { headers: { 'Content-Length': 'abc' } } });
    expect(await storage.listVideos()).toEqual([
      { url: '/old.webm', sha256: null, size: null },
      { url: '/odd.webm', sha256: null, size: null },
    ]);
  });

  it('measures a legacy copy by reading its body, and reports a missing one as null', async () => {
    const { reads, storage } = fakeCache({ '/old.webm': { headers: {}, body: [1, 2, 3, 4] } });
    expect(await storage.videoSize('/old.webm')).toBe(4);
    expect(reads.bodies).toBe(1);
    expect(await storage.videoSize('/missing.webm')).toBeNull();
  });

  it('gives the blob with the digest, and the header length or else the blob size', async () => {
    const { storage } = fakeCache({
      '/new.webm': { headers: { 'Content-Length': '9', 'X-Shared-Sha256': 'cd'.repeat(32) } },
      '/old.webm': { headers: {}, body: [1, 2] },
    });
    const fresh = await storage.getVideo('/new.webm');
    expect([fresh.sha256, fresh.size]).toEqual(['cd'.repeat(32), 9]);
    const legacy = await storage.getVideo('/old.webm');
    expect([legacy.sha256, legacy.size, legacy.blob.size]).toEqual([null, 2, 2]);
    expect(await storage.getVideo('/missing.webm')).toBeNull();
  });
});

describe('chunkTotal', () => {
  /** A fake chunk store holding the given totals (by chunk index) for `/a.webm`; returns the keys read. */
  function fakeChunkStore(totals: Record<number, number>) {
    const gets: unknown[] = [];
    const settle = (request: { result?: unknown; onsuccess?: () => void }, result: unknown) => {
      queueMicrotask(() => { request.result = result; request.onsuccess?.(); });
      return request;
    };
    const db = {
      transaction: () => ({
        objectStore: () => ({
          get: (key: [string, number]) => {
            gets.push(key);
            const total = key[0] === '/a.webm' ? totals[key[1]] : undefined;
            return settle({}, total === undefined ? undefined : { url: key[0], index: key[1], total });
          },
        }),
      }),
    };
    context.indexedDB = { open: () => settle({}, db) };
    return { gets, storage: context.createSharedStorage() };
  }

  it('reads the total stored with chunk 0 by default', async () => {
    const { gets, storage } = fakeChunkStore({ 0: 250, 3: 251 });
    expect(await storage.chunkTotal('/a.webm')).toBe(250);
    expect(gets).toEqual([['/a.webm', 0]]);
  });

  it('reads the total stored with the chunk asked for, so a partial with inconsistent totals can be told', async () => {
    const { gets, storage } = fakeChunkStore({ 0: 250, 3: 251 });
    expect(await storage.chunkTotal('/a.webm', 3)).toBe(251);
    expect(gets).toEqual([['/a.webm', 3]]);
  });

  it('is null when the chunk is missing', async () => {
    const { storage } = fakeChunkStore({ 0: 250 });
    expect(await storage.chunkTotal('/a.webm', 5)).toBeNull();
    expect(await storage.chunkTotal('/missing.webm')).toBeNull();
  });
});

describe('chunk bookkeeping (#1427)', () => {
  /** A fake IndexedDB holding chunk keys `[url, index]`, with just the requests the storage layer makes. */
  function fakeChunkDb(initial: Array<[string, number]>) {
    let keys = initial.map(([u, i]) => [u, i] as [string, number]);
    /** A request that reports `result` to whatever handlers are set by the next microtask. */
    const request = (result: unknown): Record<string, any> => {
      const req: Record<string, any> = { result, error: null, onsuccess: null, onerror: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    };
    const store = {
      index: () => ({
        getAllKeys: (range?: string) => request(keys.filter((k) => range === undefined || k[0] === range)),
      }),
      delete: (key: [string, number]) => { keys = keys.filter((k) => !(k[0] === key[0] && k[1] === key[1])); },
    };
    const db = {
      transaction: () => {
        const tx: Record<string, any> = { oncomplete: null, onerror: null, onabort: null, objectStore: () => store };
        queueMicrotask(() => tx.oncomplete?.());
        return tx;
      },
    };
    context.IDBKeyRange = { only: (v: string) => v };
    context.indexedDB = { open: () => request(db) };
    return { storage: context.createSharedStorage(), left: () => keys };
  }

  it.each([
    ['nothing stored', [], 0],
    ['an unbroken run from 0', [0, 1, 2], 3],
    ['keys returned out of order', [2, 0, 1], 3],
    ['a gap after a crash: only the run before it counts', [0, 1, 3, 4], 2],
    ['no chunk 0: nothing usable, however many follow', [1, 2, 3], 0],
  ])('counts %s', async (_label, indexes, expected) => {
    const { storage } = fakeChunkDb((indexes as number[]).map((i) => ['/a.webm', i]));
    expect(await storage.countChunks('/a.webm')).toBe(expected);
  });

  it('counts only the asked video\'s chunks', async () => {
    const { storage } = fakeChunkDb([['/a.webm', 0], ['/a.webm', 1], ['/b.webm', 0]]);
    expect(await storage.countChunks('/a.webm')).toBe(2);
    expect(await storage.countChunks('/b.webm')).toBe(1);
  });

  it('clears every chunk of one video and leaves the others', async () => {
    const { storage, left } = fakeChunkDb([['/a.webm', 0], ['/a.webm', 1], ['/b.webm', 0]]);
    await storage.clearChunks('/a.webm');
    expect(left()).toEqual([['/b.webm', 0]]);
  });

  it('clears nothing, and does not fail, for a video with no chunks', async () => {
    const { storage, left } = fakeChunkDb([['/b.webm', 0]]);
    await expect(storage.clearChunks('/a.webm')).resolves.toBeUndefined();
    expect(left()).toEqual([['/b.webm', 0]]);
  });
});
