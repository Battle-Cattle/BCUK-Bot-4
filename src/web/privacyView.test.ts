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
