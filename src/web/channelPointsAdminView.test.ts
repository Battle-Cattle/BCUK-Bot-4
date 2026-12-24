import { describe, expect, it } from 'vitest';
import ejs from 'ejs';
import path from 'path';

const VIEW_PATH = path.join(__dirname, '../../views/channelPointsAdmin.ejs');

/** A reward as Twitch returns it with every limit switched off (Twitch reports 0 for an unused limit). */
const REWARD_WITH_LIMITS_OFF = {
  id: 'rwd1', title: 'Hydrate', cost: 200, is_enabled: true, is_paused: false, prompt: 'Drink some water',
  background_color: '#9147FF', is_user_input_required: false, should_redemptions_skip_request_queue: false,
  global_cooldown_setting: { is_enabled: false, global_cooldown_seconds: 0 },
  max_per_stream_setting: { is_enabled: false, max_per_stream: 0 },
  max_per_user_per_stream_setting: { is_enabled: false, max_per_user_per_stream: 0 },
};

/** The offline pause state of a streamer who has not touched the setting. */
const NO_OFFLINE_PAUSE = { enabled: false, botEnabled: true, optedOut: [] as string[], botPaused: [] as string[] };

/** Renders the Channel Points admin page for a connected streamer with one reward. */
function renderPage(config: Record<string, unknown> | null, offlinePause: Partial<typeof NO_OFFLINE_PAUSE> = {}, page: Record<string, unknown> = {}) {
  return ejs.renderFile(VIEW_PATH, {
    user: { discordId: '1', discordName: 'Streamer', accessLevel: 0, isOwner: false, currentGuildId: null, guilds: [] },
    csrfToken: 'tok',
    streamer: { id: 7, twitch_name: 'streamer' },
    isConnected: true,
    needsReconnect: false,
    rewards: [{
      rewardId: 'rwd1', twitchReward: REWARD_WITH_LIMITS_OFF, config, previewPrice: 200,
      historyChartSafeHtml: '', simulationChartSafeHtml: '', simulationSummary: '', companionConfirmation: false,
    }],
    pricingSettings: { half_life_seconds: 1800, time_to_max_multiplier: 2 },
    offlinePause: { ...NO_OFFLINE_PAUSE, ...offlinePause },
    historyHours: 24,
    historyHourOptions: [6, 24, 72],
    error: null,
    success: null,
    ...page,
  });
}

/** The opening tag of the input whose id is `id`, or an empty string when the page has none. */
function inputTag(html: string, id: string): string {
  return new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
}

/** The opening tag of the input named `name` inside the form whose action ends with `actionSuffix`. */
function inputInForm(html: string, actionSuffix: string, name: string): string {
  const form = new RegExp(`<form[^>]*action="[^"]*${actionSuffix}"[\\s\\S]*?</form>`).exec(html)?.[0] ?? '';
  return new RegExp(`<input[^>]*name="${name}"[^>]*>`).exec(form)?.[0] ?? '';
}

