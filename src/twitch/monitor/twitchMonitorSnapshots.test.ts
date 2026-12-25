import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  nextSnapshot, applyAnswers, newestStream, applyWhileOpen, closeChecks, holdImmediateChecks,
} from './twitchMonitorSnapshots';
import { getStreamStats, resetStreamStatsForTests } from './streamStatsStore';
import type { TwitchStream } from '../twitchApi';

const stream = { user_id: 'u1', user_login: 'alice', game_name: 'Chess', title: 'hi', type: 'live' } as TwitchStream;
const live = new Map([['u1', stream]]);

beforeEach(() => resetStreamStatsForTests());

describe('applyAnswers', () => {
  it('drops an answer older than one already applied, login by login', () => {
    const older = nextSnapshot();
    const newer = nextSnapshot();
    expect(applyAnswers(new Map([['snap-a', 'u1']]), new Map(), newer).size).toBe(1);

    const current = applyAnswers(new Map([['snap-a', 'u1'], ['snap-b', 'u1']]), live, older);

    expect([...current.keys()]).toEqual(['snap-b']);
    expect(newestStream('snap-a')).toBeUndefined();
    expect(newestStream('snap-b')).toBe(stream);
    expect(getStreamStats('snap-a')).toMatchObject({ live: false });
    expect(getStreamStats('snap-b')).toMatchObject({ live: true });
  });

  it('applies answers that arrive in the order they were asked', () => {
    const first = nextSnapshot();
    const second = nextSnapshot();
    applyAnswers(new Map([['snap-c', 'u1']]), live, first);

    expect(applyAnswers(new Map([['snap-c', 'u1']]), new Map(), second).size).toBe(1);
    expect(newestStream('snap-c')).toBeUndefined();
  });
});

describe('closeChecks', () => {
  it('waits for a check that is applying, and drops later ones until the next startup', async () => {
    let finish!: () => void;
    const running = applyWhileOpen(() => new Promise<void>((resolve) => { finish = resolve; }));
    let closed = false;
    const close = closeChecks().then(() => { closed = true; });
    const late = vi.fn(async () => {});

    await applyWhileOpen(late);
    expect(late).not.toHaveBeenCalled();
    expect(closed).toBe(false);
    finish();
    await Promise.all([running, close]);

    await holdImmediateChecks(Promise.resolve());
    await applyWhileOpen(late);
    expect(late).toHaveBeenCalledTimes(1);
  });
});
