import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { createHash, webcrypto } from 'crypto';
import { waitFor } from '../test-utils/waitFor';

// The syncer's script is split over ten files that share one global scope on the page.
const source = ['shared-overlay-recheck.js', 'shared-overlay-measure.js', 'shared-overlay-resume.js', 'shared-overlay-plan.js', 'shared-overlay-retry.js', 'shared-overlay-source.js', 'shared-overlay-push.js', 'shared-overlay-pacing.js', 'shared-overlay-verify.js', 'shared-overlay-sync.js']
  .map((name) => fs.readFileSync(path.join(__dirname, '../../public', name), 'utf8'))
  .join('\n');
// Top-level const/function declarations aren't properties of a vm context, so export them explicitly.
const context: Record<string, any> = { setTimeout, clearTimeout, AbortController, crypto: webcrypto };
vm.createContext(context);
vm.runInContext(`${source}\nthis.api = { planSharedSync, nextSharedChunkRange, createSharedSyncer, resolveSharedSource, checkedRangeTotal, fetchSharedRange, holdSyncOwnership, fallBackToRoute, playSource, buildReadinessReport, chunkPauseFor };`, context);
const { planSharedSync, nextSharedChunkRange, createSharedSyncer, resolveSharedSource, checkedRangeTotal, fetchSharedRange, holdSyncOwnership, fallBackToRoute, playSource, buildReadinessReport, chunkPauseFor } = context.api;

const v = (url: string) => ({ url });
/** A stored copy as `listVideos` reports it: no size or digest means a copy stored before they were recorded. */
const st = (url: string, size: number | null = null, sha256: string | null = null) => ({ url, size, sha256 });

describe('planSharedSync', () => {
  it('queues missing videos in list order (newest first) and skips stored ones', () => {
    const plan = planSharedSync([v('/c'), v('/b'), v('/a')], [st('/b')], []);
    expect(plan.download.map((e: any) => e.url)).toEqual(['/c', '/a']);
    expect(plan.remove).toEqual([]);
  });

  it('removes stored and partial videos that left the list, once each', () => {
    const plan = planSharedSync([v('/a')], [st('/a'), st('/old')], ['/old', '/half']);
    expect(plan.remove).toEqual(['/old', '/half']);
    expect(plan.download).toEqual([]);
  });

  it('still downloads a partial video that is on the list', () => {
    expect(planSharedSync([v('/a')], [], ['/a']).download).toHaveLength(1);
  });

  it('clears the leftover chunks of a wanted video that is already stored, and keeps the video', () => {
    const plan = planSharedSync([v('/a'), v('/b')], [st('/a'), st('/b')], ['/a']);
    expect(plan.clear).toEqual(['/a']);
    expect(plan.remove).toEqual([]);
    expect(plan.download).toEqual([]);
  });

  it('leaves the chunks of a video that is not stored yet alone', () => {
    expect(planSharedSync([v('/a')], [], ['/a']).clear).toEqual([]);
  });

  describe('cached copies that disagree with the list', () => {
    const listed = (url: string, size: number | null, sha256: string | null) => ({ url, size, sha256 });
    const plan = (video: any, copy: any, partial: string[] = []) => planSharedSync([video], [copy], partial);

    it('replaces a copy whose digest differs, keeping it in the download list', () => {
      const p = plan(listed('/a', 100, 'aa'), st('/a', 100, 'bb'));
      expect(p.replace).toEqual([{ url: '/a', reason: 'sha256', expected: 'aa', actual: 'bb' }]);
      expect(p.download.map((e: any) => e.url)).toEqual(['/a']);
      expect(p.remove).toEqual([]);
    });

    it('replaces a copy whose size differs', () => {
      const p = plan(listed('/a', 100, null), st('/a', 90, null));
      expect(p.replace).toEqual([{ url: '/a', reason: 'size', expected: 100, actual: 90 }]);
      expect(p.download).toHaveLength(1);
    });

    it('checks the size before the digest', () => {
      expect(plan(listed('/a', 100, 'aa'), st('/a', 90, 'bb')).replace[0].reason).toBe('size');
    });

    it('leaves a copy that agrees untouched', () => {
      const p = plan(listed('/a', 100, 'AA'), st('/a', 100, 'aa'));
      expect(p.replace).toEqual([]);
      expect(p.download).toEqual([]);
    });

    it('compares only what both sides know: a copy without a digest or size is not replaced for lacking it', () => {
      expect(plan(listed('/a', 100, 'aa'), st('/a', 100, null)).replace).toEqual([]);
      expect(plan(listed('/a', 100, 'aa'), st('/a', null, null)).replace).toEqual([]);
      expect(plan(listed('/a', null, 'aa'), st('/a', 100, null)).replace).toEqual([]);
    });

    it('uses only the size when the list has no digest, and leaves the copy alone when the list knows neither', () => {
      expect(plan(listed('/a', 100, null), st('/a', 100, 'bb')).replace).toEqual([]);
      expect(plan(listed('/a', null, null), st('/a', 90, 'bb')).replace).toEqual([]);
      expect(plan(v('/a'), st('/a', 90, 'bb')).replace).toEqual([]);
    });

    it('still clears the leftover chunks of a copy it replaces', () => {
      expect(plan(listed('/a', 100, 'aa'), st('/a', 100, 'bb'), ['/a']).clear).toEqual(['/a']);
    });
  });
});

describe('nextSharedChunkRange', () => {
  it('starts at byte (k + 1) × chunk after chunks 0..k', () => {
    expect(nextSharedChunkRange(0, 100)).toEqual({ start: 0, end: 99 });
    expect(nextSharedChunkRange(3, 100)).toEqual({ start: 300, end: 399 });
  });
});

/** A chunk's fake bytes: `min(100, total - start)` bytes, each holding the chunk's number (1-based). */
function fakeBuf(start: number, total: number): Uint8Array {
  return new Uint8Array(Math.min(100, total - start)).fill(start / 100 + 1);
}

/** The fake chunks of a video of `total` bytes, as a chunk list. */
function fakeChunks(total: number, count = Math.ceil(total / 100)): Uint8Array[] {
  return Array.from({ length: count }, (_, i) => fakeBuf(i * 100, total));
}

/** The video bytes a fake storage was given, as the run of chunk numbers they hold (e.g. [1, 2, 3]). */
function marks(bytes: Uint8Array | undefined): number[] | undefined {
  return bytes && [...new Set(bytes)];
}

/** An in-memory storage layer with the syncer's interface. */
function memoryStorage(initial: { videos?: string[]; chunks?: Record<string, string[]>; totals?: Record<string, number>; chunkTotals?: Record<string, number[]> } = {}) {
  const videos = new Map<string, Uint8Array>((initial.videos ?? []).map((u) => [u, new Uint8Array(0)]));
  const metas = new Map<string, { sha256: string | null }>();
  const totals = new Map<string, number>(Object.entries(initial.totals ?? {}));
  const chunkTotals = new Map<string, number[]>(Object.entries(initial.chunkTotals ?? {})); // per-chunk totals, for partials saved with inconsistent ones
  const chunks = new Map<string, Uint8Array[]>(Object.entries(initial.chunks ?? {}).map(([u, list]) => [u, list.map((_, i) => fakeBuf(i * 100, totals.get(u) ?? Infinity))]));
  return {
    videos, metas, chunks, totals,
    // Copies put through putVideo carry their length and digest; the initial ones are legacy (neither).
    listVideos: async () => [...videos.keys()].map((u) => ({ url: u, sha256: metas.get(u)?.sha256 ?? null, size: metas.has(u) ? videos.get(u)?.byteLength ?? null : null })),
    videoSize: vi.fn(async (u: string) => videos.get(u)?.byteLength ?? null),
    listPartial: async () => [...chunks.keys()].filter((u) => (chunks.get(u) ?? []).length > 0),
    countChunks: async (u: string) => (chunks.get(u) ?? []).length,
    getChunk: async (u: string, i: number) => chunks.get(u)?.[i]?.buffer ?? null,
    chunkTotal: async (u: string, i = 0) => chunkTotals.get(u)?.[i] ?? totals.get(u) ?? null,
    putChunk: async (u: string, i: number, b: Uint8Array, total?: number) => {
      const a = chunks.get(u) ?? [];
      a[i] = b;
      chunks.set(u, a);
      if (total !== undefined) totals.set(u, total);
    },
    putVideo: async (u: string, bytes: Uint8Array, meta: { sha256: string | null }) => { videos.set(u, bytes); metas.set(u, meta); },
    deleteVideo: async (u: string) => { videos.delete(u); },
    clearChunks: async (u: string) => { chunks.delete(u); totals.delete(u); chunkTotals.delete(u); },
  };
}

/** A fake server: each chunk's "buffer" is `<url>:<start>`; total is `size`. */
function fakeFetch(size: number) {
  return vi.fn(async (url: string, start: number, _end: number) => ({ buffer: fakeBuf(start, size), total: size }));
}

describe('chunkPauseFor', () => {
  it('preloads faster while the streamer is offline than while they are live', () => {
    expect(chunkPauseFor(true)).toBe(1000);
    expect(chunkPauseFor(false)).toBe(250);
    expect(chunkPauseFor(false)).toBeLessThan(chunkPauseFor(true));
  });
});

describe('buildReadinessReport', () => {
  const list = [{ id: 1, url: '/a' }, { id: 2, url: '/b' }];

  it('reports the ids of listed, stored videos and the current download by id', () => {
    expect(buildReadinessReport(list, [st('/a'), st('/gone')], { url: '/b', percent: 30 }))
      .toEqual({ stored: [1], downloading: { id: 2, percent: 30 } });
  });

  it('does not report a stored copy that disagrees with the list', () => {
    const sized = [{ id: 1, url: '/a', size: 100, sha256: 'aa' }, { id: 2, url: '/b', size: 50, sha256: null }];
    expect(buildReadinessReport(sized, [st('/a', 100, 'bb'), st('/b', 50, null)], null).stored).toEqual([2]);
    expect(buildReadinessReport(sized, [st('/a', 100, 'aa'), st('/b', 40, null)], null).stored).toEqual([1]);
  });

  it('reports no download when none runs or it is no longer listed', () => {
    expect(buildReadinessReport(list, [], null).downloading).toBeNull();
    expect(buildReadinessReport(list, [], { url: '/gone', percent: 5 }).downloading).toBeNull();
  });
});

