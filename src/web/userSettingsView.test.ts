import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/userSettings.ejs');

const USER = { discordId: '1', discordName: 'Streamer', discordAvatar: null, accessLevel: 3, isOwner: false, currentGuildId: '900000000000000001', guilds: [] };

/**
 * Renders the user settings view with fixture data.
 * @param locals - Locals that override the defaults.
 * @returns The rendered HTML.
 */
function render(locals: Record<string, unknown> = {}): Promise<string> {
  return ejs.renderFile(viewPath, {
    user: USER,
    dbUser: { twitch_name: 'streamer', is_twitch_bot_enabled: true },
    streamer: { twitch_name: 'streamer', config: {} },
    isConnected: true,
    needsReconnect: false,
    missingScopes: [],
    passkeys: [],
    csrfToken: 'tok',
    error: undefined,
    success: undefined,
    successExpectedAccount: undefined,
    getFriendlyError: (code: string) => code,
    ...locals,
  });
}

describe('user settings view: reconnect banners', () => {
  it('shows no reconnect banner when neither flag is set', async () => {
    const html = await render();
    expect(html).not.toContain('missing required permissions');
    expect(html).not.toContain("doesn't have permission for");
  });

  it('shows the missing-scope banner, naming what is affected and linking to reconnect, when a required scope is missing', async () => {
    const html = await render({ missingScopes: ['the !clip command', 'follow alerts'] });
    expect(html).toContain("doesn't have permission for: the !clip command, follow alerts");
    expect(html).toContain('/user/settings/twitch-connect');
    expect(html).not.toContain('missing required permissions');
  });

  it('shows only the token banner when both flags are set', async () => {
    const html = await render({ needsReconnect: true, missingScopes: ['the !clip command'] });
    expect(html).toContain('missing required permissions');
    expect(html).not.toContain("doesn't have permission for");
  });
});

describe('user settings view: current server name', () => {
  const guilds = [{ guildId: '900000000000000001', name: 'A Very Long Server Name That The Nav Would Truncate With An Ellipsis' }];

  it('shows the current server name in full next to the Discord name', async () => {
    const html = await render({ user: { ...USER, guilds } });
    expect(html).toContain('<strong>A Very Long Server Name That The Nav Would Truncate With An Ellipsis</strong>');
  });

  it('escapes quotes and angle brackets in the server name', async () => {
    const name = 'Bad "<b>Name</b>"';
    const html = await render({ user: { ...USER, guilds: [{ guildId: USER.currentGuildId, name }] } });
    expect(html).toContain('Bad &#34;&lt;b&gt;Name&lt;/b&gt;&#34;');
    expect(html).not.toContain('<b>Name</b>');
  });

  it('shows no server when the user has no current server or no guild list', async () => {
    expect(await render({ user: { ...USER, guilds, currentGuildId: null } })).not.toContain('profile-server');
    expect(await render()).not.toContain('profile-server');
  });
});
