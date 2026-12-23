import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/health.ejs');

function render(locals: Record<string, unknown> = {}): Promise<string> {
  return ejs.renderFile(viewPath, {
    user: { discordId: '1', discordName: 'Owner', accessLevel: 3, isOwner: true, currentGuildId: null, guilds: [] },
    csrfToken: 'tok',
    health: { errors: [] },
    debugLoggingUntil: null,
    debugLoggingHourOptions: [1, 6, 24, 72],
    defaultDebugLoggingHours: 24,
    success: undefined,
    error: undefined,
    ...locals,
  });
}

describe('views/health.ejs debug logging card', () => {
  it('shows debug logging as off, with the duration choices and 24 hours preselected', async () => {
    const html = await render();

    expect(html).toContain('Off. Turn it on');
    expect(html).toContain('<option value="24" selected>24 hours</option>');
    expect(html).toContain('<option value="1">1 hour</option>');
    expect(html).not.toContain('Turn off now');
    expect(html).toMatch(/<button type="submit" class="btn btn-sm">Turn on<\/button>/);
  });

  it('shows when debug logging switches off, with a button to turn it off now', async () => {
    const html = await render({ debugLoggingUntil: new Date('2026-10-27T12:30:00Z') });

    expect(html).toContain('On until <strong>2026-10-27 12:30 UTC</strong>');
    expect(html).toContain('Turn off now');
    expect(html).toContain('Restart timer');
  });

  it.each([
    ['debug_on', undefined, 'Debug logging is on.'],
    ['debug_off', undefined, 'Debug logging is off.'],
    [undefined, 'debug_invalid', 'Pick one of the listed durations.'],
    [undefined, 'debug_failed', "Couldn't change debug logging."],
  ])('shows the banner for success=%s error=%s', async (success, error, banner) => {
    expect(await render({ success, error })).toContain(banner);
  });
});

describe('views/health.ejs push notifications card', () => {
  const states = ['loading', 'unsupported', 'ios-install', 'disabled', 'denied', 'unsubscribed', 'subscribed', 'unavailable'];

  it('carries the CSRF token on the body for pwa-push.js, and loads the script after health.js', async () => {
    const html = await render({ csrfToken: 'abc123' });
    expect(html).toContain('data-csrf-token="abc123"');
    expect(html.indexOf('/health.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/pwa-push.js')).toBeGreaterThan(html.indexOf('/health.js'));
    expect(html.indexOf('/pwa-push-server.js')).toBeGreaterThan(-1);
    expect(html.indexOf('/pwa-push-server.js')).toBeLessThan(html.indexOf('/pwa-push.js'));
  });

  it('starts in the loading state, showing only the loading panel', async () => {
    const html = await render();
    expect(html).toContain('id="push-card" data-push-state="loading"');
    expect(html).toContain('<div data-push-panel="loading">');
    for (const state of states.filter((s) => s !== 'loading')) {
      expect(html).toContain(`<div data-push-panel="${state}" hidden>`);
    }
  });

  it.each([
    ['unsupported', 'Not supported', "can't receive push notifications"],
    ['ios-install', 'Install the panel first', 'Add to Home Screen'],
    ['disabled', 'Off on the server', 'Discord DMs'],
    ['denied', 'Blocked in this browser', "site settings"],
    ['unsubscribed', 'Not subscribed', 'A Discord DM is still sent'],
    ['subscribed', 'Subscribed', 'as well as the Discord DM'],
    ['unavailable', 'Unavailable', 'session expired'],
  ])('the %s panel says what is wrong in words (%s) and what to do', async (state, label, hint) => {
    const html = await render();
    const panel = html.split(`data-push-panel="${state}"`)[1]!.split('data-push-panel=')[0]!;
    expect(panel).toContain(label);
    expect(panel).toContain(hint);
    expect(panel).toMatch(/class="status-text status-text--/);
  });

  it('only the panels that need a button have one: turn on, send a test, turn off, try again', async () => {
    const html = await render();
    const panel = (state: string) => html.split(`data-push-panel="${state}"`)[1]!.split('data-push-panel=')[0]!;
    expect(panel('unsubscribed')).toContain('data-push-action="enable"');
    expect(panel('subscribed')).toContain('data-push-action="test"');
    expect(panel('subscribed')).toContain('data-push-action="disable"');
    expect(panel('unavailable')).toContain('data-push-action="retry"');
    for (const state of ['unsupported', 'ios-install', 'loading']) {
      expect(panel(state)).not.toContain('data-push-action');
    }
    // Hidden until the script finds a subscription in this browser to remove.
    for (const state of ['disabled', 'denied']) {
      expect(panel(state)).toContain('data-push-action="disable" hidden');
    }
  });

  it('has a polite live note for the outcome of a click, hidden until it has text', async () => {
    expect(await render()).toContain('role="status" data-push-key="message" hidden');
  });
});
