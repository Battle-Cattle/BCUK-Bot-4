import { describe, expect, it } from 'vitest';
import ejs from 'ejs';
import path from 'path';

const VIEW_PATH = path.join(__dirname, '../../views/viewerWelcomes.ejs');

const WELCOME = {
  twitchUserId: '555', twitchLogin: 'viewer', displayName: 'Viewer', message: 'hello <b>all</b>', updatedBy: 'viewer',
  updatedAt: new Date('2026-12-01T18:30:00Z'),
};

const WELCOME_PANEL = { enabled: true, connected: true, rewardId: 'rwd1', ownsWelcomes: true, cost: 200, warning: null };

/** Renders the Welcome Messages page for a streamer, with `page` overriding any local. */
function renderPage(page: Record<string, unknown> = {}) {
  return ejs.renderFile(VIEW_PATH, {
    user: { discordId: '1', discordName: 'Streamer', accessLevel: 0, isOwner: false, currentGuildId: null, guilds: [] },
    csrfToken: 'tok',
    streamer: { id: 7, twitch_name: 'streamer' },
    welcomes: [WELCOME],
    welcome: WELCOME_PANEL,
    page: 1,
    hasNextPage: false,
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
    [{ success: 'welcome_on' }, 'Welcome messages are on.'],
    [{ success: 'welcome_off' }, 'Welcome messages are off.'],
    [{ error: 'welcome_invalid_cost' }, 'needs a cost of at least 1 point'],
    [{ error: 'welcome_reconnect' }, 'Reconnect Twitch to switch welcome messages on.'],
    [{ error: 'welcome_not_owner' }, 'Your Twitch account has changed'],
    [{ error: 'welcome_unsupported' }, 'Affiliates and Partners'],
    [{ error: 'welcome_create_refused' }, 'Twitch would not create the reward'],
    [{ error: 'welcome_reward_pending' }, 'could not be shown on Twitch yet'],
    [{ error: 'welcome_hide_failed' }, 'could not be disabled on Twitch'],
    [{ error: 'welcome_switch_failed' }, 'Failed to save the welcome message setting'],
  ])('shows the result %j', async (result, text) => {
    await expect(renderPage(result)).resolves.toContain(text);
  });

  it('shows the switch with its cost, even before anyone has set a message', async () => {
    const html = await renderPage({ welcomes: [] });
    const form = /<form[^>]*action="\/welcome-messages\/settings"[\s\S]*?<\/form>/.exec(html)?.[0] ?? '';
    expect(form).toContain('name="_csrf" value="tok"');
    expect(form).toMatch(/name="enabled" checked/);
    expect(form).toContain('value="200"');
  });

  it.each([
    [{ ownsWelcomes: false }, 'reconnect Twitch before switching welcomes on'],
    [{ connected: false }, 'href="/user/settings/twitch-connect"'],
    [{ warning: 'not_redeemable' }, 'save to repair it'],
    [{ warning: 'still_visible' }, 'Save to disable it'],
  ])('warns about %j', async (over, text) => {
    await expect(renderPage({ welcome: { ...WELCOME_PANEL, ...over } })).resolves.toContain(text);
  });

  it.each([
    [1, false, [], ['aria-label="Pages of welcome messages"']],
    [1, true, ['?page=2'], ['>Newer<']],
    [3, false, ['?page=2', 'Page 3'], ['>Older<']],
  ])('links the pages around page %i', async (page, hasNextPage, shown, hidden) => {
    const html = await renderPage({ page, hasNextPage });
    for (const text of shown) expect(html).toContain(text);
    for (const text of hidden) expect(html).not.toContain(text);
    expect(html).toContain(`name="page" value="${page}"`);
  });

  it('says the switch could not be loaded while still offering removal', async () => {
    const html = await renderPage({ welcome: null, welcomeFailed: true });
    expect(html).toContain('be loaded — reload the page');
    expect(html).toContain('action="/welcome-messages/555/delete"');
  });

  it('does not claim nobody has set a message on an empty later page', async () => {
    await expect(renderPage({ welcomes: [], page: 2 })).resolves.toContain('No messages on this page.');
  });
});
