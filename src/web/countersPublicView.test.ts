import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/counters-public.ejs');

/** Renders the page and collapses whitespace, so assertions can span lines. */
async function render(counters: unknown[], years: number[], guildName = 'Herd'): Promise<string> {
  const html = await ejs.renderFile(viewPath, { guildName, counters, years });
  return html.replace(/\s+/g, ' ');
}

const yearly = { name: '!deaths', currentValue: 5821, resetYearly: true, history: [{ year: 2026, value: 0 }] };
const allTime = { name: '!hugs', currentValue: 3, resetYearly: false, history: [{ year: 2025, value: 1204 }] };

describe('public counters view', () => {
  it('shows a column per year, a 0 as 0 and a missing year as a dash', async () => {
    const html = await render([yearly, allTime], [2026, 2025]);

    expect(html).toMatch(/>2026<\/th>.*>2025<\/th>/);
    expect(html).toMatch(/!deaths<\/span>.*Resets yearly.*>5,821<\/span><\/td> <td class="counter-value-cell">0<\/td> <td class="counter-value-cell"><span class="muted">—/);
    expect(html).toMatch(/!hugs<\/span>.*All time.*—<\/span><\/td> <td class="counter-value-cell">1,204<\/td>/);
  });

  it('names each row with a row header and has no sign-in or panel navigation', async () => {
    const html = await render([yearly], []);

    expect(html).toContain('<th scope="row">');
    expect(html).not.toContain('/auth/');
    expect(html).not.toContain('navbar-menu');
  });

  it('escapes the server and counter names', async () => {
    const html = await render([{ ...yearly, name: '!<i>' }], [], '<script>x</script>');

    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('!<i>');
  });
});