describe('createSharedSyncer', () => {
  const deps = (storage: any, fetchRange: any, extra: object = {}) => ({
    storage, fetchRange, chunkBytes: 100, chunkPauseMs: 0, isPaused: () => false, sleep: async () => {}, ...extra,
  });

  /** A fake clock whose `sleep` advances it, recording each sleep; for tests where a failed video waits to be retried. */
  const fakeClock = () => {
    const clock = { time: 0, sleeps: [] as number[] };
    return {
      clock,
      timing: { now: () => clock.time, sleep: async (ms: number) => { clock.sleeps.push(ms); clock.time += ms; } },
    };
  };

  it('downloads in chunks, joins them in order, stores the video and clears the chunks', async () => {
    const storage = memoryStorage();
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(fetchRange.mock.calls.map((c) => [c[1], c[2]])).toEqual([[0, 99], [100, 199], [200, 299]]);
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('resumes after the stored chunks instead of starting over', async () => {
    const storage = memoryStorage({ chunks: { '/a': ['/a:0', '/a:100'] } });
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([200]);
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  describe('resuming chunks from a different file', () => {
    const resumed = (extra: Parameters<typeof memoryStorage>[0] = {}) => memoryStorage({ chunks: { '/a': ['/a:0', '/a:100'] }, totals: { '/a': 250 }, ...extra });
    const discards = (events: any[]) => events.filter((e) => e.type === 'discarded');

    it('discards the chunks and restarts from 0 when the list size differs from the stored total', async () => {
      const storage = resumed();
      const events: any[] = [];
      const logs: string[] = [];
      const fetchRange = fakeFetch(300);
      const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e), log: (m: string) => logs.push(m) }));
      await syncer.sync([{ url: '/a', size: 300, sha256: null }]);
      await syncer.idle();
      expect(discards(events)).toEqual([{ type: 'discarded', url: '/a', reason: 'size-changed' }]);
      expect(logs.some((m) => m.includes('/a'))).toBe(true);
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([0, 100, 200]);
      expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    });

    it('drops the first new chunk and restarts from 0 when its total differs from the stored total', async () => {
      const storage = resumed();
      const events: any[] = [];
      const fetchRange = fakeFetch(300);
      const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e), log: () => {} }));
      await syncer.sync([v('/a')]); // a legacy list: no size to compare, so only the chunk's total can tell
      await syncer.idle();
      expect(discards(events)).toEqual([{ type: 'discarded', url: '/a', reason: 'total-changed' }]);
      expect(events.some((e) => e.type === 'corrupt')).toBe(false); // not a failed attempt
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([200, 0, 100, 200]); // the chunk at 200 was not stored after the old ones
      expect(storage.videos.get('/a')?.byteLength).toBe(300);
    });

    it('still rejects a total that changes after the first resumed chunk', async () => {
      const storage = resumed({ chunks: { '/a': ['/a:0'] } });
      const events: any[] = [];
      const fetchRange = vi.fn(async (_u: string, start: number) => ({ buffer: fakeBuf(start, 250), total: start === 100 ? 250 : 300 }));
      const syncer = createSharedSyncer(deps(storage, fetchRange, { sleep: (ms: number) => (ms === 0 ? Promise.resolve() : new Promise<void>(() => {})), onEvent: (e: any) => events.push(e), log: () => {} }));
      await syncer.sync([v('/a')]); // the failed attempt then waits for its retry, which never comes in this test
      await waitFor(() => expect(events.some((e) => e.type === 'corrupt' && e.reason === 'size')).toBe(true));
      expect(discards(events)).toHaveLength(0);
    });

    it('continues from the stored chunks, without discarding, when the size and totals agree', async () => {
      const storage = resumed();
      const events: any[] = [];
      const fetchRange = fakeFetch(250);
      const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e) }));
      await syncer.sync([{ url: '/a', size: 250, sha256: null }]);
      await syncer.idle();
      expect(discards(events)).toHaveLength(0);
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([200]);
      expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    });

    it('skips the list-size check when the list has no size, and resumes when the chunk total agrees', async () => {
      const storage = resumed();
      const events: any[] = [];
      const fetchRange = fakeFetch(250);
      const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e) }));
      await syncer.sync([v('/a')]);
      await syncer.idle();
      expect(discards(events)).toHaveLength(0);
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([200]);
    });

    it('discards a partial download saved with inconsistent chunk totals', async () => {
      const storage = memoryStorage({ chunks: { '/a': ['/a:0', '/a:100'] }, chunkTotals: { '/a': [250, 251] } });
      const events: any[] = [];
      const fetchRange = fakeFetch(250);
      const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e), log: () => {} }));
      await syncer.sync([v('/a')]);
      await syncer.idle();
      expect(discards(events)).toEqual([{ type: 'discarded', url: '/a', reason: 'total-changed' }]);
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([0, 100, 200]);
    });

    // #1431: only the first and last chunk totals are compared on resume, to avoid reading every chunk back.
    it('resumes past an odd total in the middle, leaving the check of the joined video to catch it', async () => {
      const storage = memoryStorage({ chunks: { '/a': ['/a:0', '/a:100', '/a:200'] }, chunkTotals: { '/a': [250, 251, 250] } });
      const events: any[] = [];
      const fetchRange = fakeFetch(250);
      // The retry after the failed check parks here, or the download would be retried without end.
      const sleep = vi.fn(() => new Promise<void>(() => {}));
      const syncer = createSharedSyncer(deps(storage, fetchRange, { sleep, onEvent: (e: any) => events.push(e), log: () => {} }));
      await syncer.sync([{ url: '/a', size: 250, sha256: 'ff'.repeat(32) }]);
      await waitFor(() => expect(events.some((e) => e.type === 'corrupt')).toBe(true));
      await waitFor(() => expect(sleep).toHaveBeenCalled()); // counted as a failed attempt, so it backs off
      expect(fetchRange).not.toHaveBeenCalled(); // all three stored chunks were joined, none refetched
      expect(discards(events)).toHaveLength(0);
      expect(storage.videos.has('/a')).toBe(false);
    });

    it('resumes chunks that have no stored total, as before', async () => {
      const storage = memoryStorage({ chunks: { '/a': ['/a:0', '/a:100'] } });
      const events: any[] = [];
      const fetchRange = fakeFetch(250);
      const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e) }));
      await syncer.sync([{ url: '/a', size: 250, sha256: null }]);
      await syncer.idle();
      expect(discards(events)).toHaveLength(0);
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([200]);
    });

    it('retries a discard whose chunk clear fails, and restarts from 0 afterwards', async () => {
      const storage = resumed();
      const baseClear = storage.clearChunks;
      let failures = 1;
      storage.clearChunks = async (u: string) => {
        if (failures-- > 0) throw new Error('quota');
        await baseClear(u);
      };
      const fetchRange = fakeFetch(300);
      const { timing } = fakeClock();
      const syncer = createSharedSyncer(deps(storage, fetchRange, { ...timing, log: () => {} }));
      await syncer.sync([{ url: '/a', size: 300, sha256: null }]);
      await syncer.idle();
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([0, 100, 200]);
      expect(storage.videos.get('/a')?.byteLength).toBe(300);
    });
  });

  it('stores newest first, one video at a time', async () => {
    const storage = memoryStorage();
    const order: string[] = [];
    const fetchRange = vi.fn(async (url: string) => { order.push(url); return { buffer: fakeBuf(0, 50), total: 50 }; });
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/new'), v('/old')]);
    await syncer.idle();
    expect(order).toEqual(['/new', '/old']);
  });

  it('deletes stored and partial videos that left the list', async () => {
    const storage = memoryStorage({ videos: ['/gone', '/keep'], chunks: { '/half': ['x'] } });
    const syncer = createSharedSyncer(deps(storage, fakeFetch(50)));
    await syncer.sync([v('/keep')]);
    await syncer.idle();
    expect([...storage.videos.keys()]).toEqual(['/keep']);
    expect(storage.chunks.has('/half')).toBe(false);
  });

  it('pauses while a shared video plays and resumes afterwards', async () => {
    const storage = memoryStorage();
    const fetchRange = fakeFetch(50);
    let paused = true;
    let polls = 0;
    const sleep = async () => { polls++; if (polls === 3) paused = false; };
    const syncer = createSharedSyncer(deps(storage, fetchRange, { isPaused: () => paused, sleep }));
    await syncer.sync([v('/a')]);
    await Promise.resolve();
    expect(fetchRange).not.toHaveBeenCalled();
    await syncer.idle();
    expect(polls).toBeGreaterThanOrEqual(3);
    expect(fetchRange).toHaveBeenCalledTimes(1);
    expect(storage.videos.has('/a')).toBe(true);
  });

  it('abandons a video removed from the list mid-download', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 0) void holder.syncer.sync([]); // the list changes while the first chunk is in flight
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(1);
    expect(storage.videos.has('/a')).toBe(false);
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('takes the pause between chunks from a function, so a live-state change applies mid-download', async () => {
    const sleeps: number[] = [];
    let pause = 900;
    const fetchRange = vi.fn(async (_url: string, start: number) => { pause = 120; return { buffer: fakeBuf(start, 300), total: 300 }; });
    const syncer = createSharedSyncer(deps(memoryStorage(), fetchRange, {
      chunkPauseMs: () => pause, sleep: async (ms: number) => { sleeps.push(ms); },
    }));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(sleeps).toEqual([120, 120]);
  });

  it('starts a video over when it is removed and added back while a chunk is in flight', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    let first = true;
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (first && start === 100) {
        first = false;
        await holder.syncer.sync([]); // the removal's cleanup clears the stored chunks
        await holder.syncer.sync([v('/a')]); // then it is back on the list before the chunk lands
      }
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('does not clear a re-added video\'s new chunks when the removal cleanup finishes late', async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let deleting: () => void = () => {};
    const deleteStarted = new Promise<void>((resolve) => { deleting = resolve; });
    const baseDelete = storage.deleteVideo;
    storage.deleteVideo = async (u: string) => { deleting(); await gate; await baseDelete(u); };
    const holder: { syncer?: any } = {};
    let secondChunkCalls = 0;
    let removal: Promise<void> = Promise.resolve();
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 100) {
        secondChunkCalls++;
        if (secondChunkCalls === 1) {
          removal = holder.syncer.sync([]); // removal cleanup starts, then stalls in deleteVideo
          await deleteStarted;
          void holder.syncer.sync([v('/a')]); // back on the list while the cleanup is stalled
        } else if (secondChunkCalls === 2) {
          // The restarted download has stored its first chunk; only now does the cleanup go on.
          release();
          await removal; // the cleanup has finished before this chunk is returned
        }
      }
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('clears the chunks of a video that was removed while its download failed', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 100) {
        void holder.syncer.sync([]);
        throw new Error('network down');
      }
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, { log: () => {} }));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(storage.chunks.has('/a')).toBe(false);
    expect(storage.videos.has('/a')).toBe(false);
  });

  it('downloads a video again when it is put back while the cleanup after its failed download runs', async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let clearing: () => void = () => {};
    const clearStarted = new Promise<void>((resolve) => { clearing = resolve; });
    const baseClear = storage.clearChunks;
    let stall = true;
    storage.clearChunks = async (u: string) => {
      if (stall) { stall = false; clearing(); await gate; }
      await baseClear(u);
    };
    const holder: { syncer?: any } = {};
    let failed = false;
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 100 && !failed) {
        failed = true;
        void holder.syncer.sync([]); // removed, then the fetch fails
        throw new Error('network down');
      }
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, { log: () => {} }));
    await holder.syncer.sync([v('/a')]);
    await clearStarted;
    await holder.syncer.sync([v('/a')]); // back on the list while the cleanup is stalled
    release();
    await holder.syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('queues a video again when it is put back while the cleanup after abandoning its download runs', async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let clearing: () => void = () => {};
    const clearStarted = new Promise<void>((resolve) => { clearing = resolve; });
    const baseClear = storage.clearChunks;
    let stall = true;
    storage.clearChunks = async (u: string) => {
      if (stall) { stall = false; clearing(); await gate; }
      await baseClear(u);
    };
    const holder: { syncer?: any } = {};
    let paused = false;
    let polls = 0;
    const isPaused = () => {
      if (paused && ++polls === 1) void holder.syncer.sync([]); // removed while the download waits to resume
      return paused && polls < 2;
    };
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 100) paused = true; // the next chunk waits behind a playing video
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, { isPaused }));
    await holder.syncer.sync([v('/a')]);
    await clearStarted;
    await holder.syncer.sync([v('/a')]); // back on the list while the cleanup is stalled
    release();
    await holder.syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('clears the leftover chunks of a video that is already stored', async () => {
    const storage = memoryStorage();
    storage.videos.set('/a', new Uint8Array(250).fill(9));
    storage.chunks.set('/a', fakeChunks(250));
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(storage.chunks.has('/a')).toBe(false);
    expect(marks(storage.videos.get('/a'))).toEqual([9]);
    expect(fetchRange).not.toHaveBeenCalled();
  });

  it('leaves the chunks of the video being stored alone when a list update clears leftovers', async () => {
    const storage = memoryStorage();
    let storing: () => void = () => {};
    const storeStarted = new Promise<void>((resolve) => { storing = resolve; });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const basePut = storage.putVideo;
    storage.putVideo = async (u: string, c: Uint8Array, m: { sha256: string | null }) => {
      await basePut(u, c, m);
      storing();
      await gate; // /a is stored but its chunks are not cleared yet
    };
    const cleared: string[] = [];
    const baseClear = storage.clearChunks;
    storage.clearChunks = async (u: string) => { cleared.push(u); await baseClear(u); };
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([v('/a')]);
    await storeStarted;
    // /b is stored with leftover chunks only now, so the second list's plan clears both /a and /b.
    storage.videos.set('/b', new Uint8Array(50).fill(9));
    storage.chunks.set('/b', fakeChunks(50));
    cleared.length = 0;
    await syncer.sync([v('/a'), v('/b')]);
    expect(cleared).toEqual(['/b']);
    expect(storage.chunks.has('/a')).toBe(true);
    release();
    await syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(cleared).toContain('/a'); // the store clears its own chunks once it is done
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('clears the chunks of a stored video on a retry when their first cleanup failed, with no new list', async () => {
    const storage = memoryStorage();
    const { timing } = fakeClock();
    const baseClear = storage.clearChunks;
    let failOnce = true;
    storage.clearChunks = async (u: string) => {
      if (failOnce) { failOnce = false; throw new Error('quota'); }
      await baseClear(u);
    };
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { ...timing, log: () => {} }));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(storage.chunks.has('/a')).toBe(false);
    expect(fetchRange).toHaveBeenCalledTimes(3); // the retry only cleaned up; it did not download again
  });

  it('reports a recovered store when only the chunk cleanup after it failed and its retry succeeded', async () => {
    const storage = memoryStorage();
    const { timing } = fakeClock();
    const baseClear = storage.clearChunks;
    let failOnce = true;
    storage.clearChunks = async (u: string) => {
      if (failOnce) { failOnce = false; throw new Error('quota'); }
      await baseClear(u);
    };
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { ...timing, log: () => {}, onEvent: (e: any) => events.push(e) }));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(events.filter((e) => e.type === 'stored')).toEqual([{ type: 'stored', url: '/a', recovered: true }]);
  });

  it('logs a failed download and carries on with the next video straight away', async () => {
    const storage = memoryStorage();
    const log = vi.fn();
    const { clock, timing } = fakeClock();
    let failures = 1;
    const fetchRange = vi.fn(async (url: string) => {
      if (url === '/bad' && failures-- > 0) throw new Error('offline');
      return { buffer: fakeBuf(0, 50), total: 50 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange, { log, ...timing }));
    await syncer.sync([v('/bad'), v('/good')]);
    await syncer.idle();
    expect(log).toHaveBeenCalledWith('Shared video download failed: /bad', expect.any(Error));
    expect(storage.videos.has('/good')).toBe(true);
    expect(storage.videos.has('/bad')).toBe(true); // retried after its wait
    expect(clock.time).toBe(10000);
  });

  it('emits progress, stored, removed and idle events for the page to report', async () => {
    const storage = memoryStorage({ videos: ['/gone'] });
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(150), { onEvent: (e: any) => events.push(e) }));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(events).toEqual([
      { type: 'removed', url: '/gone' },
      { type: 'progress', url: '/a', percent: 67 },
      { type: 'progress', url: '/a', percent: 100 },
      { type: 'stored', url: '/a' },
      { type: 'idle' },
    ]);
  });

  describe('fetchNow (Manager push)', () => {
    it('ignores a video that is already stored', async () => {
      const fetchRange = fakeFetch(50);
      const syncer = createSharedSyncer(deps(memoryStorage({ videos: ['/a'] }), fetchRange));
      expect(await syncer.fetchNow(v('/a'))).toBe('ignored');
      expect(fetchRange).not.toHaveBeenCalled();
    });

    it('fetches a missing video, pausing the background queue behind it and resuming afterwards', async () => {
      const storage = memoryStorage();
      const order: string[] = [];
      const holder: { syncer?: any; result?: string } = {};
      const fetchRange = vi.fn(async (url: string, start: number) => {
        order.push(`${url}:${start}`);
        if (url === '/a' && start === 0) holder.result = await holder.syncer.fetchNow(v('/c'));
        return { buffer: fakeBuf(start, 150), total: 150 };
      });
      holder.syncer = createSharedSyncer(deps(storage, fetchRange));
      await holder.syncer.sync([v('/a'), v('/b')]);
      await holder.syncer.idle();
      expect(holder.result).toBe('fetching');
      // /c jumps in after /a's first chunk, keeps going to the end, then /a resumes (its chunk is kept), then /b.
      expect(order).toEqual(['/a:0', '/c:0', '/c:100', '/a:100', '/b:0', '/b:100']);
      expect([...storage.videos.keys()].sort()).toEqual(['/a', '/b', '/c']);
      expect(marks(storage.videos.get('/a'))).toEqual([1, 2]);
    });

    it('finishes a video already downloading in the background at full speed, keeping its chunks', async () => {
      const storage = memoryStorage();
      const sleeps: number[] = [];
      const holder: { syncer?: any; result?: string } = {};
      const fetchRange = vi.fn(async (url: string, start: number) => {
        if (start === 0) holder.result = await holder.syncer.fetchNow(v(url));
        return { buffer: fakeBuf(start, 300), total: 300 };
      });
      holder.syncer = createSharedSyncer(deps(storage, fetchRange, { chunkPauseMs: 7, sleep: async (ms: number) => { sleeps.push(ms); } }));
      await holder.syncer.sync([v('/a')]);
      await holder.syncer.idle();
      expect(holder.result).toBe('finishing');
      expect(fetchRange).toHaveBeenCalledTimes(3);
      expect(sleeps).not.toContain(7);
      expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    });

    it('asks for the preload route for background downloads and full speed only for a pushed video', async () => {
      const fullSpeedFlags: Array<[string, boolean]> = [];
      const holder: { syncer?: any } = {};
      const fetchRange = vi.fn(async (url: string, start: number, _end: number, fullSpeed: boolean) => {
        fullSpeedFlags.push([`${url}:${start}`, fullSpeed]);
        if (url === '/a' && start === 0) await holder.syncer.fetchNow(v('/c'));
        return { buffer: fakeBuf(start, 150), total: 150 };
      });
      holder.syncer = createSharedSyncer(deps(memoryStorage(), fetchRange));
      await holder.syncer.sync([v('/a')]);
      await holder.syncer.idle();
      expect(fullSpeedFlags).toEqual([
        ['/a:0', false], ['/c:0', true], ['/c:100', true], ['/a:100', false],
      ]);
    });

    it('tries a pushed video at once, even while its failed background download waits to be retried', async () => {
      const storage = memoryStorage();
      const { clock, timing } = fakeClock();
      const holder: { syncer?: any; result?: string } = {};
      let failures = 1;
      let fetchedAt = -1;
      const fetchRange = vi.fn(async (url: string, start: number) => {
        if (failures-- > 0) throw new Error('offline');
        fetchedAt = clock.time;
        return { buffer: fakeBuf(start, 50), total: 50 };
      });
      let pushed = false;
      const sleep = async (ms: number) => {
        await timing.sleep(ms);
        if (!pushed) { pushed = true; holder.result = await holder.syncer.fetchNow(v('/a')); }
      };
      holder.syncer = createSharedSyncer(deps(storage, fetchRange, { now: timing.now, sleep }));
      await holder.syncer.sync([v('/a')]); // fails, and would wait 10 s before its next try
      await holder.syncer.idle();
      expect(holder.result).toBe('fetching');
      expect(fetchedAt).toBe(1000); // right after the first short wait, not after the full 10 s
      expect(storage.videos.has('/a')).toBe(true);
    });

    it('does not bring back a video that left the list while the push was reading the storage', async () => {
      const storage = memoryStorage();
      const realList = storage.listVideos;
      let hold: Promise<void> | null = null;
      storage.listVideos = async () => { const h = hold; hold = null; if (h) await h; return realList(); };
      let releaseB!: () => void;
      const bBlocked = new Promise<void>((resolve) => { releaseB = resolve; });
      const fetched: string[] = [];
      const fetchRange = vi.fn(async (url: string, start: number) => {
        fetched.push(url);
        if (url === '/b') await bBlocked;
        return { buffer: fakeBuf(start, 50), total: 50 };
      });
      const syncer = createSharedSyncer(deps(storage, fetchRange));
      await syncer.sync([v('/b'), v('/a')]); // /b downloads (blocked); /a waits behind it
      let releasePush!: () => void;
      hold = new Promise<void>((resolve) => { releasePush = resolve; });
      const push = syncer.fetchNow(v('/a')); // waits in the storage read
      await syncer.sync([v('/b')]); // /a leaves the list
      releasePush();
      expect(await push).toBe('ignored');
      releaseB();
      await syncer.idle();
      expect(fetched).toEqual(['/b']);
      expect(storage.videos.has('/a')).toBe(false);
    });

    it('keeps a pushed video ahead of the background ones when a new list arrives', async () => {
      const storage = memoryStorage();
      let releaseA!: () => void;
      const aBlocked = new Promise<void>((resolve) => { releaseA = resolve; });
      const order: string[] = [];
      const fetchRange = vi.fn(async (url: string, start: number) => {
        order.push(`${url}:${start}`);
        if (url === '/a' && start === 0) await aBlocked;
        return { buffer: fakeBuf(start, 200), total: 200 };
      });
      const syncer = createSharedSyncer(deps(storage, fetchRange));
      await syncer.sync([v('/a'), v('/b'), v('/c')]); // /a downloads (blocked on its first chunk)
      expect(await syncer.fetchNow(v('/c'))).toBe('fetching'); // /c goes to the front of the queue
      await syncer.sync([v('/a'), v('/b'), v('/c'), v('/d')]); // a new list rebuilds the queue
      releaseA();
      await syncer.idle();
      // /a yields to the pushed /c at its next chunk boundary, then resumes; /b and the new /d follow.
      expect(order).toEqual(['/a:0', '/c:0', '/c:100', '/a:100', '/b:0', '/b:100', '/d:0', '/d:100']);
    });

    it('puts the background download behind every pending push, not just the first', async () => {
      const storage = memoryStorage();
      let releaseA!: () => void;
      const aBlocked = new Promise<void>((resolve) => { releaseA = resolve; });
      const order: string[] = [];
      const fetchRange = vi.fn(async (url: string, start: number) => {
        order.push(`${url}:${start}`);
        if (url === '/a' && start === 0) await aBlocked;
        return { buffer: fakeBuf(start, 200), total: 200 };
      });
      const syncer = createSharedSyncer(deps(storage, fetchRange));
      await syncer.sync([v('/a')]); // /a downloads (blocked on its first chunk)
      await syncer.fetchNow(v('/c'));
      await syncer.fetchNow(v('/d')); // the waiting pushes are now /d then /c
      releaseA();
      await syncer.idle();
      // /a yields at its chunk boundary and resumes only after both pushed videos are done.
      expect(order).toEqual(['/a:0', '/d:0', '/d:100', '/c:0', '/c:100', '/a:100']);
    });

    it('resumes a half-stored video from its chunks', async () => {
      const storage = memoryStorage({ chunks: { '/a': ['/a:0'] } });
      const fetchRange = fakeFetch(200);
      const syncer = createSharedSyncer(deps(storage, fetchRange));
      expect(await syncer.fetchNow(v('/a'))).toBe('fetching');
      await syncer.idle();
      expect(fetchRange.mock.calls.map((c) => c[1])).toEqual([100]);
    });

    it('still waits while a shared video plays', async () => {
      let paused = true;
      let polls = 0;
      const fetchRange = fakeFetch(50);
      const syncer = createSharedSyncer(deps(memoryStorage(), fetchRange, {
        isPaused: () => paused, sleep: async () => { if (++polls === 2) paused = false; },
      }));
      await syncer.fetchNow(v('/a'));
      await Promise.resolve();
      expect(fetchRange).not.toHaveBeenCalled();
      await syncer.idle();
      expect(fetchRange).toHaveBeenCalledTimes(1);
    });
  });

  it('finishes chunks that already cover the file without asking for a range past its end', async () => {
    // The page was closed after the last chunk was stored but before the video was joined.
    const storage = memoryStorage({ chunks: { '/a': ['/a:0', '/a:100', '/a:200'] }, totals: { '/a': 250 } });
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(fetchRange).not.toHaveBeenCalled();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('records the file size with the chunks it stores', async () => {
    const storage = memoryStorage();
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    const putChunk = vi.spyOn(storage, 'putChunk');
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(putChunk.mock.calls.map((c) => [c[1], c[3]])).toEqual([[0, 250], [1, 250], [2, 250]]);
  });

  it('does not queue the video being downloaded again when the list is refreshed mid-download', async () => {
    const storage = memoryStorage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 100) await gate;
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/a')]);
    await waitFor(() => expect(fetchRange).toHaveBeenCalledTimes(2)); // chunk 1 is in flight
    await syncer.sync([v('/a')]); // the same list arrives again
    release();
    await syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(3);
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('does not download a video again when a stale plan queues it after it has finished', async () => {
    const storage = memoryStorage();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let releasePartial!: () => void;
    const slowPartial = new Promise<string[]>((resolve) => { releasePartial = () => resolve([]); });
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 100) await gate;
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([v('/a')]);
    await waitFor(() => expect(fetchRange).toHaveBeenCalledTimes(2)); // chunk 1 is in flight
    const listPartial = vi.spyOn(storage, 'listPartial').mockReturnValueOnce(slowPartial);
    // This refresh has read the stored list (without /a) but its partial list is still pending.
    const refresh = syncer.sync([v('/a')]);
    await waitFor(() => expect(listPartial).toHaveBeenCalledTimes(1));
    release(); // /a finishes and is stored, so nothing is downloading any more
    await waitFor(() => expect(storage.videos.has('/a')).toBe(true));
    releasePartial(); // the stale plan now queues /a again
    await refresh;
    await syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(3); // not downloaded a second time
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('ignores an older list that a newer one overtook while storage was being read', async () => {
    const storage = memoryStorage({ videos: ['/b'] });
    let releaseRead!: (stored: Array<{ url: string; sha256: string | null; size: number | null }>) => void;
    const slowRead = new Promise<Array<{ url: string; sha256: string | null; size: number | null }>>((resolve) => { releaseRead = resolve; });
    const listVideos = vi.spyOn(storage, 'listVideos').mockReturnValueOnce(slowRead);
    const fetchRange = fakeFetch(50);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    const older = syncer.sync([v('/a')]); // would delete /b
    await waitFor(() => expect(listVideos).toHaveBeenCalledTimes(1)); // the older list is mid-read
    const newer = syncer.sync([v('/b')]);
    releaseRead([{ url: '/b', sha256: null, size: null }]);
    await Promise.all([older, newer]);
    await syncer.idle();
    expect(storage.videos.has('/b')).toBe(true);
    expect(fetchRange).not.toHaveBeenCalled();
  });

  it('does not keep a video that left the list while its last chunk was in flight', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (start === 200) void holder.syncer.sync([]); // removed while the final range is being fetched
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(3);
    expect(storage.videos.has('/a')).toBe(false);
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('removes a video again if it left the list while it was being stored', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    const putVideo = storage.putVideo;
    storage.putVideo = async (u: string, c: Uint8Array, m: { sha256: string | null }) => {
      void holder.syncer.sync([]); // removed while the join is being stored
      await putVideo(u, c, m);
    };
    holder.syncer = createSharedSyncer(deps(storage, fakeFetch(50)));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(storage.videos.has('/a')).toBe(false);
  });

  it('retries a failed video after its wait, without a new list', async () => {
    const storage = memoryStorage();
    const { clock, timing } = fakeClock();
    let failures = 1;
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (failures-- > 0) throw new Error('offline');
      return { buffer: fakeBuf(start, 50), total: 50 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange, timing));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(storage.videos.has('/a')).toBe(true);
    expect(fetchRange).toHaveBeenCalledTimes(2);
    expect(clock.time).toBe(10000);
  });

  it('does not hold up later videos while a failed one waits for its retry', async () => {
    const storage = memoryStorage();
    const { clock, timing } = fakeClock();
    let failures = 1;
    const order: Array<[string, number]> = [];
    const fetchRange = vi.fn(async (url: string, start: number) => {
      order.push([url, clock.time]);
      if (url === '/a' && failures-- > 0) throw new Error('offline');
      return { buffer: fakeBuf(start, 50), total: 50 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange, timing));
    await syncer.sync([v('/a'), v('/b')]);
    await syncer.idle();
    // /b is fetched at once (time 0), right after /a failed; /a is retried when its wait is over.
    expect(order).toEqual([['/a', 0], ['/b', 0], ['/a', 10000]]);
    expect([...storage.videos.keys()].sort()).toEqual(['/a', '/b']);
  });

  it('waits twice as long after each failure, up to a cap, and keeps retrying while the video is wanted', async () => {
    const storage = memoryStorage();
    const { clock, timing } = fakeClock();
    let failures = 9;
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (failures-- > 0) throw new Error('offline');
      return { buffer: fakeBuf(start, 50), total: 50 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange, timing));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(10); // well past eight tries
    expect(storage.videos.has('/a')).toBe(true);
    // 10 s doubling up to the 5 min cap: 10, 20, 40, 80, 160, then 300 s for each later failure.
    expect(clock.time).toBe(10000 + 20000 + 40000 + 80000 + 160000 + 4 * 300000);
  });

  it('starts a video afresh when it is added back after being removed during its retry wait', async () => {
    const storage = memoryStorage();
    const { clock, timing } = fakeClock();
    const holder: { syncer?: any } = {};
    let failures = 1;
    let fetchedAt = -1;
    const fetchRange = vi.fn(async (url: string, start: number) => {
      if (failures-- > 0) throw new Error('offline');
      fetchedAt = clock.time;
      return { buffer: fakeBuf(start, 50), total: 50 };
    });
    let relisted = false;
    const sleep = async (ms: number) => {
      await timing.sleep(ms);
      if (relisted) return;
      relisted = true;
      await holder.syncer.sync([]); // removed while waiting to retry
      await holder.syncer.sync([v('/a')]); // and added straight back, well before the 10 s wait is over
    };
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, { now: timing.now, sleep }));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(fetchedAt).toBe(1000); // not held back by the earlier failure's wait
    expect(storage.videos.has('/a')).toBe(true);
  });

  it('does not retry a failed video that has left the list', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async () => { void holder.syncer.sync([]); throw new Error('offline'); });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(1);
  });

  it('does nothing when everything is already stored', async () => {
    const fetchRange = fakeFetch(50);
    const syncer = createSharedSyncer(deps(memoryStorage({ videos: ['/a'] }), fetchRange));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(fetchRange).not.toHaveBeenCalled();
  });
});

