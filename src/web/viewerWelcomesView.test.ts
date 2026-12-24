import { describe, expect, it } from 'vitest';
import ejs from 'ejs';
import path from 'path';

const VIEW_PATH = path.join(__dirname, '../../views/viewerWelcomes.ejs');

const WELCOME = {
  twitchUserId: '555', twitchLogin: 'viewer', displayName: 'Viewer', message: 'hello <b>all</b>', updatedBy: 'viewer',
  updatedAt: new Date('2026-12-01T18:30:00Z'),
};

/** Renders the Welcome Messages page for a streamer, with `page` overriding any local. */
function renderPage(page: Record<string, unknown> = {}) {
  return ejs.renderFile(VIEW_PATH, {
    user: { discordId: '1', discordName: 'Streamer', accessLevel: 0, isOwner: false, currentGuildId: null, guilds: [] },
    csrfToken: 'tok',
    streamer: { id: 7, twitch_name: 'streamer' },
    welcomes: [WELCOME],
    error: null,
    success: null,
    ...page,
  });
}

describe('viewerWelcomes view', () => {
  it('lists each message, escaped, with forms to edit and remove it', async () => {
    const html = await renderPage();
    for (const action of ['/welcome-messages/555', '/welcome-messages/555/delete']) {
      const form = new RegExp(`<form[^>]*action="${action}"[\\s\\S]*?</form>`).exec(html)?.[0] ?? '';
      expect(form, action).toContain('name="_csrf" value="tok"');
      expect(form, action).toContain('name="shown" value="hello &lt;b&gt;all&lt;/b&gt;"');
    }
    expect(html).toContain('value="hello &lt;b&gt;all&lt;/b&gt;"');
    expect(html).toContain('Last changed 2026-12-01 18:30 UTC by the viewer');
  });

  it('says when the streamer changed a message', async () => {
    await expect(renderPage({ welcomes: [{ ...WELCOME, updatedBy: 'streamer' }] })).resolves.toContain('UTC by you');
  });

  it('says so while nobody has set a message', async () => {
    await expect(renderPage({ welcomes: [] })).resolves.toContain('No viewer has set a welcome message yet.');
  });

  it('shows only the not-a-streamer card to anyone else', async () => {
    const html = await renderPage({ streamer: null, welcomes: [], error: 'not_a_streamer' });
    expect(html).toContain('not configured as a monitored streamer');
    expect(html).not.toContain('No viewer has set');
  });

  it.each([
    [{ error: 'welcome_invalid' }, 'isn’t allowed'],
    [{ error: 'welcome_not_found' }, 'has changed or been removed'],
    [{ success: 'welcome_removed' }, 'Welcome message removed.'],
  ])('shows the result %j', async (result, text) => {
    await expect(renderPage(result)).resolves.toContain(text);
  });
});
