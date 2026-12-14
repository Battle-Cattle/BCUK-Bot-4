import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const scriptPath = path.join(__dirname, '../../public/dashboard-reconnect.js');

/** Runs public/dashboard-reconnect.js against a stub modal of the given kind and a stub sessionStorage. */
function run(kind: string | null, stored: Record<string, string> = {}, storageThrows = false) {
  const store: Record<string, string> = { ...stored };
  const modal = { style: { display: '' }, dataset: kind ? { reconnectKind: kind } : {} };
  let onClick: (() => void) | undefined;
  const button = { addEventListener: (_: string, fn: () => void) => { onClick = fn; } };
  const context = {
    document: { getElementById: (id: string) => (id === 'reconnect-modal' ? modal : id === 'dismiss-reconnect-modal' ? button : null) },
    sessionStorage: {
      getItem: (k: string) => { if (storageThrows) throw new Error('blocked'); return store[k] ?? null; },
      setItem: (k: string, v: string) => { if (storageThrows) throw new Error('blocked'); store[k] = v; },
    },
  };
  vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), context);
  return { modal, store, dismiss: () => onClick?.() };
}

describe('dashboard-reconnect.js', () => {
  it('remembers the token notice under its original key', () => {
    const { modal, store, dismiss } = run('token');
    dismiss();
    expect(modal.style.display).toBe('none');
    expect(store).toEqual({ twitch_reconnect_dismissed: '1' });
  });

  it('remembers the missing-scope notice under its own key', () => {
    const { store, dismiss } = run('scope');
    dismiss();
    expect(store).toEqual({ twitch_scope_reconnect_dismissed: '1' });
  });

  it('keeps a dismissed notice hidden on load', () => {
    expect(run('scope', { twitch_scope_reconnect_dismissed: '1' }).modal.style.display).toBe('none');
    expect(run('token', { twitch_reconnect_dismissed: '1' }).modal.style.display).toBe('none');
  });

  it('keeps the modal showing, and Dismiss still hides it, when sessionStorage throws', () => {
    const { modal, dismiss } = run('scope', {}, true);
    expect(modal.style.display).toBe('');
    dismiss();
    expect(modal.style.display).toBe('none');
  });

  it('does not let dismissing the missing-scope notice hide the token notice, or the reverse', () => {
    expect(run('token', { twitch_scope_reconnect_dismissed: '1' }).modal.style.display).toBe('');
    expect(run('scope', { twitch_reconnect_dismissed: '1' }).modal.style.display).toBe('');
  });
});