describe('checkedRangeTotal', () => {
  it('returns the total for an answer that covers the requested bytes', () => {
    expect(checkedRangeTotal('bytes 0-99/250', 100, 0, 99)).toBe(250);
  });

  it('accepts a shorter last chunk', () => {
    expect(checkedRangeTotal('bytes 200-249/250', 50, 200, 299)).toBe(250);
  });

  it.each([
    ['a missing header', null, 100],
    ['an unknown total', 'bytes 0-99/*', 100],
    ['a different start', 'bytes 100-199/250', 100],
    ['an answer that stops short before the end of the file', 'bytes 0-49/250', 50],
    ['an answer past the requested end', 'bytes 0-199/250', 200],
    ['an end beyond the file', 'bytes 0-99/50', 100],
    ['a body shorter than the range', 'bytes 0-99/250', 40],
  ])('rejects %s', (_name, header, bytes) => {
    expect(() => checkedRangeTotal(header, bytes as number, 0, 99)).toThrow();
  });
});

describe('fetchSharedRange', () => {
  const answer = (status: number, range: string | null, body: number) => ({
    status,
    headers: { get: () => range },
    arrayBuffer: async () => ({ byteLength: body }),
  });

  it('requests the range and returns the validated bytes and total', async () => {
    const fetchFn = vi.fn(async () => answer(206, 'bytes 0-99/250', 100));
    const part = await fetchSharedRange(fetchFn, '/a', 0, 99, 1000);
    expect(part.total).toBe(250);
    expect(part.buffer.byteLength).toBe(100);
    expect(fetchFn).toHaveBeenCalledWith('/a', expect.objectContaining({ headers: { Range: 'bytes=0-99' } }));
  });

  it('rejects an answer that is not 206', async () => {
    await expect(fetchSharedRange(async () => answer(200, null, 250), '/a', 0, 99, 1000)).rejects.toThrow('answered 200');
  });

  it('rejects a body that is shorter than its range', async () => {
    await expect(fetchSharedRange(async () => answer(206, 'bytes 0-99/250', 40), '/a', 0, 99, 1000)).rejects.toThrow();
  });

  it('gives up when the headers never arrive within the deadline', async () => {
    const stalled = (_url: string, options: any) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
    await expect(fetchSharedRange(stalled, '/a', 0, 99, 20)).rejects.toThrow('aborted');
  });

  it('gives up when the body stalls after the headers', async () => {
    const stalledBody = (_url: string, options: any) => Promise.resolve({
      status: 206,
      headers: { get: () => 'bytes 0-99/250' },
      arrayBuffer: () => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('body aborted')));
      }),
    });
    await expect(fetchSharedRange(stalledBody, '/a', 0, 99, 20)).rejects.toThrow('body aborted');
  });
});

