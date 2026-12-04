import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const viewsDir = path.join(__dirname, '../../views');
const read = (rel: string): string => fs.readFileSync(path.join(viewsDir, rel), 'utf8');

describe('session-renew.js on pages (#1249)', () => {
  it('is loaded by the shared pwa-register partial, once', () => {
    expect(read('partials/pwa-register.ejs')).toContain('<script src="/session-renew.js" defer></script>');
    expect(read('partials/page-end.ejs')).not.toContain('session-renew.js');
  });

  it('every view with a CSRF body attribute reaches that partial', () => {
    const views = fs.readdirSync(viewsDir).filter((f) => f.endsWith('.ejs'));
    const signedIn = views.filter((f) => read(f).includes('data-csrf-token'));
    expect(signedIn.length).toBeGreaterThan(5);
    for (const view of signedIn) {
      expect(read(view), view).toMatch(/pwa-register|page-end/);
    }
  });
});
