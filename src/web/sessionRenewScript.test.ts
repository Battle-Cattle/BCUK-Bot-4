import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const source = fs.readFileSync(path.join(__dirname, '../../public/session-renew.js'), 'utf8');

/** Runs session-renew.js in a stub browser; returns its listeners, the fetch mock and the clock. */
function run(token: string | undefined, status = 204) {
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const doc = { hidden: false, body: { dataset: { csrfToken: token } }, addEventListener: (t: string, l: any) => (listeners[t] ??= []).push(l) };
  const reload = vi.fn();
  const fetchMock = vi.fn(() => Promise.resolve({ status }));
  const win = { location: { reload }, addEventListener: (t: string, l: any) => (listeners[t] ??= []).push(l) };
  const clock = { now: 1_000_000 };
  const DateStub = { now: () => clock.now };
  vm.runInNewContext(source, { document: doc, window: win, fetch: fetchMock, Date: DateStub });
  return { listeners, fetchMock, reload, clock, doc };
}

describe('session-renew.js', () => {
  it('posts with the CSRF token when the tab becomes visible after a while', () => {
    const { listeners, fetchMock, clock } = run('tok');
    clock.now += 6 * 60 * 1000;
    listeners.visibilitychange![0]!({});
    expect(fetchMock).toHaveBeenCalledWith('/api/session/renew', expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-CSRF-Token': 'tok' }) }));
  });

  it('does not post within five minutes, while hidden, or without a token', () => {
    const a = run('tok');
    a.listeners.visibilitychange![0]!({});
    expect(a.fetchMock).not.toHaveBeenCalled();
    const b = run('tok');
    b.clock.now += 6 * 60 * 1000;
    b.doc.hidden = true;
    b.listeners.visibilitychange![0]!({});
    expect(b.fetchMock).not.toHaveBeenCalled();
    const c = run('');
    c.clock.now += 6 * 60 * 1000;
    c.listeners.visibilitychange![0]!({});
    expect(c.fetchMock).not.toHaveBeenCalled();
  });

  it('renews on a bfcache restore only, and reloads after a 401', async () => {
    const { listeners, fetchMock, reload, clock } = run('tok', 401);
    clock.now += 6 * 60 * 1000;
    listeners.pageshow![0]!({ persisted: false });
    expect(fetchMock).not.toHaveBeenCalled();
    listeners.pageshow![0]!({ persisted: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    await new Promise((r) => setTimeout(r, 0));
    expect(reload).toHaveBeenCalled();
  });
});
