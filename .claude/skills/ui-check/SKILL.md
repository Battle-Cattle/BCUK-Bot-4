---
name: ui-check
description: Renders a BCUK Bot 4 web panel page (an EJS view) from fixture data in the pre-installed Chromium, without starting the bot, and reports CSP violations, script errors, failed requests, horizontal overflow and content clipped at the viewport edge, animations still running under reduced motion, focus stops without a visible indicator and text below WCAG AA contrast, with desktop/tablet/mobile, reduced-motion and greyscale screenshots plus an ARIA snapshot. Use for any change to views/ or public/, and to check responsive, reduced-motion, non-colour, focus and contrast acceptance criteria.
---

# ui-check

```bash
node .claude/skills/ui-check/render.mjs <fixture.json> [outDir] [--no-a11y]
```

For a change to `public/*.js`, `node .claude/skills/ui-check/pages.mjs` (changed scripts by default, or name them) lists the views that load them, through `include()` partials too, and a minimal set of views and fixtures to render.

The output defaults to `ui-check-output/<view>/` (gitignored). Exit code 1 means a CSP violation or an uncaught page error; fix those before going further. The focus and contrast audits are report-only: they never change the exit code, and the last line printed sums them up.

## Fixtures
A fixture is JSON: `{ "view": "dashboard", "locals": {…}, "api": {"/path": json}, "sse": {"/path": [{"event"?, "data"}]}, "waitMs": 800 }`.
- `locals` are what the route passes to `renderView`, plus `user` and `csrfToken`. Copy the shape from the route and the view's test, not from memory.
- `api` stubs the page's `fetch` calls and `sse` stubs its `EventSource` streams (events sent once, then held open). Any other path without a file extension answers 503, so the page shows its unavailable state.
- **`extends`**: `"extends": "dashboard.json"` (relative to this fixture) loads that fixture and deep-merges this one over it: objects merge key by key; arrays, scalars and `null` replace; `"$remove"` deletes an inherited key. Write a new state as a few-line variant, not a copy, so it doesn't drift from its base.
- **`status` + `statusPaths`**: `status` is one status payload that is deep-merged into `locals.status` (initial render), into each `api` stub listed in `statusPaths.api` (fetch) and into every event of each `sse` stub listed in `statusPaths.sse` (stream; an empty stream gets one event). A page that receives the same payload three ways would otherwise apply the stock value from whichever path wasn't patched. `dashboard.json` declares `statusPaths` for `/api/status` and `/dashboard/status/events`, so a dashboard variant only states what differs: `{ "extends": "dashboard.json", "status": { "discord": { "ready": false } } }`. Another view can use the same keys with its own paths.
- **`sessionStorage`**: `{ "key": "value" }` is set before the page's scripts run, for a state the page reads from it (for example `twitch_reconnect_dismissed` for a dismissed modal, which would otherwise cover the page and block the nav toggle in the focus audit).
- **`clock`**: `{ "advanceMs": 200000, "stepMs": 10000 }` installs Playwright's fake clock and, after `waitMs`, fast-forwards the page's timers in steps (with a short real pause between them so network replies land), so states behind slow timers, such as the 60s status poll, appear in seconds.
- Checked-in dashboard fixtures, all illustrative data:
  - `dashboard.json`: mixed channel states (live with the bot disconnected, live and connected, offline and connected, never seen).
  - `dashboard-discord-down.json`: the Discord bot not ready.
  - `dashboard-voice-playing.json`: a sound playing in voice.
  - `dashboard-all-connected.json`: every Twitch channel's bot connected.
  - `dashboard-owner-long-names.json`: the widest nav the panel renders (the Owner's menu, the server switcher, a 32-character Discord name and a 100-character server name). Its desktop and tablet runs must show no `clippedContent`; the selftest also sweeps its widths from 641 to 1700px.
  - `dashboard-last-played-empty.json`: nothing has played since the bot started: the Voice service's last-played line says "Nothing played since the bot started" (#1141).
  - `dashboard-last-played-long.json`: the widest last-played line (a long right-to-left display name, a long file name and Twitch channel name) plus long counts on the Quick Links chips: the line must wrap inside the Voice service with no overflow or clipping, the separators and time staying in order (#1141, #1189). The base `dashboard.json` has a normal Twitch play (command, file, channel, user, time).
  - `dashboard-last-played-streamdeck.json`: a sound from a Stream Deck button: the line names the source and the key owner's name with no channel (#1141).
  - `dashboard-no-channels.json`: no Twitch channels configured: the Twitch card's roll-up reads a neutral "No channels configured" and the overall health indicator (on the System Status heading row) stays healthy.
  - `dashboard-stream-own-live.json`, `dashboard-stream-own-offline.json`, `dashboard-stream-not-monitored.json`: the signed-in user owns a channel (`locals.ownChannel`) that is live while its bot is disconnected, connected but offline, or not in the status map. Stream Overview is about that channel only: it must read Live, Offline and Not monitored, from `isLive` and never from the bot's connection. Without `ownChannel` (the other fixtures) it says No channel, and `dashboard-feed-unavailable.json` sets one so it goes Unknown with the rest.
  - `dashboard-stream-stats-live.json`, `-long.json`, `-stale.json`, `-partial.json`, `-busy-feed.json`: the own channel is live and its stats stream (`/dashboard/stream/events`) sends a payload (#1184). Live shows Viewers, Uptime, Category and Title (the uptime counts on from the payload's `serverTime`, so the fixtures are deterministic); long has one unbroken word in the title and category and a seven-figure count (no widening, clipping or overflow, the title on two lines); stale was last checked 12 minutes before `serverTime` (last known values with their age, the uptime stopped); partial gives only the start time (an Uptime row and nothing else); busy-feed adds the longest stats to a busy feed (the page must still fit at 1440x768 to 1200).
  - `dashboard-stream-busy-feed.json`: a busy feed plus an own channel, so the right-hand column (Stream Overview above the feed) is the tallest column. The selftest checks no page scrollbar at 1440x900 to 1200px high, that the feed keeps its heading and a few rows, and that a taller viewport gives it more rows.
  - `dashboard-feed-unavailable-busy.json`: a busy feed (the feed is the tallest column) with the status feed unreachable, so the "status unknown" note shows. The selftest checks no page scrollbar at 1440x900 to 1200px high (#1134).
  - `dashboard-needs-reconnect.json`: a busy feed with the viewer's Twitch token needing a reconnect and its modal already dismissed: the Twitch service keeps a "Reconnect your Twitch account" link. The selftest checks it shows, the page fits at 1440x900 to 1200px and it isn't clipped at 390px (#1136).
  - `dashboard-six-channels.json`: six Twitch channels (a real guild can have this many), one a 25-character name that is connected and live. The System Status panel's list shows at least 4 of them on one line each at 1440x900; the selftest also sweeps widths from 390 to 1700px for sideways overflow.
  - `dashboard-fourteen-channels-busy-feed.json`: a busy feed (so the feed is the tallest column) and fourteen channels. At 1440x900 to 1200px high the status row grows into the spare height and the list shows more channels (5 at 900, all 14 at 1200), with the page still fitting.
  - `dashboard-busy-feed.json`: 40 recent events, so the event feed is the tallest column and sets the page height. Its desktop run must report `verticalOverflow: "none"`; the selftest sweeps desktop heights from 700 to 1200px and checks 1366x768. With the health indicator on the System Status heading row and no Usage row (#1178, #1189) the main column is about 670px tall with a short feed, so a 768px laptop no longer scrolls (it measured 839px at 1440x768 and 1064px at 1366x768 before; #1132).
  - `dashboard-feed-unavailable.json`: no status stubs (`"statusPaths": "$remove"`), so `/api/status` and the stream answer 503; the clock advances past three failed polls to reach "Status unknown". Without the clock this takes 2–3 minutes, because a 503 closes `EventSource` for good.

  Add a variant for any other state you need (signed out, no channels, a Manager user with the reconnect modal), and keep fixture data obviously illustrative.

## What to check
1. **`report.json`** for each run: `cspViolations` and `consoleErrors` must be empty, `failedRequests` should only list deliberately unstubbed paths, `horizontalOverflow` must be `none` and `clippedContent` empty at every width, `verticalOverflow` (how far the page is taller than the viewport) must be `none` on the 1440x900 desktop run of a page that sizes itself to the viewport (the dashboard does, so use `dashboard-busy-feed.json`; tablet and mobile stack and scroll by design), and the `*-reduced-motion` runs must list no `runningAnimations`.
   `clippedContent` lists visible text and controls that sit partly past the viewport's side edges. It catches what `horizontalOverflow` can't: the panel sets `overflow-x: clip` on `html` and `body`, so overflowing content is cut off rather than scrollable, and the document never reports a scroll width. Content inside an element that clips or scrolls on its own (`.table-scroll`, the feeds) isn't counted.
2. **`a11y.focus`** (desktop, tablet and mobile runs): Tab is pressed from the top of the page until focus comes back to an element already visited; on a narrow layout the nav toggle is opened first. `visited` is the number of distinct stops and `missingIndicator` lists each stop with no visible `outline` (non-zero width, not transparent) or `box-shadow` ring when focused. `truncated: true` means the 250-stop cap ran out before focus cycled.
3. **`a11y.contrast`** (every run but greyscale, so the reduced-motion runs also catch a colour that is only fine mid-animation): every visible element with direct text has its `color` measured against its effective background, found by alpha-blending translucent ancestor backgrounds down to the first opaque one. `failures` lists those under 4.5:1, or 3:1 for large text (≥ 24px, or ≥ 18.66px bold), with the colours and ratio. Visually hidden (1px) text and disabled controls are skipped.
4. **Screenshots** (`desktop`, `tablet`, `mobile`, plus `*-reduced-motion` and `*-greyscale` at desktop and mobile): look at them. In greyscale every status must still be readable from its text and icon. The greyscale filter is set through the DOM, so that run enforces the CSP too.
5. **`aria-snapshot.yml`** (desktop): headings in order, labelled controls, statuses announced as text.

**Audit limits** (check these by eye): text over a background image or gradient is listed under `contrast.unverifiable`, not measured; an element's background is taken from its DOM ancestors, so text positioned over a sibling is measured against the wrong layer; `opacity` is multiplied into the text colour only, which is exact when the faded element has no background of its own; animated colours are sampled at one moment; a focus indicator drawn only by a border, background or underline change counts as missing; and the focus ring's own contrast isn't measured.

Attach the relevant screenshots to the PR (before and after for visual changes). Put them in the PR body via the GitHub UI or describe them; don't commit them.

The script copies the production CSP from `src/web/server.ts`: when that CSP changes, update `CSP` in `render.mjs` too.

After changing anything in this folder, run its own tests: `node --test .claude/skills/ui-check/selftest.mjs` (fixture merging, the variants rendering their states, the audits catching a link with `outline: none` and grey-on-grey text, and clipped content). They aren't part of `npm test`, because Playwright isn't a project dependency; the `precommit` script runs them when this folder changes.

## Known findings on `main` (Nov 2026)
- A channel that is live while its bot is disconnected shows no LIVE badge on its Twitch Channels row (the badge needs the connection, and the owner chose to keep it as it is, #1114). Stream Overview does say Live for the signed-in user's own channel in that case.