describe('channelPointsAdmin view: required fields', () => {
  it('keeps title and cost required on the create form only', async () => {
    const html = await renderPage(null);
    expect(inputTag(html, 'title-new')).toMatch(/\brequired\b/);
    expect(inputTag(html, 'cost-new')).toMatch(/\brequired\b/);
    expect(inputTag(html, 'title-rwd1')).not.toMatch(/\brequired\b/);
    expect(inputTag(html, 'cost-rwd1')).not.toMatch(/\brequired\b/);
  });

  it('renders a limit that is off as an empty number, never 0, so the browser can submit the edit form', async () => {
    const html = await renderPage(null);
    const editForm = new RegExp('<form[^>]*action="/channel-points/rewards/rwd1"[\\s\\S]*?</form>').exec(html)?.[0] ?? '';
    expect(editForm).not.toBe('');
    for (const name of ['max_per_stream', 'max_per_user_per_stream', 'global_cooldown_seconds']) {
      expect(inputInForm(html, '/channel-points/rewards/rwd1', name), name).toMatch(/value=""/);
    }
    expect(editForm).not.toMatch(/value="0"/);
  });

  it('still shows the number of a limit that is on', async () => {
    const html = await ejs.renderFile(path.join(__dirname, '../../views/partials/rewardFields.ejs'), {
      idPrefix: 'x', isEdit: true,
      values: { ...REWARD_WITH_LIMITS_OFF, global_cooldown_setting: { is_enabled: true, global_cooldown_seconds: 300 } },
    });
    expect(inputTag(html, 'cost-x')).not.toMatch(/\brequired\b/);
    expect(/<input[^>]*name="global_cooldown_seconds"[^>]*>/.exec(html)?.[0]).toMatch(/value="300"/);
  });

  it('lets the pricing fields be left blank, and says what a blank one does', async () => {
    const configs = [null, { enabled: true, base_cost: 80, cooldown_seconds: 60, max_multiplier: 3, curve: 2, round_to_nearest: 0 }];
    for (const config of configs) {
      const html = await renderPage(config);
      for (const name of ['base_cost', 'max_multiplier', 'curve']) {
        const tag = inputInForm(html, '/rewards/rwd1/pricing', name);
        expect(tag, name).not.toBe('');
        expect(tag, name).not.toMatch(/\brequired\b/);
      }
      expect(html).toContain(config ? 'A blank field keeps its current value.' : 'A blank base cost starts from the reward');
    }
  });

  it('keeps the pricing settings fields required, since both are always needed', async () => {
    const html = await renderPage(null);
    for (const name of ['half_life_minutes', 'time_to_max_multiplier']) {
      expect(inputInForm(html, '/settings/pricing', name), name).toMatch(/\brequired\b/);
    }
  });
});

describe('channelPointsAdmin view: offline pause', () => {
  it('renders the switch unchecked by default, posting to the settings route', async () => {
    const html = await renderPage(null);
    expect(inputInForm(html, '/settings/offline-pause', 'enabled')).not.toMatch(/\bchecked\b/);
    expect(inputInForm(html, '/settings/offline-pause', '_csrf')).toContain('value="tok"');
  });

  it('shows the switch checked once it is on, and warns when the Twitch bot is off', async () => {
    const on = await renderPage(null, { enabled: true });
    expect(inputInForm(on, '/settings/offline-pause', 'enabled')).toMatch(/\bchecked\b/);
    expect(on).not.toContain('Your Twitch bot is turned off');
    const botOff = await renderPage(null, { enabled: true, botEnabled: false });
    expect(botOff).toContain('Your Twitch bot is turned off');
    const switchedOff = await renderPage(null, { enabled: false, botEnabled: false });
    expect(switchedOff).not.toContain('Your Twitch bot is turned off');
  });

  it('shows each reward as paused while offline unless it is opted out', async () => {
    const included = await renderPage(null);
    expect(inputInForm(included, '/rewards/rwd1/offline-pause', 'pause')).toMatch(/\bchecked\b/);
    const optedOut = await renderPage(null, { optedOut: ['rwd1'] });
    expect(inputInForm(optedOut, '/rewards/rwd1/offline-pause', 'pause')).not.toMatch(/\bchecked\b/);
  });

  it('renders the paused-by-the-bot hint only for a reward in the ledger as bot-paused', async () => {
    const hint = 'paused by the bot while offline';
    const plain = await renderPage(null);
    expect(plain).not.toContain(hint);
    const pausedByStreamer = await renderPage(null, {}, { rewards: [{
      rewardId: 'rwd1', twitchReward: { ...REWARD_WITH_LIMITS_OFF, is_paused: true }, config: null, previewPrice: 200,
      historyChartSafeHtml: '', simulationChartSafeHtml: '', simulationSummary: '', companionConfirmation: false,
    }] });
    expect(pausedByStreamer).toContain(' · paused');
    expect(pausedByStreamer).not.toContain(hint); // paused on Twitch, but the bot has no ledger row for it
    const pausedByBot = await renderPage(null, { botPaused: ['rwd1'] });
    expect(pausedByBot).toContain(hint);
  });

  it('still shows the switch to a streamer whose Twitch connection needs reconnecting, so it can be turned off', async () => {
    const html = await renderPage(null, { enabled: true }, { needsReconnect: true });
    expect(html).toContain('Reconnect Twitch');
    expect(inputInForm(html, '/settings/offline-pause', 'enabled')).toMatch(/\bchecked\b/);
    expect(html).not.toContain('/rewards/rwd1/offline-pause');
  });
});

