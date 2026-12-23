import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/privacy.ejs');

describe('privacy view — !clip posts (#1277)', () => {
  it('tells visitors a clip post to Discord carries the viewer\'s Twitch name, and that it is off by default', async () => {
    const html = await ejs.renderFile(viewPath, { user: null, csrfToken: '' });
    expect(html).toContain('<code>!clip</code>');
    expect(html).toContain('the viewer\'s Twitch display name to that Discord channel');
    expect(html).toContain('Off by default');
  });
});

describe('privacy view — sessions and push (#1550)', () => {
  it('states the rolling 24 hour and 7 day session limits and the stored push subscription', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('Your login session ends 24 hours after it was last renewed, and at most 7 days after you sign in.');
    expect(html).toContain('The cookie expires 24 hours after the site last sent it');
    expect(html).toContain('at most once every 5 minutes');
    expect(html).toContain('Login sessions expire 24 hours after they were last renewed (by opening a page or doing something on the site), and at most 7 days after you sign in.');
    expect(html).toContain('it can stay in your browser for up to 24 hours after your session has ended');
    expect(html).toContain('your browser\'s push subscription (the address the push service gave it and its encryption keys), a label naming the browser, and when a push service last accepted a notification for it.');
    expect(html).toContain('turn browser push notifications off with the Turn off button on the Health page');
    expect(html).toContain('The button isn\'t always there, for example when that browser has lost its subscription or the page can\'t check it.');
    expect(html).toContain('after the push service reports it gone, trying again after a later send if that fails');
    expect(html).toContain('passkeys, push subscriptions, and your companion app token');
  });
});
