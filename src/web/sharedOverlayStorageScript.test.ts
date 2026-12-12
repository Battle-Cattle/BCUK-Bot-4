import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const source = fs.readFileSync(path.join(__dirname, '../../public/shared-overlay-storage.js'), 'utf8');
const context: Record<string, any> = { Response, Blob };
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