describe('channelPointsAdmin view: which configuration a form is for', () => {
  const config = { id: 42, enabled: true, base_cost: 80, cooldown_seconds: 60, max_multiplier: 3, curve: 2, round_to_nearest: 0 };

  it('names the config on the pricing and Disable Pricing forms', async () => {
    const html = await renderPage(config);
    for (const action of ['/rewards/rwd1/pricing', '/rewards/rwd1/pricing/delete']) {
      expect(inputInForm(html, action, 'config_id'), action).toContain('value="42"');
    }
    expect(inputInForm(html, '/rewards/rwd1/pricing', 'config_create')).toBe('');
    // The previous release's edit marker, so a rollback does not read this form as a first setup.
    expect(inputInForm(html, '/rewards/rwd1/pricing', 'config_exists')).toContain('value="1"');
  });

  it('marks the form of a reward without a config as a setup', async () => {
    const html = await renderPage(null);
    expect(inputInForm(html, '/rewards/rwd1/pricing', 'config_create')).toContain('value="1"');
    expect(inputInForm(html, '/rewards/rwd1/pricing', 'config_id')).toBe('');
  });

  it('sends the cost the edit form showed, and nothing on the create form', async () => {
    const html = await renderPage(null);
    expect(inputInForm(html, '/channel-points/rewards/rwd1', 'original_cost')).toContain('value="200"');
    expect(html.match(/name="original_cost"/g)).toHaveLength(1);
  });

  it('explains a refused save of an out-of-date page', async () => {
    await expect(renderPage(config, {}, { error: 'pricing_changed' })).resolves.toContain('changed since this page was loaded');
  });

  it('asks for a base cost when Twitch\'s could not be read', async () => {
    await expect(renderPage(null, {}, { error: 'no_twitch_cost' })).resolves.toContain('enter a base cost');
  });
});

describe('channelPointsAdmin view: welcome messages', () => {
  const welcome = { enabled: true, rewardId: 'rwd1', ownsWelcomes: true, cost: 200, warning: null };

  it('shows the switch with its cost, and offers no action that would break the welcome reward', async () => {
    const html = await renderPage(null, {}, { welcome });
    expect(inputInForm(html, '/channel-points/settings/welcome', 'enabled')).toContain('checked');
    expect(inputTag(html, 'welcome-cost')).toContain('value="200"');
    expect(html).toContain('Managed by Welcome messages');
    for (const action of ['/rewards/rwd1/delete', '/rewards/rwd1/companion-confirmation', '/rewards/rwd1/pricing']) {
      expect(html, action).not.toContain(action);
    }
    for (const name of ['cost', 'is_enabled', 'is_user_input_required', 'should_redemptions_skip_request_queue']) {
      expect(inputInForm(html, '/channel-points/rewards/rwd1', name), name).toBe('');
    }
  });

  it('leaves other rewards as they were', async () => {
    const html = await renderPage(null, {}, { welcome: { ...welcome, rewardId: 'other' } });
    expect(html).toContain('/rewards/rwd1/delete');
    expect(inputInForm(html, '/channel-points/rewards/rwd1', 'is_enabled')).not.toBe('');
  });

  it.each([
    [{ ownsWelcomes: false }, 'reconnect Twitch before switching welcomes on'],
    [{ warning: 'not_redeemable' }, 'save to repair it'],
    [{ warning: 'still_visible' }, 'Save to disable it'],
  ])('warns about %j', async (over, text) => {
    await expect(renderPage(null, {}, { welcome: { ...welcome, ...over } })).resolves.toContain(text);
  });

  it('keeps the switch on the page while disconnected, so it can be turned off', async () => {
    const html = await renderPage(null, {}, { welcome, isConnected: false });
    expect(html).toContain('action="/channel-points/settings/welcome"');
  });
});

