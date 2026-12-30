import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import ejs from 'ejs';
import { API_PERMISSIONS, API_PERMISSION_LABELS } from '../shared/apiPermissions';

const viewPath = path.join(__dirname, '../../views/api-keys.ejs');
const scriptPath = path.join(__dirname, '../../public/api-keys.js');

/** Renders the page, by default for a user with no keys and no server access. */
function render(locals: Record<string, unknown> = {}): Promise<string> {
  return ejs.renderFile(viewPath, {
    user: { discordId: '1', discordName: 'Streamer', accessLevel: 0, isOwner: false, currentGuildId: '900', guilds: [] },
    csrfToken: 'tok',
    keys: [],
    createMarker: 0,
    access: null,
    permissions: API_PERMISSIONS, permissionLabels: API_PERMISSION_LABELS,
    inactivityOptions: [30, 90, 180],
    keyLimit: 25,
    newSecret: null,
    error: null,
    ...locals,
  });
}

/** A key as the route lists it. */
function key(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 9, name: 'Deck', hint: 'ab12', origin: 'manual', permissions: ['sfx.play'], inactivityDays: 30,
    createdAt: new Date(), lastUsedAt: new Date(), expiresAt: new Date(), expired: false, expiresSoon: false,
    version: 'v1', regenerateRequired: false, ...over,
  };
}

/** The `value` of every ticked permission box in the first form that posts to `action`. */
function ticked(html: string, action: string): string[] {
  const form = html.slice(html.indexOf(`action="${action}"`));
  return [...form.slice(0, form.indexOf('</form>')).matchAll(/name="permissions" value="([^"]+)" checked/g)].map((m) => m[1]!);
}

