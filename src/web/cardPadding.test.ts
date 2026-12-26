import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const VIEWS = path.join(__dirname, '../../views');

/** Children of a `.card` that bring their own padding, or are meant to run edge to edge. */
const PADDED = new Set([
  'card-header', 'card-body', 'table-scroll', 'inline-form', 'hint', 'service', 'stream-own', 'empty-msg-padded',
]);
const VOID_TAGS = new Set(['area', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'wbr']);

/**
 * Finds content put straight inside a `.card`, which has no padding of its own, so it touches the
 * border (#1583). The `card-alert-*` cards are padded and are skipped.
 */
function unpaddedContent(source: string): string[] {
  // EJS tags become the same number of newlines, so reported line numbers stay right.
  const html = source.replace(/<%[\s\S]*?%>/g, (tag) => tag.replace(/[^\n]/g, ''));
  const stack: { tag: string; bare: boolean }[] = [];
  const found: string[] = [];
  let line = 1;
  for (const [token] of html.matchAll(/<\/?[a-zA-Z][^>]*>|<|[^<]+/g)) {
    const tag = /^<(\/?)([a-zA-Z][\w-]*)/.exec(token);
    const inBareCard = stack.at(-1)?.bare === true;
    if (!tag) {
      if (inBareCard && token.trim()) found.push(`line ${line}: text "${token.trim()}"`);
    } else if (tag[1]) {
      while (stack.length && stack.pop()?.tag !== tag[2]);
    } else {
      const classes = /\sclass="([^"]*)"/.exec(token)?.[1]?.split(/\s+/) ?? [];
      if (inBareCard && !classes.some((c) => PADDED.has(c))) found.push(`line ${line}: <${tag[2]} class="${classes.join(' ')}">`);
      const bare = classes.includes('card') && !classes.some((c) => c.startsWith('card-alert-'));
      if (!VOID_TAGS.has(tag[2]!)) stack.push({ tag: tag[2]!, bare });
    }
    line += token.split('\n').length - 1;
  }
  return found;
}

describe('card content has padding', () => {
  const views = (readdirSync(VIEWS, { recursive: true }) as string[]).filter((f) => f.endsWith('.ejs'));

  it.each(views)('views/%s puts no content straight inside a .card', (view) => {
    expect(unpaddedContent(readFileSync(path.join(VIEWS, view), 'utf8'))).toEqual([]);
  });

  it('gives lists, paragraphs and code blocks in a card body their spacing, and wraps long samples', () => {
    const css = readFileSync(path.join(__dirname, '../../public/style.css'), 'utf8');
    expect(css).toMatch(/^:where\(\.card-body ul, \.card-body ol\) \{ padding-left: [^}]+\}/m);
    expect(css).toMatch(/^:where\(\.card-body ul, [^)]*\.card-body p, \.card-body pre\):not\(:last-child\) \{ margin-bottom: [^}]+\}/m);
    expect(css).toMatch(/^\.event-feed-sample \{[^}]*overflow-wrap: anywhere;/m);
  });

  it('keeps page-level and upload-note hints in line, and spaces the Health page', () => {
    const css = readFileSync(path.join(__dirname, '../../public/style.css'), 'utf8');
    expect(css).toMatch(/^\.section > \.hint \{ padding-inline: 0; \}/m);
    const health = readFileSync(path.join(VIEWS, 'health.ejs'), 'utf8');
    expect(health).toContain('<div class="table-scroll card-spaced">');
    expect(health).toContain('class="inline-form-sm flex-wrap"');
    expect(readFileSync(path.join(VIEWS, 'sharedOverlayAdmin.ejs'), 'utf8')).toContain('<p class="hint p-0 mt-04">Every upload');
  });

  it('catches bare text and unpadded elements', () => {
    expect(unpaddedContent('<div class="card">\n<p class="muted">x</p>\n</div>')).toEqual(['line 2: <p class="muted">']);
    expect(unpaddedContent('<div class="card card-spaced">loose</div>')).toEqual(['line 1: text "loose"']);
    expect(unpaddedContent('<div class="card"><div class="card-body"><p>x</p></div></div>')).toEqual([]);
    expect(unpaddedContent('<div class="card card-alert-danger">x</div>')).toEqual([]);
  });
});
