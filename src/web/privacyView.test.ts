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
    const html = await ejs.renderFile(viewPath, { user: null, csrfToken: '' });
    expect(html).not.toContain('24 hours after being issued');
    expect(html.match(/7 days after you/g)).toHaveLength(2);
    expect(html).toContain('turn browser push notifications off on the Health page');
    expect(html).toContain('passkeys, push subscriptions, and your companion app token');
  });
});
