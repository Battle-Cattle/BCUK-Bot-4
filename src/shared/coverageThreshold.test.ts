import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const CONFIG = path.join(__dirname, '../../vitest.config.mts');

describe('coverage threshold (#1692)', () => {
  it('fails a coverage run on any source file under 80% lines, leaving test helpers out', async () => {
    // Loaded by URL: tsc can't import an .mts file from outside src/.
    const { default: config } = (await import(/* @vite-ignore */ pathToFileURL(CONFIG).href)) as {
      default: { test: { coverage: { thresholds: unknown; exclude: string[] } } };
    };
    expect(config.test.coverage.thresholds).toEqual({ perFile: true, lines: 80 });
    expect(config.test.coverage.exclude).toContain('src/test-utils/**');
  });

  it.each(['vitest.db.config.mts', 'vitest.scripts.config.mts'])('keeps test helpers out of the %s report too', async (file) => {
    const url = pathToFileURL(path.join(__dirname, '../..', file)).href;
    const { default: config } = (await import(/* @vite-ignore */ url)) as { default: { test: { coverage: { exclude: string[] } } } };
    expect(config.test.coverage.exclude).toContain('src/test-utils/**');
  });
});
