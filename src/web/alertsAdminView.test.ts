import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';
import { ALERT_EVENT_TYPES, ALERT_TYPES } from '../shared/alertTypes';

const viewPath = path.join(__dirname, '../../views/alertsAdmin.ejs');

describe('views/alertsAdmin.ejs', () => {
  it('renders a section per alert type with its label and placeholders', async () => {
    const html = await ejs.renderFile(viewPath, {
      user: { discordId: '1', discordName: 'Streamer', accessLevel: 0, isOwner: false, currentGuildId: null, guilds: [] },
      csrfToken: 'tok',
      streamer: { id: 3, twitch_name: 'streamer' },
      eventTypes: ALERT_EVENT_TYPES,
      alertTypes: ALERT_TYPES,
      textAnimations: ['none'],
      configByType: {},
      baseUrl: 'http://localhost',
      maxImageMb: 10,
      maxSoundMb: 5,
      error: null,
      success: null,
    });

    expect(html).toContain('Gift Sub Alert</h2>');
    expect(html).toContain('Placeholders: {username}, {display_name}</p>');
    expect(html).toContain('Placeholders: {from_channel}, {from_display}, {viewers}</p>');
    expect(html.match(/class="section-title">/g)!.length).toBeGreaterThanOrEqual(ALERT_EVENT_TYPES.length);
  });
});
