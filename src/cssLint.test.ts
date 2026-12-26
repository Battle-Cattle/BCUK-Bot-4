import path from 'node:path';
import stylelint from 'stylelint';
import { describe, expect, it } from 'vitest';

const configFile = path.join(__dirname, '../stylelint.config.mjs');

/** The rules `npm run lint:css` reports for a piece of CSS. */
async function rulesBroken(code: string): Promise<string[]> {
  const { results } = await stylelint.lint({ code, configFile });
  return results.flatMap((r) => r.warnings.map((w) => w.rule));
}

describe('CSS lint configuration', () => {
  it.each([
    ['an unknown property', 'a { colr: red; }', 'property-no-unknown'],
    ['a value the property does not take', 'a { color: 12px; }', 'declaration-property-value-no-unknown'],
    ['a declaration with no colon', 'a { color red }', 'CssSyntaxError'],
    ['a duplicate selector', 'a { color: red; } a { display: block; }', 'no-duplicate-selectors'],
  ])('reports %s', async (_name, code, rule) => {
    expect(await rulesBroken(code)).toContain(rule);
  });

  it('accepts custom properties, container queries and :has()', async () => {
    const code = ':root { --gap: 1rem; } .a { container-type: inline-size; } @container (max-width: 20rem) { .a:has(> .b) { gap: var(--gap); } }';
    expect(await rulesBroken(code)).toEqual([]);
  });
});
