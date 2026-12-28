// ui-check's own tests: fixture `extends`/`status` handling, the variant fixtures rendering their
// state, and the focus and contrast audits catching deliberately broken markup. Not part of
// `npm test` (Playwright isn't a project dependency); the precommit script runs them when this
// folder changes, or run them directly:
//
//   node --test .claude/skills/ui-check/selftest.mjs

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditContrast, auditFocus, contrastRatio, effectiveColours, hasFocusIndicator, requiredRatio } from './a11y.mjs';
import { deepMerge, loadFixture } from './fixture.mjs';
import { formatPages, pickViews, scriptsLoadedBy } from './pages.mjs';
import { findClippedContent } from './layout.mjs';
import { blockServiceWorker, renderPage, seedSessionStorage, settle, startServer } from './render.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const STATUS_API = '/api/status';
const STATUS_SSE = '/dashboard/status/events';

/**
 * Every status payload a loaded dashboard fixture serves: initial render, fetch stub and each stream event.
 * @param fixture - A loaded fixture.
 * @returns The payloads, in that order.
 */
function statusPayloads(fixture) {
  return [fixture.locals.status, fixture.api[STATUS_API], ...fixture.sse[STATUS_SSE].map((e) => e.data)];
}

describe('fixture loading', () => {
  it('deep-merges objects, replaces arrays and scalars, keeps null and removes "$remove" keys', () => {
    const merged = deepMerge(
      { a: { b: 1, c: 2 }, list: [1, 2], keep: 'x', gone: { deep: true } },
      { a: { c: 3 }, list: [9], keep: null, gone: '$remove', added: { d: 4 } },
    );
    assert.deepEqual(merged, { a: { b: 1, c: 3 }, list: [9], keep: null, added: { d: 4 } });
  });

  it('applies the base status to the initial render, the fetch stub and every stream event', async () => {
    const base = await loadFixture(path.join(FIXTURES, 'dashboard.json'));
    for (const payload of statusPayloads(base)) assert.equal(payload.discord.ready, true);
    assert.equal(base.locals.status.voice.currentFile, null, 'real nulls in the status survive');
    assert.ok(base.sse['/dashboard/events'], 'other streams are kept');
  });

  it('applies a variant\'s status on every update path and leaves the rest of the base alone', async () => {
    const base = await loadFixture(path.join(FIXTURES, 'dashboard.json'));
    const down = await loadFixture(path.join(FIXTURES, 'dashboard-discord-down.json'));
    for (const payload of statusPayloads(down)) {
      assert.equal(payload.discord.ready, false);
      assert.deepEqual(payload.voice, base.locals.status.voice);
    }
    const connected = await loadFixture(path.join(FIXTURES, 'dashboard-all-connected.json'));
    for (const payload of statusPayloads(connected)) {
      assert.ok(Object.values(payload.twitch).every((c) => c.connected));
      assert.equal(payload.twitch.streamer_one.isLive, true, 'unchanged channel fields are inherited');
    }
    assert.deepEqual(down.locals.usageStats, base.locals.usageStats);
  });

  it('drops the status stubs for the feed-unavailable variant but keeps the initial render', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-feed-unavailable.json'));
    assert.equal(fixture.api[STATUS_API], undefined);
    assert.equal(fixture.sse[STATUS_SSE], undefined);
    assert.equal(fixture.locals.status.discord.ready, true);
    assert.ok(fixture.clock.advanceMs > 180000);
  });

  it('refuses an extends cycle', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ui-check-'));
    try {
      await writeFile(path.join(dir, 'a.json'), JSON.stringify({ extends: 'b.json', view: 'dashboard' }));
      await writeFile(path.join(dir, 'b.json'), JSON.stringify({ extends: 'a.json' }));
      await assert.rejects(loadFixture(path.join(dir, 'a.json')), /extends cycle/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe('audit maths', () => {
  const black = { r: 0, g: 0, b: 0, a: 1 };
  const white = { r: 255, g: 255, b: 255, a: 1 };

  it('computes WCAG ratios and the large-text threshold', () => {
    assert.equal(contrastRatio(black, white), 21);
    assert.equal(contrastRatio(white, white), 1);
    assert.equal(requiredRatio(16, 400), 4.5);
    assert.equal(requiredRatio(24, 400), 3);
    assert.equal(requiredRatio(18.66, 700), 3);
    assert.equal(requiredRatio(18.66, 400), 4.5);
  });

  it('blends translucent layers down to the first opaque one and fades text by opacity', () => {
    const rgba = new Map([['fg', white], ['clear', { ...black, a: 0 }], ['half', { ...black, a: 0.5 }], ['black', black], ['white', white]]);
    const layers = [{ background: 'half', image: false, opacity: 0.5 }, { background: 'white', image: false, opacity: 1 }, { background: 'black', image: true, opacity: 1 }];
    const { fg, bg, image } = effectiveColours({ color: 'fg', layers }, rgba);
    assert.equal(Math.round(bg.r), 128, 'half black over white');
    assert.equal(Math.round(fg.r), 191, 'white text at 50% opacity over that');
    assert.equal(image, false, 'an image below the first opaque layer is hidden by it');
    assert.equal(effectiveColours({ color: 'fg', layers: [{ background: 'clear', image: false, opacity: 1 }] }, rgba).bg.r, 255, 'unpainted root is white');
  });

  it('accepts an outline or a box-shadow ring and rejects transparent or zero-width ones', () => {
    const none = { outlineStyle: 'none', outlineWidth: '0px', outlineColor: 'rgb(0, 0, 0)', boxShadow: 'none' };
    assert.equal(hasFocusIndicator(none), false);
    assert.equal(hasFocusIndicator({ ...none, outlineStyle: 'solid', outlineWidth: '2px' }), true);
    assert.equal(hasFocusIndicator({ ...none, outlineStyle: 'solid', outlineWidth: '2px', outlineColor: 'rgba(0, 0, 0, 0)' }), false);
    assert.equal(hasFocusIndicator({ ...none, boxShadow: 'rgb(153, 204, 255) 0px 0px 0px 3px' }), true);
    assert.equal(hasFocusIndicator({ ...none, boxShadow: 'rgba(0, 0, 0, 0) 0px 0px 0px 3px' }), false);
  });
});

/**
 * Measures the System Status panel's Twitch list in the page (runs in the browser).
 * @returns How many channel rows sit fully inside the list, its height and widths, how many badges poke out of the
 *   panel's right edge, and the bottoms of the System Status section (the main column's last section) and the sidebar.
 */
function measureTwitchList() {
  const doc = globalThis.document;
  const rect = (el) => el.getBoundingClientRect();
  const list = doc.getElementById('twitch-channels');
  const listBox = rect(list);
  const rows = [...list.querySelectorAll('.channel-item')];
  const panel = rect(doc.querySelector('.system-status'));
  const badges = [...list.querySelectorAll('.badge')];
  return {
    visible: rows.filter((r) => rect(r).top >= listBox.top - 1 && rect(r).bottom <= listBox.bottom + 1).length,
    listHeight: Math.round(listBox.height),
    scrollWidth: list.scrollWidth,
    clientWidth: list.clientWidth,
    badgesOutside: badges.filter((b) => rect(b).right > panel.right + 1).length,
    mainBottom: rect(doc.querySelector('.dashboard-status')).bottom,
    sidebarBottom: rect(doc.querySelector('.dashboard-sidebar')).bottom,
    pageOver: doc.documentElement.scrollHeight - doc.documentElement.clientHeight,
  };
}

/**
 * Measures the right-hand column (Stream Overview above the feed) in the page (runs in the browser).
 * @returns The panel's and the column's edges, the feed's heading and body heights, the viewport size and how far
 *   the page is taller than the viewport.
 */
function measureRightColumn() {
  const doc = globalThis.document;
  const rect = (sel) => doc.querySelector(sel).getBoundingClientRect();
  return {
    streamBottom: rect('.dashboard-stream').bottom,
    streamRight: rect('.dashboard-stream').right,
    streamWidth: rect('.dashboard-stream').width,
    feedTitleTop: rect('.dashboard-events .section-title').top,
    feedTitleHeight: rect('.dashboard-events .section-title').height,
    feedBodyHeight: Math.round(rect('#recent-events-list').height),
    feedClipped: Math.round(rect('#recent-events-list').bottom - rect('.dashboard-events > .card').bottom),
    sideBottom: rect('.dashboard-side').bottom,
    viewportHeight: globalThis.innerHeight,
    viewportWidth: doc.documentElement.clientWidth,
    pageOver: doc.documentElement.scrollHeight - doc.documentElement.clientHeight,
  };
}

/**
 * Reads the icon each Stream Overview state's style modifier draws, by giving the state element each class in turn
 * (runs in the browser).
 * @returns Each tone's `::before` content.
 */
function readStateIcons() {
  const el = globalThis.document.getElementById('stream-own-state');
  const icons = {};
  for (const tone of ['live', 'offline', 'unknown', 'unavailable']) {
    el.className = `stream-state stream-state--${tone}`;
    icons[tone] = globalThis.getComputedStyle(el, '::before').content;
  }
  return icons;
}

describe('in the browser', () => {
  let browser;
  before(async () => { browser = await chromium.launch(); });
  after(async () => { await browser.close(); });

  /**
   * Opens a page in a fresh context with the service worker blocked, so it loads once (see blockServiceWorker).
   * @param options - Playwright `browser.newPage` options, such as the viewport.
   * @returns The page, not yet navigated.
   */
  async function openPage(options) {
    const page = await browser.newPage(options);
    await blockServiceWorker(page);
    return page;
  }

  it('loads the dashboard once: the service worker taking control can\'t reload it mid-check (#1682)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage();
    try {
      let loads = 0;
      page.on('load', () => { loads += 1; });
      await page.goto(baseUrl);
      await settle(page, fixture);
      assert.equal(loads, 1);
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  /**
   * Renders a fixture through the ui-check server and returns some element texts once it has settled.
   * @param name - Fixture file name in fixtures/.
   * @param selectors - CSS selectors whose text to read.
   * @returns The trimmed text of each selector, keyed by selector.
   */
  async function renderTexts(name, selectors) {
    const fixture = await loadFixture(path.join(FIXTURES, name));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage();
    try {
      if (fixture.clock) await page.clock.install();
      await page.goto(baseUrl);
      await settle(page, fixture);
      const texts = {};
      for (const s of selectors) texts[s] = (await page.locator(s).innerText()).trim();
      return texts;
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  }

  it('finds no focus or contrast failures on the base dashboard', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      const contrast = await auditContrast(page);
      assert.ok(contrast.checked > 50);
      assert.deepEqual(contrast.failures, []);
      const focus = await auditFocus(page);
      assert.ok(focus.visited > 10);
      assert.deepEqual(focus.missingIndicator, []);
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps the widest nav inside the viewport at every width, collapsing it at and below --nav-collapse-max', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-owner-long-names.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      const collapseMax = parseInt(await page.evaluate(() => globalThis.getComputedStyle(globalThis.document.documentElement).getPropertyValue('--nav-collapse-max')), 10);
      assert.ok(collapseMax > 640, `--nav-collapse-max is declared (${collapseMax})`);
      for (const width of [641, 700, 768, 820, 1024, 1100, collapseMax, collapseMax + 1, 1250, 1300, 1440, 1700]) {
        await page.setViewportSize({ width, height: 900 });
        assert.deepEqual(await findClippedContent(page), [], `nothing is clipped at ${width}px`);
        const toggleShown = await page.locator('.navbar-toggle').isVisible();
        assert.equal(toggleShown, width <= collapseMax, `the toggle is ${toggleShown ? '' : 'not '}shown at ${width}px`);
        // Keyboard reach: Tab through the nav (opening the menu first where it's collapsed). Every stop must sit inside
        // the viewport, and Logout, the last item and the one that used to be clipped away, must be among them. A fresh
        // load per width, because the browser keeps its focus starting point from the previous run.
        await page.reload({ waitUntil: 'load' });
        if (toggleShown) await page.locator('.navbar-toggle').click();
        const stops = [];
        for (let i = 0; i < 40; i++) {
          await page.keyboard.press('Tab');
          const stop = await page.evaluate(() => {
            const el = globalThis.document.activeElement;
            const box = el.getBoundingClientRect();
            return { inNav: !!el.closest('.navbar'), text: (el.textContent || '').trim().slice(0, 20), left: box.left, right: box.right, width: globalThis.document.documentElement.clientWidth };
          });
          if (!stop.inNav) break;
          stops.push(stop);
        }
        assert.ok(stops.some((s) => s.text === 'Logout'), `Tab reaches Logout at ${width}px (got ${stops.map((s) => s.text).join(', ')})`);
        for (const stop of stops) assert.ok(stop.left >= 0 && stop.right <= stop.width, `"${stop.text}" is inside the viewport at ${width}px (${stop.left}-${stop.right} of ${stop.width})`);
      }
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  /**
   * Opens a fixture in a desktop-sized page, runs `fn` with a helper that resizes it and measures the Twitch list,
   * and cleans up.
   * @param name - Fixture file name in fixtures/.
   * @param fn - Receives `at(width, height)`, which resizes the page and returns `measureTwitchList()`.
   */
  async function withTwitchList(name, fn) {
    const fixture = await loadFixture(path.join(FIXTURES, name));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      await fn(async (width, height) => {
        await page.setViewportSize({ width, height });
        return page.evaluate(measureTwitchList);
      });
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  }

  it('keeps Stream Overview above the feed in the right-hand column without giving the page a scrollbar (#1114)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-stream-busy-feed.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      for (const height of [900, 1000, 1080, 1200]) {
        await page.setViewportSize({ width: 1440, height });
        const m = await page.evaluate(measureRightColumn);
        assert.ok(m.pageOver <= 0, `no page scrollbar at 1440x${height} (${m.pageOver}px over)`);
        assert.ok(m.streamBottom <= m.feedTitleTop + 1, `Stream Overview sits above the feed's heading at ${height}`);
        assert.ok(m.feedTitleHeight > 10, `the feed's heading is still there at ${height} (${m.feedTitleHeight}px)`);
        assert.ok(m.feedBodyHeight >= 90, `the feed keeps a few rows at ${height} (${m.feedBodyHeight}px)`);
        assert.ok(m.sideBottom <= m.viewportHeight, `the right-hand column ends inside the viewport at ${height}`);
      }
      // Short desktop windows: the column is uncapped there, so the feed keeps its floor and the card never clips it.
      for (const height of [500, 600, 650, 700]) {
        await page.setViewportSize({ width: 1440, height });
        const m = await page.evaluate(measureRightColumn);
        assert.ok(m.feedBodyHeight >= 90, `the feed keeps its floor at 1440x${height} (${m.feedBodyHeight}px)`);
        assert.ok(m.feedClipped <= 1, `the feed card doesn't clip the feed at 1440x${height} (${m.feedClipped}px cut off)`);
      }
      // The column is the tallest one here, so the feed gets taller as the viewport does.
      await page.setViewportSize({ width: 1440, height: 900 });
      const short = (await page.evaluate(measureRightColumn)).feedBodyHeight;
      await page.setViewportSize({ width: 1440, height: 1200 });
      assert.ok((await page.evaluate(measureRightColumn)).feedBodyHeight > short + 150, 'a taller viewport gives the feed more rows');
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps Stream Overview inside the page and unclipped at every width (#1114)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-stream-own-live.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      for (const width of [390, 768, 820, 1101, 1250, 1440, 1700]) {
        await page.setViewportSize({ width, height: 900 });
        assert.deepEqual(await findClippedContent(page), [], `nothing is clipped at ${width}px`);
        const m = await page.evaluate(measureRightColumn);
        assert.ok(m.streamWidth > 0 && m.streamRight <= m.viewportWidth, `Stream Overview sits inside the viewport at ${width}px`);
      }
      const contrast = await auditContrast(page);
      assert.deepEqual(contrast.failures, [], 'Stream Overview text and links meet AA contrast');
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  /**
   * Reads the own-channel stats block of a loaded fixture.
   * @param {string} name - Fixture file name in the fixtures folder.
   * @returns {Promise<{ blockHidden: boolean, rows: Record<string, string | null>, note: string | null }>} Whether the block is hidden, each row's text (null when its row is hidden) and the note's text (null when hidden).
   */
  async function readStreamStats(name) {
    const fixture = await loadFixture(path.join(FIXTURES, name));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage();
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      return await page.evaluate(() => {
        const doc = globalThis.document;
        const rows = {};
        for (const row of ['viewers', 'uptime', 'category', 'title']) {
          rows[row] = doc.getElementById(`stream-stat-${row}`).hidden ? null : doc.getElementById(`stream-stat-${row}-value`).textContent;
        }
        const note = doc.getElementById('stream-stats-note');
        return { blockHidden: doc.getElementById('stream-stats').hidden, rows, note: note.hidden ? null : note.textContent };
      });
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  }

  it('shows the own channel\'s live stats from the stream: all four rows, partial data without placeholders, the last known age when stale, nothing offline (#1184)', async () => {
    const live = await readStreamStats('dashboard-stream-stats-live.json');
    assert.equal(live.blockHidden, false);
    assert.equal(live.rows.viewers, '1,234');
    assert.match(live.rows.uptime, /^1:24:[0-9]{2}$/, 'uptime counts on from the server time (1:24:15 at the first payload)');
    assert.equal(live.rows.category, 'Just Chatting');
    assert.equal(live.rows.title, 'Late night run, chat picks the route');
    assert.equal(live.note, null, 'current stats carry no note');

    const partial = await readStreamStats('dashboard-stream-stats-partial.json');
    assert.deepEqual({ ...partial.rows, uptime: Boolean(partial.rows.uptime) }, { viewers: null, uptime: true, category: null, title: null }, 'only the uptime row shows');

    const stale = await readStreamStats('dashboard-stream-stats-stale.json');
    assert.match(stale.note, /^Last known; stats last checked 12 minutes ago\.$/);
    assert.equal(stale.rows.uptime, '1:23:45', 'the uptime stops at the last check');

    assert.equal((await readStreamStats('dashboard-stream-own-offline.json')).blockHidden, true, 'an offline channel shows no stats');
    assert.equal((await readStreamStats('dashboard.json')).blockHidden, true, 'no channel, no stats');
  });

  it('keeps the longest own-channel stats inside the panel, unclipped at every width, with readable text (#1184)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-stream-stats-long.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      for (const width of [390, 768, 820, 1101, 1250, 1440, 1700]) {
        await page.setViewportSize({ width, height: 900 });
        assert.deepEqual(await findClippedContent(page), [], `nothing is clipped at ${width}px`);
        const m = await page.evaluate(() => {
          const rect = (sel) => globalThis.document.querySelector(sel).getBoundingClientRect();
          const panel = rect('.stream-card');
          const title = globalThis.document.getElementById('stream-stat-title-dd');
          return { panelRight: panel.right, viewport: globalThis.innerWidth, scrollOver: title.scrollWidth - title.clientWidth, lines: Math.round(title.clientHeight / parseFloat(globalThis.getComputedStyle(title).lineHeight)) };
        });
        assert.ok(m.panelRight <= m.viewport, `the panel stays inside the viewport at ${width}px`);
        assert.ok(m.scrollOver <= 1, `the title doesn't overflow sideways at ${width}px`);
        assert.ok(m.lines <= 2, `the title keeps to two lines at ${width}px (${m.lines})`);
      }
      assert.deepEqual((await auditContrast(page)).failures, [], 'the stats text meets AA contrast');
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('still fits the page when the right-hand column carries the longest own-channel stats (#1184)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-stream-stats-busy-feed.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      for (const height of [768, 900, 1000, 1200]) {
        await page.setViewportSize({ width: 1440, height });
        const m = await page.evaluate(measureRightColumn);
        assert.ok(m.pageOver <= 0, `no page scrollbar at 1440x${height} (${m.pageOver}px over)`);
        assert.ok(m.feedTitleHeight > 10, `the feed's heading is still there at ${height}`);
        assert.ok(m.feedBodyHeight >= 90, `the feed keeps a few rows at ${height} (${m.feedBodyHeight}px)`);
      }
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('tells the Stream Overview states apart by icon as well as colour, and nothing in it moves (#1114)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-stream-own-live.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      const icons = await page.evaluate(readStateIcons);
      for (const [tone, icon] of Object.entries(icons)) assert.ok(icon && icon !== 'none' && icon !== 'normal', `the ${tone} state has an icon (${icon})`);
      assert.equal(new Set(Object.values(icons)).size, Object.keys(icons).length, `each state has its own icon (${JSON.stringify(icons)})`);
      assert.deepEqual(await page.evaluate(() => globalThis.document.getAnimations().map((a) => a.animationName ?? a.transitionProperty).filter((n) => n !== 'live-pulse' && n !== 'pulse')), [], 'no animation in or around Stream Overview');
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('shows several Twitch channels in the System Status panel, and more when the status row has spare height (#1076)', async () => {
    await withTwitchList('dashboard-six-channels.json', async (at) => {
      const base = await at(1440, 900);
      assert.ok(base.visible >= 4, `at least 4 of the 6 channels show at 1440x900 (${base.visible})`);
      // With the short 3-event feed the main column sets the page height, so there is no spare height to grow into.
      assert.ok(Math.abs((await at(1440, 1200)).listHeight - base.listHeight) <= 1, 'the list stays compact when nothing is spare');
    });
    await withTwitchList('dashboard-fourteen-channels-busy-feed.json', async (at) => {
      const base = await at(1440, 900);
      let previous = base.visible;
      for (const height of [900, 1000, 1080, 1200]) {
        const m = await at(1440, height);
        assert.ok(m.pageOver <= 0, `no page scrollbar at 1440x${height} (${m.pageOver}px over)`);
        assert.ok(m.visible >= previous, `the visible count never drops as the viewport grows (${m.visible} at ${height})`);
        assert.ok(m.mainBottom <= m.sidebarBottom, `System Status doesn't extend past the sidebar at ${height} (${m.mainBottom} > ${m.sidebarBottom})`);
        previous = m.visible;
      }
      // The page is shorter now (no health row above the grid, no Usage row), so the list already shows most of the
      // fourteen channels at 900px high: by 1200px every one shows.
      assert.equal(previous, 14, `all fourteen channels show by 1200px high (${previous})`);
    });
  });

  it('keeps the Twitch list and its badges inside the panel at every width (#1076)', async () => {
    await withTwitchList('dashboard-six-channels.json', async (at) => {
      for (const width of [390, 768, 820, 1101, 1250, 1440, 1700]) {
        const m = await at(width, 900);
        assert.ok(m.scrollWidth <= m.clientWidth + 1, `the list doesn't scroll sideways at ${width}px (${m.scrollWidth} > ${m.clientWidth})`);
        assert.equal(m.badgesOutside, 0, `no badge pokes out of the panel at ${width}px`);
      }
    });
  });

  it('keeps a busy event feed from giving the desktop dashboard a page scrollbar (#1130)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-busy-feed.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      assert.ok((await page.locator('#recent-events-list > *').count()) >= 20, 'the fixture fills the feed');
      // The feed is the tallest column here, so the page only fits when its cap leaves room for everything around it.
      // With no health row above the grid and no Usage row (#1178, #1189) the main column is about 670px tall with a
      // short feed, so the page fits down to a 700px-high window and 768px laptops don't scroll.
      for (const height of [700, 768, 900, 1000, 1080, 1200]) {
        await page.setViewportSize({ width: 1440, height });
        const over = await page.evaluate(() => globalThis.document.documentElement.scrollHeight - globalThis.document.documentElement.clientHeight);
        assert.ok(over <= 0, `no page scrollbar at 1440x${height} (page is ${over}px taller than the viewport)`);
      }
      await page.setViewportSize({ width: 1366, height: 768 });
      const laptop = await page.evaluate(() => globalThis.document.documentElement.scrollHeight - globalThis.document.documentElement.clientHeight);
      assert.ok(laptop <= 0, `no page scrollbar at 1366x768 (page is ${laptop}px taller than the viewport)`);
      // The feed scrolls inside itself, and the sticky sidebar still clears the navbar once scrolled to the end.
      for (const height of [768, 900]) {
        await page.setViewportSize({ width: 1440, height });
        await page.evaluate(() => globalThis.scrollTo(0, globalThis.document.documentElement.scrollHeight));
        const m = await page.evaluate(() => {
          const rect = (sel) => globalThis.document.querySelector(sel).getBoundingClientRect();
          const feed = globalThis.document.querySelector('.dashboard-events-body');
          return { scrolls: feed.scrollHeight > feed.clientHeight, sidebarTop: rect('.dashboard-sidebar').top, navBottom: rect('.navbar').bottom };
        });
        assert.ok(m.scrolls, `the feed scrolls inside itself at 1440x${height}`);
        assert.ok(m.sidebarTop >= m.navBottom, `the sidebar stays below the navbar at the end of the scroll at 1440x${height} (${m.sidebarTop} vs ${m.navBottom})`);
      }
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps the page free of a scrollbar while the status feed is unreachable, with the note showing (#1134)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-feed-unavailable-busy.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.clock.install();
      await page.goto(baseUrl);
      await settle(page, fixture);
      assert.equal(await page.locator('#status-stale-note').isVisible(), true, 'the stale note shows');
      // The note takes ~3rem more, so this sweep starts at 768px high (a 700px window overflows by ~16px with it showing).
      for (const height of [768, 900, 1000, 1080, 1200]) {
        await page.setViewportSize({ width: 1440, height });
        const over = await page.evaluate(() => globalThis.document.documentElement.scrollHeight - globalThis.document.documentElement.clientHeight);
        assert.ok(over <= 0, `no page scrollbar at 1440x${height} while the feed is unavailable (page is ${over}px taller than the viewport)`);
      }
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps a Reconnect link in the Twitch service, with the page still fitting and nothing clipped (#1136)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-needs-reconnect.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await seedSessionStorage(page, fixture.sessionStorage);
      assert.deepEqual(fixture.sessionStorage, { twitch_reconnect_dismissed: '1' });
      await page.goto(baseUrl);
      await settle(page, fixture);
      assert.equal(await page.locator('#reconnect-modal').isVisible(), false, 'the modal stays dismissed');
      assert.equal(await page.locator('#card-twitch #twitch-reconnect-link').isVisible(), true, 'the link shows in the Twitch service');
      for (const height of [768, 900, 1000, 1080, 1200]) {
        await page.setViewportSize({ width: 1440, height });
        const over = await page.evaluate(() => globalThis.document.documentElement.scrollHeight - globalThis.document.documentElement.clientHeight);
        assert.ok(over <= 0, `no page scrollbar at 1440x${height} with the reconnect link (page is ${over}px taller than the viewport)`);
      }
      await page.setViewportSize({ width: 390, height: 844 });
      const right = await page.evaluate(() => globalThis.document.querySelector('#twitch-reconnect-link').getBoundingClientRect().right);
      assert.ok(right <= 390, `the link isn't clipped at 390px (right edge ${right})`);
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('keeps the health indicator visible and the Quick Links chips inside their links at every width (#1178, #1189)', async () => {
    const fixture = await loadFixture(path.join(FIXTURES, 'dashboard-last-played-long.json'));
    const { server, baseUrl } = await startServer(await renderPage(fixture), fixture);
    const page = await openPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.goto(baseUrl);
      await settle(page, fixture);
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        const m = await page.evaluate(() => {
          const doc = globalThis.document;
          const rect = (el) => el.getBoundingClientRect();
          const pill = rect(doc.getElementById('health-indicator'));
          const heroActions = doc.querySelector('.hero-actions');
          const links = [...doc.querySelectorAll('.hero-action')];
          return {
            pillRight: pill.right,
            pillVisible: pill.width > 0 && pill.height > 0,
            sideways: doc.documentElement.scrollWidth - doc.documentElement.clientWidth,
            heroOver: heroActions.scrollWidth - heroActions.clientWidth,
            linkRight: Math.max(...links.map((l) => rect(l).right)),
            chipsOutside: [...doc.querySelectorAll('.hero-count')].filter((c) => rect(c).right > rect(c.parentElement).right + 1).length,
          };
        });
        assert.ok(m.pillVisible, `the health indicator is visible at ${width}px`);
        assert.ok(m.pillRight <= width, `the health indicator is inside the viewport at ${width}px (right edge ${m.pillRight})`);
        assert.ok(m.sideways <= 0, `no sideways overflow at ${width}px (${m.sideways}px)`);
        assert.ok(m.heroOver <= 0, `the Quick Links don't scroll sideways at ${width}px (${m.heroOver}px)`);
        assert.ok(m.linkRight <= width, `no Quick Link pokes out of the viewport at ${width}px (right edge ${m.linkRight})`);
        assert.equal(m.chipsOutside, 0, `no count chip pokes out of its link at ${width}px, long counts included`);
      }
    } finally {
      await page.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('renders each dashboard variant in its intended state', async () => {
    assert.equal((await renderTexts('dashboard.json', ['#discord-state']))['#discord-state'], 'Connected');
    assert.equal((await renderTexts('dashboard-discord-down.json', ['#discord-state']))['#discord-state'], 'Disconnected');
    assert.equal((await renderTexts('dashboard-voice-playing.json', ['#voice-state']))['#voice-state'], 'Playing');
    const channels = (await renderTexts('dashboard-all-connected.json', ['#twitch-channels']))['#twitch-channels'];
    assert.equal(channels.match(/\bConnected\b/g)?.length, 4, 'all four channels show Connected');
    assert.doesNotMatch(channels, /Disconnected|Never connected/i);
    const unavailable = await renderTexts('dashboard-feed-unavailable.json', ['#health-indicator', '#status-stale-note', '#twitch-state', '#stream-own-state']);
    assert.match(unavailable['#health-indicator'], /unknown/i);
    assert.match(unavailable['#status-stale-note'], /not live/);
    assert.equal(unavailable['#twitch-state'], 'Unknown');
    assert.equal(unavailable['#stream-own-state'], 'Unknown', 'Stream Overview goes Unknown with the rest while the feed is down');
    // Stream Overview (#1114): the user's own channel only, from isLive and not from the bot's connection.
    const ownLive = await renderTexts('dashboard-stream-own-live.json', ['#stream-own-state', '#stream-own-name', '#twitch-state']);
    assert.equal(ownLive['#stream-own-state'], 'Live', 'live with the bot disconnected still reads Live');
    assert.equal(ownLive['#stream-own-name'], 'streamer_one');
    assert.equal((await renderTexts('dashboard-stream-own-offline.json', ['#stream-own-state']))['#stream-own-state'], 'Offline');
    assert.equal((await renderTexts('dashboard-stream-not-monitored.json', ['#stream-own-state']))['#stream-own-state'], 'Not monitored');
    assert.equal((await renderTexts('dashboard.json', ['#stream-own-state']))['#stream-own-state'], 'No channel');
    // The Twitch service's reconnect link (#1136) only while the viewer's token needs reconnecting.
    assert.equal((await renderTexts('dashboard-needs-reconnect.json', ['#twitch-reconnect-link']))['#twitch-reconnect-link'], 'Reconnect your Twitch account');
    // The last-played line in the Voice service (#1141): the sound, where it came from, who and when, or an explicit empty state.
    const lastPlayed = (await renderTexts('dashboard.json', ['#voice-last-played']))['#voice-last-played'];
    assert.match(lastPlayed, /^!clap \(clap\.mp3\) · Twitch #streamer_one · user1 · .+ ago$/);
    assert.equal((await renderTexts('dashboard-last-played-empty.json', ['#voice-last-played']))['#voice-last-played'], 'Nothing played since the bot started');
    const deck = (await renderTexts('dashboard-last-played-streamdeck.json', ['#voice-last-played']))['#voice-last-played'];
    assert.match(deck, /^!clap \(clap\.mp3\) · Stream Deck · user1 · .+ ago$/, 'a Stream Deck sound names the source and the user, no channel');
    // The Quick Links carry the counts (#1189), including a long one.
    const chips = (await renderTexts('dashboard-last-played-long.json', ['.hero-actions']))['.hero-actions'];
    assert.match(chips, /SFX\s+12345/);
    assert.match(chips, /Counters\s+34567/);
    // The Twitch card's roll-up (#1074): some, all and no channels connected, and none configured.
    assert.equal((await renderTexts('dashboard.json', ['#twitch-state']))['#twitch-state'], 'Degraded (2 of 4)');
    assert.equal((await renderTexts('dashboard-all-connected.json', ['#twitch-state']))['#twitch-state'], 'Connected');
    const none = await renderTexts('dashboard-no-channels.json', ['#twitch-state', '#twitch-channels']);
    assert.equal(none['#twitch-state'], 'No channels configured');
    assert.equal(none['#twitch-channels'], 'No Twitch channels configured.');
  });

  it('reports a link with outline: none and grey-on-grey text, and passes the good cases', async () => {
    const page = await openPage();
    try {
      await page.setContent(`<!doctype html><html><body style="background:#202020;color:#eee;margin:0">
        <a id="bad-link" href="#a" style="outline:none">no ring</a>
        <a id="good-link" href="#b" class="ok">ring</a>
        <button id="shadow-button" class="shadow">shadow ring</button>
        <style>a{color:#9cf}.ok:focus-visible{outline:2px solid #fff}.shadow:focus-visible{outline:none;box-shadow:0 0 0 3px #9cf}</style>
        <p id="grey" style="color:#555">grey on grey</p>
        <p id="large" style="color:#777;font-size:24px">large text passes at 3:1</p>
        <p id="large-bold" style="color:#777;font-size:18.66px;font-weight:700">bold large text passes at 3:1</p>
        <p id="small-bold" style="color:#777;font-size:18px;font-weight:700">smaller bold text needs 4.5:1</p>
        <div style="background:#fff"><p id="translucent" style="background:rgba(0,0,0,0.1);color:#999">blended</p></div>
        <p id="faded" style="color:#eee;opacity:0.3">faded by opacity</p>
        <p id="gradient" style="background:linear-gradient(#000,#fff);color:#888">over a gradient</p>
        <p id="hidden" style="position:absolute;width:1px;height:1px;overflow:hidden;color:#222">screen reader only</p>
        <button disabled style="color:#333">disabled</button>
      </body></html>`);
      const contrast = await auditContrast(page);
      const failing = contrast.failures.map((f) => f.element).sort();
      assert.deepEqual(failing, ['p#faded', 'p#grey', 'p#small-bold', 'p#translucent']);
      assert.deepEqual(contrast.unverifiable.map((f) => f.element), ['p#gradient']);
      const focus = await auditFocus(page);
      assert.equal(focus.truncated, false);
      assert.equal(focus.visited, 3);
      assert.deepEqual(focus.missingIndicator.map((m) => m.element), ['a#bad-link']);
    } finally {
      await page.close();
    }
  });

  it('opens a closed nav toggle before tabbing, so the links it hides are visited', async () => {
    const page = await openPage();
    try {
      await page.setContent(`<!doctype html><html><body>
        <button class="navbar-toggle" aria-expanded="false">menu</button>
        <nav id="menu" hidden><a href="#1">one</a><a href="#2">two</a></nav>
        <script>
          const t = document.querySelector('.navbar-toggle');
          t.addEventListener('click', () => { t.setAttribute('aria-expanded', 'true'); document.getElementById('menu').hidden = false; });
        </script>
      </body></html>`);
      const focus = await auditFocus(page);
      assert.equal(focus.visited, 3);
    } finally {
      await page.close();
    }
  });

  it('reports an unbreakable line that runs past its card at mobile width, but not one its own box clips', async () => {
    const page = await openPage({ viewport: { width: 390, height: 600 } });
    try {
      const long = 'x'.repeat(150);
      await page.setContent(`<!doctype html><html style="overflow-x:clip"><body style="overflow-x:clip;margin:0">
        <div style="width:300px;border:1px solid"><p id="spills">${long}</p><p id="clips" style="overflow:hidden;text-overflow:ellipsis">${long}</p></div>
      </body></html>`);
      const clipped = await findClippedContent(page);
      assert.equal(clipped.length, 1);
      assert.match(clipped[0], /^p#spills /);
    } finally {
      await page.close();
    }
  });

  it('reports content clipped at the viewport edge, but not content inside its own scroller', async () => {
    const page = await openPage({ viewport: { width: 400, height: 300 } });
    try {
      await page.setContent(`<!doctype html><html style="overflow-x:clip"><body style="overflow-x:clip;margin:0">
        <div style="display:flex;width:600px"><span style="flex:0 0 380px">fits</span><button id="off">Logout</button></div>
        <div style="overflow-x:auto"><p style="width:900px">scrolls inside its own box</p></div>
      </body></html>`);
      const clipped = await findClippedContent(page);
      assert.equal(clipped.length, 1);
      assert.match(clipped[0], /^button#off "Logout"/);
      await page.setContent('<!doctype html><html><body><p>all inside</p></body></html>');
      assert.deepEqual(await findClippedContent(page), []);
    } finally {
      await page.close();
    }
  });
});

describe('pages: views to render for changed scripts', () => {
  const views = new Map([
    ['dash', `<%- include('partials/foot') %><script src="/a.js?v=<%= v %>"></script>`],
    ['other', `<%- include('partials/foot') %><script src="/b.js"></script><%# <script src="/ghost.js"></script> %>`],
    ['partials/foot', `<script src="/shared.js"></script><%- include('inner') %>`],
    ['partials/inner', `<script src="/deep.js"></script><%- include('foot') %>`],
  ]);

  it('finds scripts loaded directly, through nested partials and past include cycles, ignoring EJS comments', () => {
    assert.deepEqual(scriptsLoadedBy(views, 'other'), ['b.js', 'shared.js', 'deep.js']);
  });

  it('picks a minimal covering set, preferring views that have a fixture on a tie', () => {
    const { chosen, unloaded } = pickViews(['a.js', 'b.js', 'shared.js', 'ghost.js'], views, new Set(['other']));
    assert.deepEqual(chosen, [{ view: 'other', scripts: ['b.js', 'shared.js'] }, { view: 'dash', scripts: ['a.js'] }]);
    assert.deepEqual(unloaded, ['ghost.js']);
  });

  it('names the render command for a view with a fixture and flags one without', () => {
    const lines = formatPages({ chosen: [{ view: 'dash', scripts: ['a.js'] }, { view: 'nofix', scripts: ['c.js'] }], unloaded: ['z.js'] }, new Map([['dash', 'dashboard.json']]));
    assert.match(lines[0], /dash: covers a\.js\n {2}node .*render\.mjs .*fixtures\/dashboard\.json/);
    assert.match(lines[1], /no fixture yet: add fixtures\/nofix\.json/);
    assert.equal(lines[2], 'No view loads: z.js');
  });
});
