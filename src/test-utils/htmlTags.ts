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
 * Finds where to resume after a `<script>` or `<style>` start tag, past its raw-text body.
 * @param html - The whole document
 * @param pos - Index just after the start tag
 * @param name - The element name, `script` or `style`
 * @returns The index just after the matching end tag, or the end of the document
 */
function skipRawText(html: string, pos: number, name: string): number {
  const closing = new RegExp(`</${name}\\s*>`, 'i').exec(html.slice(pos));
  return closing ? pos + closing.index + closing[0].length : html.length;
}

/**
 * Reads the start tag at a `<`, if one begins there.
 * @param html - The whole document
 * @param open - Index of the `<`
 * @returns The tag and the index to resume from, or null when the `<` does not open a start tag
 */
function readStartTag(html: string, open: number): { tag: StartTag; next: number } | null {
  const name = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(open, open + 64))?.[1]?.toLowerCase();
  if (!name) return null;
  const { attrs, end } = readAttributes(html, open + 1 + name.length);
  const rawText = name === 'script' || name === 'style';
  return { tag: { name, attrs }, next: rawText ? skipRawText(html, end, name) : end };
}

/**
 * Lists every start tag in an HTML document, in order, skipping comments, end tags, doctypes and
 * the text inside `<script>` and `<style>`.
 * @param html - The document text
 * @returns The start tags with their decoded attributes
 */
export function startTags(html: string): StartTag[] {
  const tags: StartTag[] = [];
  let pos = html.indexOf('<');
  while (pos !== -1 && pos < html.length) {
    const comment = html.startsWith('<!--', pos);
    const read = comment ? null : readStartTag(html, pos);
    if (read) tags.push(read.tag);
    const commentEnd = comment ? html.indexOf('-->', pos + 4) : -1;
    const next = comment ? (commentEnd === -1 ? html.length : commentEnd + 3) : (read?.next ?? pos + 1);
    pos = html.indexOf('<', next);
  }
  return tags;
}

/**
 * Reads the URLs of an `srcset` value as the HTML grammar does: a candidate's URL is a run of
 * non-whitespace characters (so a comma inside it is part of it), trailing commas end a candidate
 * with no descriptor, and any descriptor runs to the next comma.
 * @param srcset - The attribute value
 * @returns The candidate URLs
 */
export function srcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
  const candidate = /[\s,]*(\S+)([^,]*)/y;
  for (let m = candidate.exec(srcset); m; m = candidate.exec(srcset)) {
    const url = m[1]!.replace(/,+$/, '');
    if (url) urls.push(url);
    // A URL that ended in commas has no descriptor: the text after it is the next candidate.
    if (url !== m[1]) candidate.lastIndex = m.index + m[0].length - m[2]!.length;
  }
  return urls;
}
