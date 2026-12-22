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
    expect(html).toContain('Expires automatically 24 hours after it was last renewed.');
    expect(html).toContain('at most once every 5 minutes');
    expect(html).toContain('Login sessions expire 24 hours after they were last renewed (by opening a page or doing something on the site), and at most 7 days after you sign in.');
    expect(html).toContain('login session ends at most 7 days after you sign in');
    expect(html).toContain('the cookie can stay in your browser for up to 24 hours after that');
    expect(html).toContain('your browser\'s push subscription (the address the push service gave it and its encryption keys) and a label naming the browser');
    expect(html).toContain('turn browser push notifications off on the Health page');
    expect(html).toContain('The button is there only while push is set up on the server');
    expect(html).toContain('passkeys, push subscriptions, and your companion app token');
  });
});
