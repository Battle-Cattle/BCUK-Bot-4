import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const publicDir = path.join(__dirname, '../../public');
const read = (name: string): string => fs.readFileSync(path.join(publicDir, name), 'utf8');

type PageShow = (event: { persisted: boolean }) => void;

/** Runs utils.js and then `pageScript` in a stub browser context; returns the stub window and its pageshow listeners. */
function runPage(pageScript: string, pathname: string) {
  const listeners: PageShow[] = [];
  const replace = vi.fn();
  const window = {
    location: { pathname, origin: 'https://bot.example.com', replace },
    addEventListener: (type: string, listener: PageShow) => { if (type === 'pageshow') listeners.push(listener); },
  };
  const context = {
    window,
    document: { getElementById: () => null, addEventListener: vi.fn() },
  };
  vm.runInNewContext(`${read('utils.js')}\n${pageScript}`, context);
  return { listeners, replace };
}

describe('registerBfcacheRefresh (public/utils.js)', () => {
  it('navigates to the page path with a replace when the page is restored from the bfcache', () => {
    const { listeners, replace } = runPage('registerBfcacheRefresh();', '/companion-key');
    expect(listeners).toHaveLength(1);
    listeners[0]!({ persisted: true });
    expect(replace).toHaveBeenCalledExactlyOnceWith('/companion-key');
  });

  it('does nothing on an ordinary page load', () => {
    const { listeners, replace } = runPage('registerBfcacheRefresh();', '/companion-key');
    listeners[0]!({ persisted: false });
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('the key pages refresh themselves after a bfcache restore', () => {
  it.each([
    ['companion-keys.js', '/companion-key'],
    ['streamdeck-keys.js', '/streamdeck-key'],
  ])('%s registers the pageshow refresh', (script, pathname) => {
    const { listeners, replace } = runPage(read(script), pathname);
    expect(listeners).toHaveLength(1);
    listeners[0]!({ persisted: true });
    expect(replace).toHaveBeenCalledWith(pathname);
  });
});
