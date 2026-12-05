/**
 * A small start-tag tokeniser for tests that read static HTML (the offline page, for one). It
 * follows the HTML rules that matter for finding attributes: quoted values may contain `>` and
 * text that looks like another attribute, comments and the bodies of `<script>`/`<style>` hold no
 * tags, the first of a repeated attribute wins, and character references in values are decoded.
 */

/** One start tag: its lower-case name and its attributes by lower-case name. */
export interface StartTag {
  name: string;
  attrs: Map<string, string>;
}

const NAMED_REFERENCES: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };

/**
 * Decodes the character references an attribute value can carry, in one pass, so `&amp;`, `&#38;`
 * and `&#x26;` all become `&` and `&amp;amp;` becomes `&amp;`, as a browser reads them.
 * @param value - The raw attribute value
 * @returns The value with the five named and all numeric references decoded
 */
export function decodeCharacterReferences(value: string): string {
  return value.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(quot|apos|lt|gt|amp));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED_REFERENCES[name]!;
    const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/**
 * Reads the attributes of a start tag whose name has been consumed.
 * @param html - The whole document
 * @param start - Index just after the tag name
 * @returns The attributes and the index just after the closing `>`
 */
function readAttributes(html: string, start: number): { attrs: Map<string, string>; end: number } {
  const attrs = new Map<string, string>();
  const re = /[\s/]*([^\s/>=][^\s/>=]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/y;
  let pos = start;
  for (;;) {
    re.lastIndex = pos;
    const m = re.exec(html);
    if (!m) break;
    const key = m[1]!.toLowerCase();
    if (!attrs.has(key)) attrs.set(key, decodeCharacterReferences(m[2] ?? m[3] ?? m[4] ?? ''));
    pos = re.lastIndex;
  }
  const close = html.indexOf('>', html.slice(pos).search(/[^\s/]|$/) + pos);
  return { attrs, end: close === -1 ? html.length : close + 1 };
}

/**
 * Lists every start tag in an HTML document, in order, skipping comments, end tags, doctypes and
 * the text inside `<script>` and `<style>`.
 * @param html - The document text
 * @returns The start tags with their decoded attributes
 */
export function startTags(html: string): StartTag[] {
  const tags: StartTag[] = [];
  let pos = 0;
  while (pos < html.length) {
    const open = html.indexOf('<', pos);
    if (open === -1) break;
    if (html.startsWith('<!--', open)) {
      const close = html.indexOf('-->', open + 4);
      pos = close === -1 ? html.length : close + 3;
      continue;
    }
    const name = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(open, open + 64))?.[1]?.toLowerCase();
    if (!name) {
      pos = open + 1;
      continue;
    }
    const { attrs, end } = readAttributes(html, open + 1 + name.length);
    tags.push({ name, attrs });
    pos = end;
    if (name === 'script' || name === 'style') {
      const closing = new RegExp(`</${name}\\s*>`, 'i').exec(html.slice(pos));
      pos = closing ? pos + closing.index + closing[0].length : html.length;
    }
  }
  return tags;
}

/**
 * Reads the URLs of an `srcset` value: each comma-separated candidate's first token.
 * @param srcset - The attribute value
 * @returns The candidate URLs
 */
export function srcsetUrls(srcset: string): string[] {
  return srcset.split(',').map((candidate) => candidate.trim().split(/\s+/)[0] ?? '').filter(Boolean);
}
