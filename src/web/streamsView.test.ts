import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/streams.ejs');

/** Renders the Streams page with two streamers in one group. */
function render(locals: Record<string, unknown> = {}): Promise<string> {
  return ejs.renderFile(viewPath, {
    user: { discordId: '1', discordName: 'A', accessLevel: 3, isOwner: false, currentGuildId: null, guilds: [] },
    csrfToken: 'tok',
    groups: [{ id: 1, name: 'G' }, { id: 2, name: 'Second' }],
    streamers: [
      { id: 42, discord_id: '10', twitch_name: 'connected_one', discord_name: null, group_id: 1, group_name: 'G' },
      { id: 43, discord_id: '11', twitch_name: 'not_connected', discord_name: null, group_id: 1, group_name: 'G' },
    ],
    isAdmin: true,
    eventSubConnectedById: { 42: true, 43: false },
    eligibleUsers: [],
    clipConfig: { enabled: true, min_role: 'everyone', discord_channel_id: null },
    clipRoles: ['everyone', 'subscriber', 'moderator'],
    successMessages: { clip_settings_saved: '!clip settings saved.' },
    error: null,
    success: null,
    getFriendlyError: (key: string) => key,
    ...locals,
  });
}

describe('streams view — EventSub badge', () => {
  it('shows the connected badge and Disconnect for a connected streamer, and the not-connected badge otherwise', async () => {
    const html = await render();
    expect(html.match(/title="EventSub connected"/g)).toHaveLength(1);
    expect(html.match(/title="EventSub not connected"/g)).toHaveLength(1);
    expect(html).toContain('/admin/streams/twitch-disconnect/42');
    expect(html).not.toContain('/admin/streams/twitch-disconnect/43');
  });

  it('shows no badge for a streamer without the Twitch bot enabled, or to a non-admin', async () => {
    const withoutRow = await render({ eventSubConnectedById: { 42: true } });
    expect(withoutRow.match(/title="EventSub/g)).toHaveLength(1);

    const asManager = await render({ isAdmin: false });
    expect(asManager).not.toContain('title="EventSub');
    expect(asManager).not.toContain('twitch-disconnect');
  });
});

describe('streams view — moving a streamer (#1008)', () => {
  it('offers the guild\'s other groups as Move targets, without the streamer\'s own group', async () => {
    const html = await render();
    expect(html).toContain('action="/admin/streams/streamers/move"');
    expect(html).toContain('<option value="2">Second</option>');
    expect(html).not.toMatch(/name="group_id"[^>]*>\s*<option value="1">/);
  });

  it('has no Move control when there is no other group to move to', async () => {
    const html = await render({ groups: [{ id: 1, name: 'G' }] });
    expect(html).not.toContain('/admin/streams/streamers/move');
  });
});


describe('streams view — !clip settings (#1277)', () => {
  it('posts the settings form to its route with the CSRF token and a role choice', async () => {
    const html = await render();
    expect(html).toContain('action="/admin/streams/clip-settings"');
    expect(html).toMatch(/action="\/admin\/streams\/clip-settings">\s*<input type="hidden" name="_csrf" value="tok">/);
    expect(html).toContain('<option value="everyone" selected>Everyone</option>');
    expect(html).toContain('<option value="subscriber">Subscribers and above</option>');
    expect(html).toContain('<option value="moderator">Moderators only</option>');
  });

  it('shows the defaults as on, open to everyone, with no channel', async () => {
    const html = await render();
    expect(html).toMatch(/name="enabled" checked>/);
    expect(html).toMatch(/name="discord_channel" value=""/);
  });

  it('shows the saved settings: off, moderators only, and the chosen channel', async () => {
    const html = await render({ clipConfig: { enabled: false, min_role: 'moderator', discord_channel_id: '800000000000000001' } });
    expect(html).not.toMatch(/name="enabled" checked>/);
    expect(html).toContain('<option value="moderator" selected>Moderators only</option>');
    expect(html).not.toContain('<option value="everyone" selected>');
    expect(html).toContain('value="800000000000000001"');
  });

  it('escapes the channel value', async () => {
    const html = await render({ clipConfig: { enabled: true, min_role: 'everyone', discord_channel_id: '"><script>x</script>' } });
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('value="&#34;&gt;&lt;script&gt;x&lt;/script&gt;"'); // the quote can't close the attribute
  });

  it('shows the saved message after a save, and none otherwise', async () => {
    expect(await render({ success: 'clip_settings_saved' })).toContain('!clip settings saved.');
    expect(await render()).not.toContain('card-alert-success');
  });
});