describe('views/api-keys.ejs', () => {
  it('offers a request and a create form to a user with nothing', async () => {
    const html = await render();

    expect(html).toContain('You have not asked to use keys');
    expect(html).toContain('action="/api-keys/access/request"');
    expect(html).toContain('You have no keys yet.');
    expect(html).toContain('name="create_marker" value="0"');
    expect(ticked(html, '/api-keys/create')).toEqual(API_PERMISSIONS.filter((p) => p !== 'companion.events'));
  });

  it('says a key won\'t need making by hand once apps log in through the browser', async () => {
    const html = await render();

    expect(html).toContain('logging in through your browser, you won\'t need to create a key by hand');
  });

  it.each([
    ['approved', 'action="/api-keys/access/revoke"', 'action="/api-keys/access/request"'],
    ['pending', 'Waiting for an Admin', 'action="/api-keys/access/'],
    ['denied', 'Your request was denied', 'action="/api-keys/access/'],
    ['revoked', 'action="/api-keys/access/request"', 'action="/api-keys/access/revoke"'],
  ])('shows the %s state', async (status, present, absent) => {
    const html = await render({ access: { status } });

    expect(html).toContain(present);
    expect(html).not.toContain(absent);
  });

  it('lists a key with its own forms, and escapes its name', async () => {
    const html = await render({ keys: [key({ name: '<b>x' })], createMarker: 9 });

    expect(html).toContain('&lt;b&gt;x');
    expect(html).toContain('Ends in ab12');
    expect(html).toContain('action="/api-keys/9/regenerate"');
    expect(html).toContain('name="key_version" value="v1"');
    expect(html).toContain('action="/api-keys/9/revoke"');
    expect(ticked(html, '/api-keys/9/edit')).toEqual(['sfx.play']);
    expect(html).not.toContain('action="/api-keys/revoke-all"');
  });

  it('shows when a key was made, its last activity and its limit', async () => {
    const html = await render({ keys: [key({ createdAt: new Date(2026, 2, 4), lastUsedAt: new Date(2026, 4, 6) })] });

    expect(html).toContain('Created 04/03/2026');
    expect(html).toContain('Last activity 06/05/2026');
    expect(html).toContain('Expires after 30 days without use');
    expect(html).not.toContain('Expiring soon');
    expect(html).not.toContain('action="/api-keys/9/reactivate"');
  });

  it('warns about a key that expires soon', async () => {
    const html = await render({ keys: [key({ expiresSoon: true, expiresAt: new Date(2026, 6, 8) })] });

    expect(html).toContain('It expires on 08/07/2026 unless something uses it first.');
    expect(html).toContain('action="/api-keys/9/edit"');
  });

  it('offers to turn an expired key back on, and not to edit it', async () => {
    const html = await render({ keys: [key({ expired: true, expiresSoon: true, lastUsedAt: new Date(2026, 0, 2) })] });

    expect(html).toContain('Unused since 02/01/2026');
    expect(html).toContain('action="/api-keys/9/reactivate"');
    expect(html).toContain('action="/api-keys/9/regenerate"');
    expect(html).toContain('action="/api-keys/9/revoke"');
    expect(html).not.toContain('action="/api-keys/9/edit"');
    expect(html).not.toContain('Expiring soon');
  });

  it('gives the plugin\'s release notes, install and key-pasting steps', async () => {
    const html = await render();

    expect(html).toContain('href="https://github.com/Battle-Cattle/BCUK-StreamDeck-Plugin/releases"');
    expect(html).toContain('To update, download and install it again');
    expect(html).toContain('paste a key made above');
  });

  it('says when a key has no recorded ending or needs regenerating, and offers to revoke all', async () => {
    const html = await render({ keys: [key({ hint: null }), key({ id: 8, regenerateRequired: true, origin: 'app_login' })] });

    expect(html).toContain('Ending not recorded');
    expect(html).toContain('Regenerate it to use it here again');
    expect(html).toContain('Made by an app login');
    expect(html).toContain('action="/api-keys/revoke-all"');
  });

  it('replaces the create form at the limit', async () => {
    const html = await render({ keys: Array.from({ length: 25 }, (_, i) => key({ id: i + 1 })) });

    expect(html).toContain('25 of 25');
    expect(html).not.toContain('action="/api-keys/create"');
  });

  it('shows a new secret even when the list could not be read', async () => {
    const html = await render({ newSecret: 'bcuk_abc', keys: null, createMarker: null });

    expect(html).toContain('bcuk_abc');
    expect(html).toContain('could not be loaded');
    expect(html).toContain('Server access could not be loaded.');
    expect(html).not.toContain('You have not asked');
    expect(html).not.toContain('action="/api-keys/create"');
    expect(html).not.toContain('action="/api-keys/access/request"');
  });

  it.each(['already_created', 'already_regenerated', 'key_limit', 'request_denied', 'outcome_unknown'])(
    'has its own words for %s', async (error) => {
      expect(await render({ error })).not.toContain('Operation failed');
    },
  );

  it('links the plugin download, and no longer links the old pages', async () => {
    const html = await render();

    expect(html).toContain('href="/downloads/com.expiredminotaur.bcuk.streamDeckPlugin"');
    expect(html).not.toMatch(/href="\/(streamdeck|companion)-key"/);
  });
});

describe('public/api-keys.js', () => {
  it('fills in the server address and confirms each destructive form', () => {
    const address = { textContent: '' };
    const addEventListener = vi.fn();
    const confirmSubmit = vi.fn().mockReturnValue(false);
    vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), {
      window: { location: { origin: 'https://bot.example.com' } },
      document: { getElementById: () => address, addEventListener },
      confirmSubmit,
      registerCopyToClipboardHandler: vi.fn(),
      registerBfcacheRefresh: vi.fn(),
    });

    expect(address.textContent).toBe('https://bot.example.com');
    expect(addEventListener).toHaveBeenCalledOnce();
    addEventListener.mock.calls[0]![1]({});
    const confirmed = confirmSubmit.mock.calls.map((call) => [call[1], (call[2] as () => string)()]);
    expect(confirmed.map(([name]) => name)).toEqual([
      'js-confirm-revoke-key', 'js-confirm-revoke-all', 'js-confirm-regenerate-key', 'js-confirm-give-up-access',
    ]);
    expect(confirmed.every(([, message]) => message!.endsWith('.') && message!.length > 20)).toBe(true);
  });
});
