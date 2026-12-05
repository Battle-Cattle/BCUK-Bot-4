import { describe, expect, it } from 'vitest';
import { decodeCharacterReferences, srcsetUrls, startTags } from './htmlTags';

describe('startTags', () => {
  it('reads double-, single- and un-quoted attributes, with names lower-cased', () => {
    const [tag] = startTags('<SCRIPT SRC="/a.js" data-x=\'1\' defer id=main></script>');
    expect(tag?.name).toBe('script');
    expect([...(tag?.attrs ?? [])]).toEqual([['src', '/a.js'], ['data-x', '1'], ['defer', ''], ['id', 'main']]);
  });

  it('never reads attribute-like text inside another attribute value', () => {
    const [tag] = startTags(`<script data-note="src='/unused.js'" src="/actual.js"></script>`);
    expect(tag?.attrs.get('src')).toBe('/actual.js');
    expect(tag?.attrs.get('data-note')).toBe("src='/unused.js'");
  });

  it('lets a quoted value contain >, and keeps the first of a repeated attribute', () => {
    const [tag, next] = startTags('<img alt="a > b" src="/one.png" src="/two.png"><img src="/three.png">');
    expect(tag?.attrs.get('src')).toBe('/one.png');
    expect(next?.attrs.get('src')).toBe('/three.png');
  });

  it('does not match data-src as src, and handles self-closing tags', () => {
    const [tag] = startTags('<img data-src="/lazy.png" src="/real.png" />');
    expect(tag?.attrs.get('src')).toBe('/real.png');
    expect(tag?.attrs.get('data-src')).toBe('/lazy.png');
  });

  it('skips comments, end tags, doctypes and the bodies of script and style', () => {
    const html = '<!doctype html><!-- <img src="/c.png"> --><style>a::before{content:"<img src=/s.png>"}</style><script>const t = "<img src=/j.png>";</script></body><img src="/real.png">';
    expect(startTags(html).map((t) => `${t.name}:${t.attrs.get('src') ?? ''}`)).toEqual(['style:', 'script:', 'img:/real.png']);
  });

  it('decodes character references in values', () => {
    expect(startTags('<a href="/x?a=1&amp;b=2&#38;c=3&#x26;d=4&amp;amp;">')[0]?.attrs.get('href')).toBe('/x?a=1&b=2&c=3&d=4&amp;');
  });

  it('stops cleanly on an unterminated tag or comment', () => {
    expect(startTags('<img src="/a.png"')).toHaveLength(1);
    expect(startTags('<!-- never closed <img src="/a.png">')).toEqual([]);
  });
});

describe('decodeCharacterReferences', () => {
  it('leaves an out-of-range numeric reference as written', () => {
    expect(decodeCharacterReferences('&#0;&#1114112;')).toBe('&#0;&#1114112;');
  });
});

describe('srcsetUrls', () => {
  it('takes the URL of each candidate, with or without descriptors', () => {
    expect(srcsetUrls('/a.png 1x, /b.png 2x,/c.png 480w , /d.png')).toEqual(['/a.png', '/b.png', '/c.png', '/d.png']);
  });

  it('keeps a comma that is part of a URL, and ends a candidate at trailing commas', () => {
    expect(srcsetUrls('/a,b.png 1x, /c.png')).toEqual(['/a,b.png', '/c.png']);
    expect(srcsetUrls('/a.png, /b.png 2x')).toEqual(['/a.png', '/b.png']);
    expect(srcsetUrls('/a.png,/b.png')).toEqual(['/a.png,/b.png']);
    expect(srcsetUrls('')).toEqual([]);
  });
});
