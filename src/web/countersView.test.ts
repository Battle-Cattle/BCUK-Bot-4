import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/counters.ejs');

const counter = {
  id: 7, trigger_command: '!deaths', check_command: '!deathscheck', message: 'm', increment_message: 'i',
  reset_yearly: false, current_value: 4, is_public: false,
};

/** Renders the admin counters page and collapses whitespace, so assertions can span lines. */
async function render(locals: Record<string, unknown>): Promise<string> {
  const html = await ejs.renderFile(viewPath, {
    user: { discordId: '1', discordName: 'Mod', accessLevel: 1, isOwner: false, currentGuildId: '900000000000000001', guilds: [] },
    counters: [counter],
    publicPagePath: null,
    csrfToken: 'tok',
    error: null,
    reset: false,
    ...locals,
  });
  return html.replace(/\s+/g, ' ');
}

describe('views/counters.ejs public settings', () => {
  it('offers an unticked public box on both forms, and says what it publishes', async () => {
    const html = await render({});

    expect(html.match(/name="is_public"/g)).toHaveLength(2);
    expect(html).toContain('name="guild_id" value="900000000000000001"');
    expect(html).toContain('name="was_public" value=""');
    expect(html).not.toMatch(/name="is_public"[^>]*checked/);
    expect(html).toContain('current value and past years to anyone, without logging in');
    expect(html).not.toContain('/counters-list/');
  });

  it.each([
    [true, 'Yes'],
    [false, 'No'],
  ])('shows a Public column reading %s as %s', async (isPublic, label) => {
    const html = await render({ counters: [{ ...counter, reset_yearly: !isPublic, is_public: isPublic }] });

    expect(html).toContain('<th scope="col">Public</th>');
    const badges = [...html.matchAll(/<span class="badge [a-z-]+">(Yes|No)<\/span>/g)].map((match) => match[1]);
    expect(badges).toEqual([label === 'Yes' ? 'No' : 'Yes', label]); // Reset Yearly, then Public
  });

  it('ticks the edit box of a public counter and links to the page', async () => {
    const html = await render({
      counters: [{ ...counter, is_public: true }],
      publicPagePath: '/counters-list/900000000000000001',
    });

    expect(html).toMatch(/name="is_public" aria-describedby="is_public_hint_7" checked/);
    expect(html).toContain('<a href="/counters-list/900000000000000001">');
    expect(html).toContain('name="was_public" value="on"');
  });
});
