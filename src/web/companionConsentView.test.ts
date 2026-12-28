import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';
import { API_PERMISSION_LABELS } from '../shared/apiPermissions';

const VIEW = path.join(__dirname, '../../views/companionConsent.ejs');

const render = (extra: Record<string, unknown> = {}): Promise<string> => ejs.renderFile(VIEW, {
  csrfToken: 'tok',
  consent: { displayName: 'Alice', appName: '<b>Deck</b>', deviceName: 'Desk', requestId: 'req1', permissions: ['sfx.play', 'companion.events'] },
  labels: API_PERMISSION_LABELS,
  guilds: [],
  atKeyLimit: false,
  keyLimit: 25,
  signedInHere: false,
  error: null,
  ...extra,
});

describe('companionConsent view', () => {
  it('shows who is signed in, the app name as its own claim, and each permission ticked', async () => {
    const html = await render();

    expect(html).toContain('Signed in as <strong>Alice</strong>');
    expect(html).toContain('An app calling itself');
    expect(html).toContain('>Desk</strong>');
    expect(html).toContain('&lt;b&gt;Deck&lt;/b&gt;');
    expect(html).toContain('value="sfx.play" checked');
    expect(html).toContain('List and play sound effects');
    expect(html).toContain('name="request_id" value="req1"');
    expect(html).toContain('value="allow"');
    expect(html).toContain('value="cancel"');
    expect(html).not.toContain('Server access');
  });

  it('offers a request only for a server with none, and states the others', async () => {
    const html = await render({
      guilds: [
        { guildId: '1', name: 'One', status: 'none' }, { guildId: '2', name: 'Two', status: 'pending' },
        { guildId: '3', name: 'Three', status: 'approved' }, { guildId: '4', name: 'Four', status: 'denied' },
      ],
    });

    expect(html).toContain('name="guild_ids" value="1">');
    expect(html.match(/name="guild_ids"/g)).toHaveLength(1);
    expect(html).toContain('Two: waiting for an Admin to approve you');
    expect(html).toContain('Three: approved');
    expect(html).toContain('Four: your request was denied');
  });

  it.each([
    [true, 'href="/api-keys"'],
    [false, 'href="/auth/discord?return=api-keys"'],
  ])('at the key limit has no Allow, and links to the keys (signed in here: %s)', async (signedInHere, href) => {
    const html = await render({ atKeyLimit: true, signedInHere });

    expect(html).not.toContain('value="allow"');
    expect(html).toContain('value="cancel"');
    expect(html).toContain(href);
  });

  it.each(['no_permissions', 'key_limit', 'stale', 'failed'])('explains %s', async (error) => {
    expect(await render({ error })).toContain('role="alert"');
  });
});
