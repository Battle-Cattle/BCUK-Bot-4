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

/** Renders the Channel Points admin page for a connected streamer with one reward. */
function renderPage(config: Record<string, unknown> | null) {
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
    historyHours: 24,
    historyHourOptions: [6, 24, 72],
    error: null,
    success: null,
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

  it('keeps the pricing fields required, with or without an existing config', async () => {
    const configs = [null, { enabled: true, base_cost: 80, cooldown_seconds: 60, max_multiplier: 3, curve: 2, round_to_nearest: 0 }];
    for (const config of configs) {
      const html = await renderPage(config);
      for (const name of ['base_cost', 'max_multiplier', 'curve']) {
        const tag = inputInForm(html, '/rewards/rwd1/pricing', name);
        expect(tag, name).not.toBe('');
        expect(tag, name).toMatch(/\brequired\b/);
      }
    }
  });

  it('marks the pricing form of an existing config, and only that one', async () => {
    const config = { enabled: true, base_cost: 80, cooldown_seconds: 60, max_multiplier: 3, curve: 2, round_to_nearest: 0 };
    expect(inputInForm(await renderPage(config), '/rewards/rwd1/pricing', 'config_exists')).toMatch(/value="1"/);
    expect(inputInForm(await renderPage(null), '/rewards/rwd1/pricing', 'config_exists')).toBe('');
  });

  it('keeps the pricing settings fields required, since both are always needed', async () => {
    const html = await renderPage(null);
    for (const name of ['half_life_minutes', 'time_to_max_multiplier']) {
      expect(inputInForm(html, '/settings/pricing', name), name).toMatch(/\brequired\b/);
    }
  });
});