describe('holdSyncOwnership', () => {
  it('does not start, and says so, without the Web Locks API', () => {
    const start = vi.fn();
    const onUnavailable = vi.fn();
    holdSyncOwnership(undefined, 'sync', start, onUnavailable);
    expect(start).not.toHaveBeenCalled();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });

  it('starts only once the page holds the lock, and holds it for good', async () => {
    const start = vi.fn();
    let grant: () => Promise<void> = async () => {};
    let held: Promise<void> | undefined;
    const locks = {
      request: vi.fn((_name: string, callback: () => Promise<void>) => new Promise<void>(() => {
        grant = async () => { held = callback(); };
      })),
    };
    holdSyncOwnership(locks, 'sync', start, vi.fn());
    expect(locks.request).toHaveBeenCalledWith('sync', expect.any(Function));
    expect(start).not.toHaveBeenCalled(); // another page holds it
    await grant();
    expect(start).toHaveBeenCalledTimes(1);
    const settled = vi.fn();
    void held!.then(settled);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(settled).not.toHaveBeenCalled(); // the callback never settles, so the lock stays held
  });

  it('does not start if the lock request itself fails, and reports the error', async () => {
    const start = vi.fn();
    const onUnavailable = vi.fn();
    holdSyncOwnership({ request: async () => { throw new Error('denied'); } }, 'sync', start, onUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(start).not.toHaveBeenCalled();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
    expect(onUnavailable.mock.calls[0]![0].message).toBe('denied');
  });

  it('keeps two pages from syncing at once: only the one holding the lock starts', async () => {
    const queue: Array<() => Promise<void>> = [];
    let held = false;
    const locks = {
      request: (_name: string, callback: () => Promise<void>) => new Promise<void>(() => {
        const run = () => { held = true; void callback(); };
        if (held) queue.push(async () => run()); else run();
      }),
    };
    const startA = vi.fn();
    const startB = vi.fn();
    holdSyncOwnership(locks, 'sync', startA, vi.fn());
    holdSyncOwnership(locks, 'sync', startB, vi.fn());
    expect(startA).toHaveBeenCalledTimes(1);
    expect(startB).not.toHaveBeenCalled();
  });
});

describe('fallBackToRoute', () => {
  it('frees the stored copy and points the video at the route', () => {
    const release = vi.fn();
    const handle = { source: { src: 'blob:stored', release } };
    const setSrc = vi.fn();
    expect(fallBackToRoute(handle, '/overlay/shared/videos/a.webm', setSrc)).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(setSrc).toHaveBeenCalledWith('/overlay/shared/videos/a.webm');
    expect(handle.source.src).toBe('/overlay/shared/videos/a.webm');
  });

  it('gives up when the video is already on the route, so a second failure ends it', () => {
    const handle = { source: { src: '/overlay/shared/videos/a.webm', release: vi.fn() } };
    const setSrc = vi.fn();
    expect(fallBackToRoute(handle, '/overlay/shared/videos/a.webm', setSrc)).toBe(false);
    expect(setSrc).not.toHaveBeenCalled();
    expect(fallBackToRoute(handle, '/overlay/shared/videos/a.webm', setSrc)).toBe(false);
  });

  it('only falls back once for a stored copy', () => {
    const handle = { source: { src: 'blob:stored', release: vi.fn() } };
    const setSrc = vi.fn();
    expect(fallBackToRoute(handle, '/a.webm', setSrc)).toBe(true);
    expect(fallBackToRoute(handle, '/a.webm', setSrc)).toBe(false);
    expect(setSrc).toHaveBeenCalledTimes(1);
  });
});

describe('playSource', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('reports a failed play() of the current source', async () => {
    const handle = { v: { play: () => Promise.reject(new Error('NotAllowedError')) }, source: { src: '/a.webm', release: vi.fn() } };
    const onFailure = vi.fn();
    playSource(handle, onFailure);
    await flush();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });

  it('does nothing when play() succeeds', async () => {
    const handle = { v: { play: () => Promise.resolve() }, source: { src: '/a.webm', release: vi.fn() } };
    const onFailure = vi.fn();
    playSource(handle, onFailure);
    await flush();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('ignores the abort of a pending play() when the stored copy was replaced by the route', async () => {
    let rejectPlay: (err: Error) => void = () => {};
    const pending = new Promise<void>((_resolve, reject) => { rejectPlay = reject; });
    const handle = { v: { play: () => pending }, source: { src: 'blob:stored', release: vi.fn() } };
    const onFailure = vi.fn();
    playSource(handle, onFailure);
    fallBackToRoute(handle, '/a.webm', vi.fn()); // the element error switches to the route...
    rejectPlay(new Error('AbortError')); // ...which aborts the pending play()
    await flush();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('still reports a failure of the route after the fallback', async () => {
    const handle = { v: { play: () => Promise.reject(new Error('NotSupportedError')) }, source: { src: 'blob:stored', release: vi.fn() } };
    fallBackToRoute(handle, '/a.webm', vi.fn());
    const onFailure = vi.fn();
    playSource(handle, onFailure);
    await flush();
    expect(onFailure).toHaveBeenCalledTimes(1);
  });
});

describe('resolveSharedSource', () => {
  const blob = { size: 3 };
  const found = { blob, sha256: null, size: 3 };
  const never = () => new Promise<void>(() => {});
  const make = (getVideo: any, extra: object = {}) => {
    const createObjectUrl = vi.fn(() => 'blob:stored');
    const revokeObjectUrl = vi.fn();
    return {
      createObjectUrl, revokeObjectUrl,
      deps: { storage: { getVideo }, createObjectUrl, revokeObjectUrl, sleep: never, ...extra },
    };
  };

  it('plays the stored copy through an object URL and frees it on release', async () => {
    const { deps, createObjectUrl, revokeObjectUrl } = make(vi.fn(async () => found));
    const source = await resolveSharedSource('/overlay/shared/videos/a.webm', deps);
    expect(source.src).toBe('blob:stored');
    expect(createObjectUrl).toHaveBeenCalledWith(blob);
    source.release();
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:stored');
  });

  describe('against the current list', () => {
    const listed = (size: number | null, sha256: string | null) => () => ({ size, sha256 });
    const resolve = (copy: any, listedFn: any) => {
      const { deps, createObjectUrl } = make(vi.fn(async () => copy), { listed: listedFn });
      return { play: () => resolveSharedSource('/v.webm', deps), createObjectUrl };
    };

    it('plays a copy that agrees with the list', async () => {
      const { play } = resolve({ blob, sha256: 'aa', size: 3 }, listed(3, 'AA'));
      expect((await play()).src).toBe('blob:stored');
    });

    it('streams from the route when the copy\'s digest disagrees with the list', async () => {
      const { play, createObjectUrl } = resolve({ blob, sha256: 'bb', size: 3 }, listed(3, 'aa'));
      expect((await play()).src).toBe('/v.webm');
      expect(createObjectUrl).not.toHaveBeenCalled();
    });

    it('streams from the route when a legacy copy\'s size disagrees with the list', async () => {
      const { play } = resolve({ blob, sha256: null, size: 3 }, listed(4, null));
      expect((await play()).src).toBe('/v.webm');
    });

    it('plays a copy the list says nothing comparable about', async () => {
      expect((await resolve({ blob, sha256: 'bb', size: 3 }, listed(null, null)).play()).src).toBe('blob:stored');
      expect((await resolve({ blob, sha256: 'bb', size: 3 }, () => null).play()).src).toBe('blob:stored');
    });
  });

  it('streams from the route when nothing is stored', async () => {
    const { deps, createObjectUrl } = make(vi.fn(async () => null));
    const source = await resolveSharedSource('/overlay/shared/videos/a.webm', deps);
    expect(source.src).toBe('/overlay/shared/videos/a.webm');
    expect(createObjectUrl).not.toHaveBeenCalled();
    expect(() => source.release()).not.toThrow();
  });

  it('streams from the route when storage is unavailable', async () => {
    const source = await resolveSharedSource('/v.webm', { storage: null, sleep: never });
    expect(source.src).toBe('/v.webm');
  });

  it('streams from the route when the storage read fails', async () => {
    const { deps } = make(vi.fn(async () => { throw new Error('boom'); }));
    expect((await resolveSharedSource('/v.webm', deps)).src).toBe('/v.webm');
  });

  it('streams from the route when the storage read stalls past the lookup limit', async () => {
    const sleep = vi.fn(async () => {});
    const { deps, createObjectUrl } = make(vi.fn(() => new Promise(() => {})), { sleep });
    const source = await resolveSharedSource('/v.webm', deps);
    expect(source.src).toBe('/v.webm');
    expect(sleep).toHaveBeenCalledWith(1500);
    expect(createObjectUrl).not.toHaveBeenCalled();
  });

  it('uses the given lookup limit', async () => {
    const sleep = vi.fn(never);
    const { deps } = make(vi.fn(async () => null), { sleep, lookupMs: 250 });
    await resolveSharedSource('/v.webm', deps);
    expect(sleep).toHaveBeenCalledWith(250);
  });
});

describe('shared syncer state', () => {
  // The syncer's helper files all work on the one state object created in shared-overlay-sync.js.
  it('declares every state field that the helper files use', () => {
    const read = (name: string) => fs.readFileSync(path.join(__dirname, '../../public', name), 'utf8');
    const sync = read('shared-overlay-sync.js');
    const start = sync.indexOf('const s = {');
    const declared = new Set([...sync.slice(start, sync.indexOf('  };', start)).matchAll(/^ {4}(\w+):/gm)].map((m) => m[1]));
    const used = ['recheck', 'measure', 'resume', 'plan', 'retry', 'push', 'pacing', 'verify', 'sync']
      .flatMap((part) => [...read(`shared-overlay-${part}.js`).matchAll(/\bs\.([a-zA-Z]\w*)/g)].map((m) => m[1]));
    expect(declared.size).toBeGreaterThan(10);
    expect([...new Set(used)].filter((field) => !declared.has(field))).toEqual([]);
  });
});

describe('shared overlay page', () => {
  it('warns that videos will stream when this browser cannot store them', () => {
    const warn = vi.fn();
    const page = vm.createContext({
      document: { currentScript: { dataset: { login: 'someone' } } },
      console: { warn },
      sharedStorageAvailable: () => false,
      createReadinessReporter: () => ({ send: () => {} }),
      connectSse: () => {},
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../public/shared-overlay.js'), 'utf8'), page);
    expect(warn).toHaveBeenCalledWith('Shared overlay: Cache Storage, IndexedDB or crypto.subtle is unavailable (use a secure https:// browser source URL); videos will stream when triggered.');
  });

  it('loads the helper scripts before the page script that uses them', () => {
    const view = fs.readFileSync(path.join(__dirname, '../../views/sharedOverlaySource.ejs'), 'utf8');
    const order = ['sseClient', 'shared-overlay-timing', 'shared-overlay-recheck', 'shared-overlay-measure', 'shared-overlay-resume', 'shared-overlay-plan', 'shared-overlay-retry', 'shared-overlay-source', 'shared-overlay-push', 'shared-overlay-pacing', 'shared-overlay-verify', 'shared-overlay-sync', 'shared-overlay-storage', 'shared-overlay-report', 'shared-overlay.js']
      .map((name) => view.indexOf(`/${name}`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('verifying the joined video before it is stored', () => {
  const deps = (storage: any, fetchRange: any, extra: object = {}) => ({
    storage, fetchRange, chunkBytes: 100, chunkPauseMs: 0, isPaused: () => false, sleep: async () => {}, ...extra,
  });
  const fakeClock = () => {
    const clock = { time: 0, sleeps: [] as number[] };
    return { clock, timing: { now: () => clock.time, sleep: async (ms: number) => { clock.sleeps.push(ms); clock.time += ms; } } };
  };
  /** The SHA-256 (hex) of the video `fakeFetch(size)` serves. */
  const goodHash = (size: number) => {
    const bytes = new Uint8Array(size);
    fakeChunks(size).reduce((at, c) => { bytes.set(c, at); return at + c.byteLength; }, 0);
    return createHash('sha256').update(bytes).digest('hex');
  };
  const listed = (url: string, size: number | null, sha256: string | null) => ({ url, size, sha256 });

  it('stores a video whose size and hash match, with the checked hash', async () => {
    const storage = memoryStorage();
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
    expect(events.filter((e) => e.type === 'stored')).toEqual([{ type: 'stored', url: '/a' }]);
  });

  it('accepts a listed hash in upper case', async () => {
    const storage = memoryStorage();
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([listed('/a', 250, goodHash(250).toUpperCase())]);
    await syncer.idle();
    expect(storage.videos.has('/a')).toBe(true);
  });

  it('with only a size listed, checks the size and stores without a hash', async () => {
    const storage = memoryStorage();
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(storage.metas.get('/a')).toEqual({ sha256: null });
  });

  it('with nothing listed, checks against the Content-Range total only', async () => {
    const storage = memoryStorage();
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('rejects a video whose length differs from the listed size, and never stores it', async () => {
    const storage = memoryStorage();
    const putVideo = vi.spyOn(storage, 'putVideo');
    const events: any[] = [];
    const logs: string[] = [];
    const holder: { syncer?: any } = {};
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), {
      log: (m: string) => logs.push(m),
      onEvent: (e: any) => { events.push(e); if (e.type === 'corrupt') void holder.syncer.sync([]); },
    }));
    holder.syncer = syncer;
    await syncer.sync([listed('/a', 251, null)]);
    await syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size' });
    expect(logs.some((m) => m.includes('size check') && m.includes('expected 251') && m.includes('got 250'))).toBe(true);
    expect(putVideo).not.toHaveBeenCalled();
    expect(storage.videos.has('/a')).toBe(false);
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('rejects a video shorter than the Content-Range total when no size is listed', async () => {
    const storage = memoryStorage();
    const putVideo = vi.spyOn(storage, 'putVideo');
    const events: any[] = [];
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async (_u: string, start: number) => ({ buffer: fakeBuf(start, start === 200 ? 240 : 250), total: 250 }));
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, {
      onEvent: (e: any) => { events.push(e); if (e.type === 'corrupt') void holder.syncer.sync([]); },
    }));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size' });
    expect(putVideo).not.toHaveBeenCalled();
  });

  it('rejects a video whose Content-Range total differs from the listed size', async () => {
    const storage = memoryStorage();
    const putVideo = vi.spyOn(storage, 'putVideo');
    const events: any[] = [];
    const holder: { syncer?: any } = {};
    // The bytes served add up to the listed 250, but the server's Content-Range says 260.
    const fetchRange = vi.fn(async (_u: string, start: number) => ({ buffer: fakeBuf(start, 250), total: 260 }));
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, {
      onEvent: (e: any) => { events.push(e); if (e.type === 'corrupt') void holder.syncer.sync([]); },
    }));
    await holder.syncer.sync([listed('/a', 250, null)]);
    await holder.syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size' });
    expect(putVideo).not.toHaveBeenCalled();
  });

  it('rejects a download whose later chunk reports a different total than the first, and never stores it', async () => {
    const storage = memoryStorage();
    const putVideo = vi.spyOn(storage, 'putVideo');
    const events: any[] = [];
    const logs: string[] = [];
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async (_u: string, start: number) => ({ buffer: fakeBuf(start, 250), total: start === 100 ? 251 : 250 }));
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, {
      log: (m: string) => logs.push(m),
      onEvent: (e: any) => { events.push(e); if (e.type === 'corrupt') void holder.syncer.sync([]); },
    }));
    await holder.syncer.sync([v('/a')]);
    await holder.syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size' });
    expect(logs.some((m) => m.includes('expected 250') && m.includes('got 251'))).toBe(true);
    expect(fetchRange).toHaveBeenCalledTimes(2); // stopped at the chunk that disagreed
    expect(putVideo).not.toHaveBeenCalled();
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('rejects a hash mismatch, retries from scratch with a doubling wait, and reports the recovery', async () => {
    const storage = memoryStorage();
    const { clock, timing } = fakeClock();
    const events: any[] = [];
    const logs: string[] = [];
    let bad = 2;
    const attempts: number[] = [];
    const fetchRange = vi.fn(async (_u: string, start: number) => {
      const buffer = fakeBuf(start, 250);
      if (start === 0) attempts.push(clock.time);
      if (bad > 0 && start === 0) { bad--; buffer[0] = 99; }
      return { buffer, total: 250 };
    });
    const syncer = createSharedSyncer(deps(storage, fetchRange, { ...timing, log: (m: string) => logs.push(m), onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(attempts).toEqual([0, 10000, 30000]); // each failure waits twice as long
    expect(events.filter((e) => e.type === 'corrupt')).toEqual([{ type: 'corrupt', url: '/a', reason: 'sha256' }, { type: 'corrupt', url: '/a', reason: 'sha256' }]);
    expect(events.filter((e) => e.type === 'stored')).toEqual([{ type: 'stored', url: '/a', recovered: true }]);
    // One log line per failed attempt, naming the check, the video and the hash it should have had.
    const failed = logs.filter((m) => m.startsWith('Shared video failed its '));
    expect(failed).toHaveLength(2);
    for (const line of failed) expect(line).toContain(`Shared video failed its sha256 check: /a (expected ${goodHash(250)}, got `);
    expect(fetchRange).toHaveBeenCalledTimes(9); // three chunks, three times: each retry starts over
    expect(storage.videos.get('/a')?.[0]).toBe(1);
  });

  it('never puts a mismatching video in Cache Storage', async () => {
    const storage = memoryStorage();
    const holder: { syncer?: any } = {};
    const fetchRange = vi.fn(async (_u: string, start: number) => {
      const buffer = fakeBuf(start, 250);
      buffer[1] = 77;
      return { buffer, total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => { if (e.type === 'corrupt') void holder.syncer.sync([]); } }));
    await holder.syncer.sync([listed('/a', 250, goodHash(250))]);
    await holder.syncer.idle();
    expect(storage.videos.size).toBe(0);
  });

  it('checks a video pushed with only a URL against the latest list, at once rather than at the retry', async () => {
    const storage = memoryStorage();
    const putVideo = vi.spyOn(storage, 'putVideo');
    const { clock, timing } = fakeClock();
    const corruptAt: number[] = [];
    const corrupt: any[] = [];
    let pushed = false;
    const holder: { syncer?: any } = {};
    holder.syncer = createSharedSyncer(deps(storage, fakeFetch(250), {
      ...timing,
      onEvent: (e: any) => {
        // /b fails first and waits for its retry; once /c is downloading, the Manager pushes /b.
        if (e.type === 'progress' && e.url === '/c' && !pushed) { pushed = true; void holder.syncer.fetchNow(v('/b')); }
        if (e.type !== 'corrupt') return;
        corruptAt.push(clock.time);
        corrupt.push(e);
        if (corruptAt.length === 2) void holder.syncer.sync([]);
      },
    }));
    await holder.syncer.sync([listed('/b', 250, 'f'.repeat(64)), listed('/c', 250, null)]);
    await holder.syncer.idle();
    // The first corruption is the background download; the second, before its 10 s retry was due, is the push.
    expect(corruptAt).toHaveLength(2);
    expect(corruptAt[1]).toBeLessThan(10000);
    expect(corrupt[1]).toEqual({ type: 'corrupt', url: '/b', reason: 'sha256' });
    expect(putVideo.mock.calls.filter(([u]) => u === '/b')).toEqual([]); // checked before any write, so sync([]) deleted nothing
  });

  it('does not keep bytes cached when the list changes their digest while they are stored, and checks them again', async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let storing: () => void = () => {};
    const storeStarted = new Promise<void>((resolve) => { storing = resolve; });
    const basePut = storage.putVideo;
    let first = true;
    storage.putVideo = async (u: string, b: Uint8Array, m: { sha256: string | null }) => {
      if (first) { first = false; storing(); await gate; }
      await basePut(u, b, m);
    };
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([listed('/a', 250, null)]);
    await storeStarted;
    await syncer.sync([listed('/a', 250, goodHash(250))]); // a digest the first copy was never checked against
    release();
    await syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(6); // the unchecked copy was dropped and downloaded again
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
  });

  it('does not accept a stale cached copy as stored when deleting it failed, and checks the chunks again', async () => {
    const storage = memoryStorage();
    const { timing } = fakeClock();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let storing: () => void = () => {};
    const storeStarted = new Promise<void>((resolve) => { storing = resolve; });
    const basePut = storage.putVideo;
    let first = true;
    storage.putVideo = async (u: string, b: Uint8Array, m: { sha256: string | null }) => {
      if (first) { first = false; storing(); await gate; }
      await basePut(u, b, m);
    };
    const baseDelete = storage.deleteVideo;
    let failDelete = true;
    storage.deleteVideo = async (u: string) => {
      if (failDelete) { failDelete = false; throw new Error('quota'); }
      await baseDelete(u);
    };
    const events: any[] = [];
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { ...timing, log: () => {}, onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, null)]);
    await storeStarted;
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    release();
    await syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(3); // the kept chunks were checked again, not downloaded again
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) }); // the retry replaced the stale copy instead of accepting it
    expect(events.filter((e) => e.type === 'stored')).toEqual([{ type: 'stored', url: '/a', recovered: true }]);
  });

  it('keeps retrying the delete of a stale cached copy when a list refresh arrives before the retry', async () => {
    const storage = memoryStorage();
    const { timing } = fakeClock();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let storing: () => void = () => {};
    const storeStarted = new Promise<void>((resolve) => { storing = resolve; });
    const basePut = storage.putVideo;
    let first = true;
    storage.putVideo = async (u: string, b: Uint8Array, m: { sha256: string | null }) => {
      if (first) { first = false; storing(); await gate; }
      await basePut(u, b, m);
    };
    const baseDelete = storage.deleteVideo;
    let deletes = 0;
    storage.deleteVideo = async (u: string) => {
      if (deletes++ === 0) throw new Error('quota');
      await baseDelete(u);
    };
    const holder: { syncer?: any } = {};
    const list = [listed('/a', 250, goodHash(250))];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), {
      ...timing,
      log: (m: string) => { if (m.startsWith('Shared video download failed')) void holder.syncer.sync(list); }, // the refresh lands before the retry
    }));
    holder.syncer = syncer;
    await syncer.sync([listed('/a', 250, null)]);
    await storeStarted;
    await syncer.sync(list);
    release();
    await syncer.idle();
    expect(deletes).toBeGreaterThanOrEqual(2); // the failed delete was retried despite the refresh
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
  });

  it('does not store bytes checked against a digest the list changed while they were being checked', async () => {
    const storage = memoryStorage();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let hashing: () => void = () => {};
    const hashStarted = new Promise<void>((resolve) => { hashing = resolve; });
    const realCrypto = context.crypto;
    let first = true;
    context.crypto = { subtle: { digest: async (...args: any[]) => { if (first) { first = false; hashing(); await gate; } return realCrypto.subtle.digest(...args); } } };
    try {
      const putVideo = vi.spyOn(storage, 'putVideo');
      const { timing } = fakeClock();
      const holder: { syncer?: any } = {};
      holder.syncer = createSharedSyncer(deps(storage, fakeFetch(250), { ...timing, onEvent: (e: any) => { if (e.type === 'corrupt') void holder.syncer.sync([]); } }));
      const syncer = holder.syncer;
      await syncer.sync([listed('/a', 250, goodHash(250))]);
      await hashStarted;
      await syncer.sync([listed('/a', 250, goodHash(250).replace(/^./, (c) => (c === '0' ? '1' : '0')))]);
      release();
      await syncer.idle();
      expect(putVideo).not.toHaveBeenCalled(); // the first copy was never stored, and the download that replaced it failed its new digest
    } finally {
      context.crypto = realCrypto;
    }
  });

  it('still reports the corruption when clearing the bad chunks fails', async () => {
    const storage = memoryStorage();
    const events: any[] = [];
    const logs: string[] = [];
    const holder: { syncer?: any } = {};
    storage.clearChunks = async () => { throw new Error('idb gone'); };
    holder.syncer = createSharedSyncer(deps(storage, fakeFetch(250), {
      log: (m: string) => logs.push(m),
      onEvent: (e: any) => { events.push(e); if (e.type === 'corrupt') void holder.syncer.sync([]); },
    }));
    await holder.syncer.sync([listed('/a', 251, null)]);
    await holder.syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size' });
    expect(logs.some((m) => m.startsWith('Shared video chunk cleanup failed: /a'))).toBe(true);
  });

  it('logs a failed cache write under its own message, keeps the chunks and retries without refetching', async () => {
    const storage = memoryStorage();
    const { timing } = fakeClock();
    const logs: string[] = [];
    const basePut = storage.putVideo;
    let failing = true;
    storage.putVideo = async (u: string, b: Uint8Array, m: { sha256: string | null }) => {
      if (failing) { failing = false; throw new Error('quota'); }
      await basePut(u, b, m);
    };
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { ...timing, log: (m: string) => logs.push(m) }));
    await syncer.sync([v('/a')]);
    await syncer.idle();
    expect(logs.some((m) => m.startsWith('Shared video cache write failed: /a'))).toBe(true);
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(fetchRange).toHaveBeenCalledTimes(3);
  });

  it('does not store a video that left the list while its hash was being computed', async () => {
    const storage = memoryStorage();
    const events: any[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let hashing: () => void = () => {};
    const hashStarted = new Promise<void>((resolve) => { hashing = resolve; });
    const realCrypto = context.crypto;
    context.crypto = { subtle: { digest: async (...args: any[]) => { hashing(); await gate; return realCrypto.subtle.digest(...args); } } };
    try {
      const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { onEvent: (e: any) => events.push(e) }));
      await syncer.sync([listed('/a', 250, goodHash(250))]);
      await hashStarted;
      await syncer.sync([v('/b')]);
      release();
      await syncer.idle();
      expect(storage.videos.has('/a')).toBe(false);
      expect(storage.chunks.has('/a')).toBe(false);
      expect(events.some((e) => e.type === 'corrupt' || (e.type === 'stored' && e.url === '/a'))).toBe(false);
    } finally {
      context.crypto = realCrypto;
    }
  });

  it('keeps the active download\'s chunks when a list update arrives while the chunks are being joined', async () => {
    const storage = memoryStorage({ videos: ['/b'], chunks: { '/b': ['x'] } });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let joining: () => void = () => {};
    const joinStarted = new Promise<void>((resolve) => { joining = resolve; });
    const baseGet = storage.getChunk;
    storage.getChunk = async (u: string, i: number) => { if (u === '/a' && i === 1) { joining(); await gate; } return baseGet(u, i); };
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([v('/a')]);
    await joinStarted;
    await syncer.sync([v('/a'), v('/b')]); // /b is stored with leftover chunks: they go, /a's must not
    expect(storage.chunks.has('/b')).toBe(false);
    release();
    await syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('does not report a removal during the join as a corrupt video', async () => {
    const storage = memoryStorage();
    const events: any[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let joining: () => void = () => {};
    const joinStarted = new Promise<void>((resolve) => { joining = resolve; });
    const baseGet = storage.getChunk;
    storage.getChunk = async (u: string, i: number) => { if (i === 1) { joining(); await gate; } return baseGet(u, i); };
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, null)]);
    await joinStarted;
    await syncer.sync([]);
    await storage.clearChunks('/a'); // what the removal's cleanup does under the join
    release();
    await syncer.idle();
    expect(events.some((e) => e.type === 'corrupt')).toBe(false);
    expect(storage.videos.has('/a')).toBe(false);
  });

  it('joins a 64 MiB video into exactly one full-size buffer, reading the chunks one at a time', async () => {
    const MIB = 1024 * 1024;
    const total = 64 * MIB;
    const big = vm.createContext({ setTimeout, clearTimeout, AbortController, crypto: webcrypto, allocations: [] as number[] });
    vm.runInContext(`const Real = Uint8Array; const Counting = class extends Real { constructor(a, ...r) { super(a, ...r); const copies = typeof a === 'number' || (a && a.buffer !== undefined); if (copies && this.byteLength >= 32 * 1048576) allocations.push(this.byteLength); } }; globalThis.Uint8Array = Counting;\n${source}\nthis.api = { createSharedSyncer };`, big);
    let inFlight = 0;
    let peakInFlight = 0;
    const puts: Array<{ bytes: Uint8Array; meta: any }> = [];
    const chunkCount = 8;
    const storage = {
      listVideos: async () => [], listPartial: async () => [], clearChunks: async () => {}, deleteVideo: async () => {},
      countChunks: async () => chunkCount, chunkTotal: async () => total, putChunk: async () => {},
      getChunk: async (_u: string, i: number) => {
        inFlight++; peakInFlight = Math.max(peakInFlight, inFlight);
        const chunk = new Uint8Array(8 * MIB).fill(i + 1);
        await Promise.resolve();
        inFlight--;
        return chunk.buffer;
      },
      putVideo: async (_u: string, bytes: Uint8Array, meta: any) => { puts.push({ bytes, meta }); },
    };
    const syncer = big.api.createSharedSyncer({ storage, fetchRange: async () => { throw new Error('no fetch'); }, chunkBytes: 8 * MIB, chunkPauseMs: 0, isPaused: () => false, sleep: async () => {} });
    const whole = createHash('sha256');
    for (let i = 0; i < chunkCount; i++) whole.update(new Uint8Array(8 * MIB).fill(i + 1));
    await syncer.sync([{ url: '/big', size: total, sha256: whole.digest('hex') }]);
    await syncer.idle();
    expect(puts).toHaveLength(1);
    expect(puts[0]?.bytes.byteLength).toBe(total);
    expect(puts[0]?.bytes[0]).toBe(1);
    expect(puts[0]?.bytes[total - 1]).toBe(chunkCount);
    expect(big.allocations).toEqual([total]);
    expect(peakInFlight).toBe(1);
  });
});

describe('re-checking cached copies against the list', () => {
  const deps = (storage: any, fetchRange: any, extra: object = {}) => ({
    storage, fetchRange, chunkBytes: 100, chunkPauseMs: 0, isPaused: () => false, sleep: async () => {}, ...extra,
  });
  const fakeClock = () => {
    const clock = { time: 0 };
    return { timing: { now: () => clock.time, sleep: async (ms: number) => { clock.time += ms; } } };
  };
  /** The SHA-256 (hex) of the video `fakeFetch(size)` serves. */
  const goodHash = (size: number) => {
    const bytes = new Uint8Array(size);
    fakeChunks(size).reduce((at, c) => { bytes.set(c, at); return at + c.byteLength; }, 0);
    return createHash('sha256').update(bytes).digest('hex');
  };
  const listed = (url: string, size: number | null, sha256: string | null) => ({ url, size, sha256 });
  /** Storage holding `/a` as a checked copy (so with headers) of `size` bytes and the digest `sha256`. */
  const withCopy = (size: number, sha256: string | null, url = '/a') => {
    const storage = memoryStorage();
    storage.videos.set(url, new Uint8Array(size).fill(9));
    storage.metas.set(url, { sha256 });
    return storage;
  };

  it('deletes a copy whose digest disagrees, downloads it again and stores it checked, reporting the recovery', async () => {
    const storage = withCopy(250, 'ff'.repeat(32));
    const events: any[] = [];
    const logs: string[] = [];
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { log: (m: string) => logs.push(m), onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'sha256', source: 'cache' });
    expect(events.filter((e) => e.type === 'corrupt')).toHaveLength(1);
    expect(logs.some((m) => m.includes('cached copy failed its sha256 check: /a'))).toBe(true);
    expect(fetchRange).toHaveBeenCalledTimes(3);
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
    expect(events.filter((e) => e.type === 'stored')).toEqual([{ type: 'stored', url: '/a', recovered: true }]);
  });

  it('deletes a copy whose size disagrees and downloads it again', async () => {
    const storage = withCopy(200, null);
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size', source: 'cache' });
    expect(storage.videos.get('/a')?.byteLength).toBe(250);
  });

  it('leaves a copy that agrees alone: no delete, no download, no body read', async () => {
    const storage = withCopy(250, goodHash(250));
    const deleteVideo = vi.spyOn(storage, 'deleteVideo');
    const fetchRange = fakeFetch(250);
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fetchRange, { onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(deleteVideo).not.toHaveBeenCalled();
    expect(fetchRange).not.toHaveBeenCalled();
    expect(storage.videoSize).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'corrupt')).toBe(false);
  });

  it('keeps a copy stored without a digest when the list has one, so no library is downloaded again', async () => {
    const storage = withCopy(250, null);
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(fetchRange).not.toHaveBeenCalled();
    expect(storage.videos.has('/a')).toBe(true);
  });

  it('measures legacy copies once and downloads nothing when their sizes agree', async () => {
    const urls = ['/a', '/b', '/c', '/d', '/e']; // stored before the checked store: no headers
    const storage = memoryStorage({ videos: urls });
    urls.forEach((u, i) => storage.videos.set(u, new Uint8Array(100 + i)));
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    const list = urls.map((u, i) => listed(u, 100 + i, null));
    await syncer.sync(list);
    await syncer.sync(list); // a list change later: the sizes are remembered
    await syncer.idle();
    expect(fetchRange).not.toHaveBeenCalled();
    expect(storage.videoSize).toHaveBeenCalledTimes(5);
  });

  it('does not measure a legacy copy when the list gives its video no size', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([listed('/a', null, goodHash(250))]);
    await syncer.idle();
    expect(storage.videoSize).not.toHaveBeenCalled();
    expect(storage.videos.has('/a')).toBe(true);
  });

  it('replaces a legacy copy whose measured size disagrees', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videos.set('/a', new Uint8Array(200));
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { onEvent: (e: any) => events.push(e) }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(events).toContainEqual({ type: 'corrupt', url: '/a', reason: 'size', source: 'cache' });
    expect(storage.videos.get('/a')?.byteLength).toBe(250);
  });

  it('leaves a legacy copy alone when its size cannot be read', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videoSize.mockRejectedValue(new Error('boom'));
    const logs: string[] = [];
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { log: (m: string) => logs.push(m) }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(fetchRange).not.toHaveBeenCalled();
    expect(logs).toContain('Shared video size check failed: /a');
  });

  it('logs a legacy copy that cannot be read once, however many lists arrive, and still retries the read', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videoSize.mockRejectedValue(new Error('boom'));
    const logs: string[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: (m: string) => logs.push(m) }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(storage.videoSize).toHaveBeenCalledTimes(2);
    expect(logs.filter((m) => m === 'Shared video size check failed: /a')).toHaveLength(1);
  });

  it('logs again for a copy that left the list and came back', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videoSize.mockRejectedValue(new Error('boom'));
    const logs: string[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: (m: string) => logs.push(m) }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.sync([]);
    storage.videos.set('/a', new Uint8Array(0));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(logs.filter((m) => m === 'Shared video size check failed: /a')).toHaveLength(2);
  });

  it('gives up on a legacy read that never settles, so the next one still runs', async () => {
    const storage = memoryStorage({ videos: ['/a', '/b'] });
    storage.videoSize.mockImplementation((u: string) => (u === '/a' ? new Promise<number>(() => {}) : Promise.resolve(250)));
    const logs: string[] = [];
    const realSetTimeout = context.setTimeout;
    context.setTimeout = (fn: () => void) => realSetTimeout(fn, 0); // the read deadline passes at once
    try {
      const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: (m: string) => logs.push(m) }));
      await syncer.sync([listed('/a', 250, null), listed('/b', 250, null)]);
      await syncer.idle();
    } finally {
      context.setTimeout = realSetTimeout;
    }
    expect(storage.videoSize).toHaveBeenCalledWith('/b');
    expect(logs).toContain('Shared video size check failed: /a');
  });

  it('downloads again on a push when the legacy copy cannot be measured', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videoSize.mockRejectedValue(new Error('boom'));
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { log: () => {} }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.idle();
    expect(fetchRange).not.toHaveBeenCalled(); // a list update leaves it alone
    expect(await syncer.fetchNow({ url: '/a' })).toBe('fetching');
    await syncer.idle();
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
  });

  it('keeps the active replacement download\'s chunks when a list update arrives meanwhile, ending with one verified copy', async () => {
    const storage = withCopy(250, 'ff'.repeat(32));
    const holder: { syncer?: any } = {};
    const list = [listed('/a', 250, goodHash(250))];
    let updated = false;
    const fetchRange = vi.fn(async (_u: string, start: number) => {
      if (start === 100 && !updated) { updated = true; await holder.syncer.sync(list); } // the same list again, mid-download
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync(list);
    await holder.syncer.idle();
    expect(fetchRange).toHaveBeenCalledTimes(3); // the refresh did not wipe or restart the download
    expect(marks(storage.videos.get('/a'))).toEqual([1, 2, 3]);
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
    expect(storage.chunks.has('/a')).toBe(false);
  });

  it('leaves nothing stored or half-downloaded when the video leaves the list while its copy is being replaced', async () => {
    const storage = withCopy(250, 'ff'.repeat(32));
    const holder: { syncer?: any } = {};
    let left = false;
    const fetchRange = vi.fn(async (_u: string, start: number) => {
      if (start === 100 && !left) { left = true; await holder.syncer.sync([]); }
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([listed('/a', 250, goodHash(250))]);
    await holder.syncer.idle();
    expect(storage.videos.has('/a')).toBe(false);
    expect(storage.chunks.has('/a')).toBe(false);
    expect(fetchRange).toHaveBeenCalledTimes(2); // the download was abandoned after the chunk in flight
  });

  describe('a list update while a disagreeing copy is being deleted', () => {
    /** Storage whose delete of `/a` waits for `release`, with `deleting` resolving once it has started. */
    const slowDelete = () => {
      const storage = withCopy(250, 'ff'.repeat(32));
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let started: () => void = () => {};
      const deleting = new Promise<void>((resolve) => { started = resolve; });
      const baseDelete = storage.deleteVideo;
      const deleteVideo = vi.fn(async (u: string) => { started(); await gate; await baseDelete(u); });
      storage.deleteVideo = deleteVideo;
      return { storage, release, deleting, deleteVideo };
    };

    it('ends with one verified copy when the next list still has the video', async () => {
      const { storage, release, deleting, deleteVideo } = slowDelete();
      const fetchRange = fakeFetch(250);
      const syncer = createSharedSyncer(deps(storage, fetchRange));
      const list = [listed('/a', 250, goodHash(250))];
      const first = syncer.sync(list);
      await deleting;
      const second = syncer.sync(list);
      release();
      await Promise.all([first, second]);
      await syncer.idle();
      expect(deleteVideo).toHaveBeenCalledTimes(1);
      expect(fetchRange).toHaveBeenCalledTimes(3);
      expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
      expect(storage.chunks.has('/a')).toBe(false);
    });

    it('stores nothing and leaves no chunks when the next list drops the video', async () => {
      const { storage, release, deleting } = slowDelete();
      const fetchRange = fakeFetch(250);
      const syncer = createSharedSyncer(deps(storage, fetchRange));
      const first = syncer.sync([listed('/a', 250, goodHash(250))]);
      await deleting;
      const second = syncer.sync([]);
      release();
      await Promise.all([first, second]);
      await syncer.idle();
      expect(storage.videos.has('/a')).toBe(false);
      expect(storage.chunks.has('/a')).toBe(false);
      expect(fetchRange).not.toHaveBeenCalled();
    });
  });

  it('does not delete a copy for an older list that a newer list, which it agrees with, overtook during the removals', async () => {
    const storage = withCopy(250, goodHash(250));
    storage.videos.set('/old', new Uint8Array(0));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => {};
    const removing = new Promise<void>((resolve) => { started = resolve; });
    const baseDelete = storage.deleteVideo;
    const deleteVideo = vi.fn(async (u: string) => { if (u === '/old') { started(); await gate; } await baseDelete(u); });
    storage.deleteVideo = deleteVideo;
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange));
    const older = syncer.sync([listed('/a', 250, 'ff'.repeat(32))]); // says the copy is bad, and drops /old
    await removing;
    const newer = syncer.sync([listed('/a', 250, goodHash(250))]); // says it is fine
    release();
    await Promise.all([older, newer]);
    await syncer.idle();
    expect(deleteVideo).not.toHaveBeenCalledWith('/a');
    expect(fetchRange).not.toHaveBeenCalled();
    expect(storage.videos.has('/a')).toBe(true);
  });

  it('carries on with the rest of the list when deleting one disagreeing copy fails, and retries it', async () => {
    const storage = withCopy(250, 'ff'.repeat(32));
    storage.videos.set('/b', new Uint8Array(0));
    const baseDelete = storage.deleteVideo;
    let failures = 1;
    storage.deleteVideo = async (u: string) => {
      if (u === '/a' && failures-- > 0) throw new Error('quota');
      await baseDelete(u);
    };
    const { timing } = fakeClock();
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { ...timing, log: () => {} }));
    await syncer.sync([listed('/b', null, null), listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) }); // the retry deleted the bad copy and stored a good one
    expect(storage.videos.has('/b')).toBe(true);
  });

  it('replaces a disagreeing copy that appears while a download of the video is running, through that download', async () => {
    const storage = memoryStorage();
    const deleteVideo = vi.spyOn(storage, 'deleteVideo');
    const holder: { syncer?: any } = {};
    let marked = false;
    const fetchRange = vi.fn(async (_u: string, start: number) => {
      if (start === 100 && !marked) {
        marked = true;
        // A copy appears that disagrees with the list while the download is running (e.g. another page stored one).
        storage.videos.set('/a', new Uint8Array(10));
        storage.metas.set('/a', { sha256: 'ff'.repeat(32) });
        await holder.syncer.sync([listed('/a', 250, goodHash(250))]);
      }
      return { buffer: fakeBuf(start, 250), total: 250 };
    });
    holder.syncer = createSharedSyncer(deps(storage, fetchRange));
    await holder.syncer.sync([listed('/a', 250, goodHash(250))]);
    await holder.syncer.idle();
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
    expect(storage.videos.get('/a')?.byteLength).toBe(250);
    expect(deleteVideo).not.toHaveBeenCalled(); // the running download replaces it; a delete could race its store
  });

  it('carries on with the rest of the list when clearing one replaced copy\'s chunks fails, and clears them before its download starts', async () => {
    const storage = withCopy(250, 'ff'.repeat(32));
    storage.chunks.set('/a', [fakeBuf(0, 250)]); // a leftover chunk a resumed download would wrongly build on
    storage.totals.set('/a', 250);
    const baseClear = storage.clearChunks;
    let failures = 1;
    storage.clearChunks = async (u: string) => {
      if (u === '/a' && failures-- > 0) throw new Error('quota');
      await baseClear(u);
    };
    const fetchRange = fakeFetch(250);
    const logs: string[] = [];
    const syncer = createSharedSyncer(deps(storage, fetchRange, { log: (m: string) => logs.push(m) }));
    await syncer.sync([listed('/b', null, null), listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(logs.some((m) => m.includes('chunk cleanup failed: /a'))).toBe(true);
    expect(storage.videos.has('/b')).toBe(true); // the rest of the list was still queued
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
    expect(fetchRange.mock.calls.filter((c) => c[0] === '/a')).toHaveLength(3); // from the start, not resumed
  });

  it('stops invalidating copies for an older list once a newer list arrives', async () => {
    const storage = withCopy(250, 'ff'.repeat(32), '/a');
    storage.videos.set('/b', new Uint8Array(250).fill(9));
    storage.metas.set('/b', { sha256: goodHash(250) });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => {};
    const deleting = new Promise<void>((resolve) => { started = resolve; });
    const baseDelete = storage.deleteVideo;
    const deleteVideo = vi.fn(async (u: string) => { if (u === '/a') { started(); await gate; } await baseDelete(u); });
    storage.deleteVideo = deleteVideo;
    const events: any[] = [];
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { onEvent: (e: any) => events.push(e), log: () => {} }));
    const older = syncer.sync([listed('/a', 250, goodHash(250)), listed('/b', 250, 'ee'.repeat(32))]); // says both are bad
    await deleting;
    const newer = syncer.sync([listed('/a', 250, goodHash(250)), listed('/b', 250, goodHash(250))]); // /b is fine after all
    release();
    await Promise.all([older, newer]);
    await syncer.idle();
    expect(deleteVideo).not.toHaveBeenCalledWith('/b');
    expect(events.filter((e) => e.type === 'corrupt' && e.url === '/b')).toHaveLength(0);
  });

  it('keeps a legacy copy\'s measured size when deleting it fails, so the next list does not read its body again', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videos.set('/a', new Uint8Array(200));
    storage.deleteVideo = async () => { throw new Error('quota'); };
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: () => {}, sleep: () => new Promise<void>(() => {}) }));
    await syncer.sync([listed('/a', 250, null)]);
    await syncer.sync([listed('/a', 250, null)]);
    expect(storage.videoSize).toHaveBeenCalledTimes(1);
  });

  it('leaves a copy known to be invalid out of the readiness report until it is replaced', async () => {
    const storage = memoryStorage({ videos: ['/a', '/b'] });
    storage.videos.set('/a', new Uint8Array(200)); // legacy, measured: disagrees with the listed 250
    storage.videos.set('/b', new Uint8Array(100)); // legacy, measured: agrees
    storage.deleteVideo = async () => { throw new Error('quota'); };
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: () => {}, sleep: () => new Promise<void>(() => {}) }));
    await syncer.sync([listed('/a', 250, null), listed('/b', 100, null)]);
    const reported = syncer.reportable(await storage.listVideos());
    expect(reported).toEqual([{ url: '/b', sha256: null, size: 100 }]);
  });

  it('judges a push against the list as it is after a legacy copy is measured', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videos.set('/a', new Uint8Array(100));
    let measuring = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => {};
    const reading = new Promise<void>((resolve) => { started = resolve; });
    storage.videoSize = vi.fn(async (u: string) => {
      if (!measuring) throw new Error('unreadable'); // the first sync cannot measure it, so leaves it alone
      started();
      await gate;
      return storage.videos.get(u)?.byteLength ?? null;
    });
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: () => {} }));
    await syncer.sync([listed('/a', 200, null)]);
    measuring = true;
    const pushed = syncer.fetchNow({ url: '/a' }); // captures the listed 200, then measures
    await reading;
    const newer = syncer.sync([listed('/a', 100, null)]); // the list now agrees with the 100-byte copy
    release();
    expect(await pushed).toBe('ignored');
    await newer;
    await syncer.idle();
    expect(storage.videos.get('/a')?.byteLength).toBe(100); // not deleted and fetched again
  });

  it('does not apply a legacy measurement to a copy that replaced it while it was being read', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videos.set('/a', new Uint8Array(100));
    let measuring = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => {};
    const reading = new Promise<void>((resolve) => { started = resolve; });
    storage.videoSize = vi.fn(async (u: string) => {
      if (!measuring) throw new Error('unreadable');
      const size = storage.videos.get(u)?.byteLength ?? null; // the read of the old copy, which finishes later
      started();
      await gate;
      return size;
    });
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: () => {} }));
    await syncer.sync([listed('/a', 200, null)]);
    measuring = true;
    const pushed = syncer.fetchNow({ url: '/a' });
    await reading;
    storage.videos.set('/a', new Uint8Array(250).fill(9)); // a checked copy replaces it meanwhile
    storage.metas.set('/a', { sha256: goodHash(250) });
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    release();
    expect(await pushed).toBe('ignored');
    await syncer.idle();
    expect(storage.videos.get('/a')?.byteLength).toBe(250);
  });

  it('fetches a pushed video when its legacy copy is deleted while it is being measured', async () => {
    const storage = memoryStorage({ videos: ['/a'] });
    storage.videos.set('/a', new Uint8Array(100));
    let measuring = false;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started: () => void = () => {};
    const reading = new Promise<void>((resolve) => { started = resolve; });
    storage.videoSize = vi.fn(async () => {
      if (!measuring) throw new Error('unreadable');
      started();
      await gate;
      return 100;
    });
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: () => {} }));
    await syncer.sync([listed('/a', 250, null)]);
    measuring = true;
    const pushed = syncer.fetchNow({ url: '/a' });
    await reading;
    storage.videos.delete('/a');
    release();
    expect(await pushed).toBe('fetching');
    await syncer.idle();
    expect(storage.videos.get('/a')?.byteLength).toBe(250);
  });

  it('shares a legacy measurement under way between a sync and a push, reading bodies one at a time', async () => {
    const storage = memoryStorage({ videos: ['/a', '/b'] });
    storage.videos.set('/a', new Uint8Array(100));
    storage.videos.set('/b', new Uint8Array(120));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = 0;
    let most = 0;
    storage.videoSize = vi.fn(async (u: string) => {
      active++;
      most = Math.max(most, active);
      await gate;
      active--;
      return storage.videos.get(u)?.byteLength ?? null;
    });
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250), { log: () => {} }));
    const synced = syncer.sync([listed('/a', 100, null), listed('/b', 120, null)]);
    await waitFor(() => expect(storage.videoSize).toHaveBeenCalledTimes(1)); // /a is being measured
    const pushedA = syncer.fetchNow({ url: '/a' }); // asks for the same measurement
    const pushedB = syncer.fetchNow({ url: '/b' }); // has to wait for its turn
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    expect(await pushedA).toBe('ignored');
    expect(await pushedB).toBe('ignored');
    await synced;
    expect(storage.videoSize).toHaveBeenCalledTimes(2); // once per copy
    expect(most).toBe(1);
  });

  it('fetches a pushed video again when its stored copy disagrees with the list', async () => {
    const storage = withCopy(250, 'ff'.repeat(32));
    const fetchRange = fakeFetch(250);
    const syncer = createSharedSyncer(deps(storage, fetchRange, { log: () => {} }));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    storage.videos.set('/a', new Uint8Array(250).fill(9)); // a bad copy shows up after the sync
    storage.metas.set('/a', { sha256: 'ee'.repeat(32) });
    expect(await syncer.fetchNow({ url: '/a' })).toBe('fetching');
    await syncer.idle();
    expect(storage.metas.get('/a')).toEqual({ sha256: goodHash(250) });
  });

  it('ignores a push for a stored copy that agrees', async () => {
    const storage = withCopy(250, goodHash(250));
    const syncer = createSharedSyncer(deps(storage, fakeFetch(250)));
    await syncer.sync([listed('/a', 250, goodHash(250))]);
    await syncer.idle();
    expect(await syncer.fetchNow({ url: '/a' })).toBe('ignored');
  });
});
