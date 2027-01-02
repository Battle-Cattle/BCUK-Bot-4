import { describe, it, expect } from 'vitest';
import path from 'path';
import ejs from 'ejs';

const viewPath = path.join(__dirname, '../../views/privacy.ejs');

describe('privacy view — !clip posts (#1277)', () => {
  it('tells visitors a clip post to Discord carries the viewer\'s Twitch name, and that it is off by default', async () => {
    const html = await ejs.renderFile(viewPath, { user: null, csrfToken: '' });
    expect(html).toContain('<code>!clip</code>');
    expect(html).toContain('the viewer\'s Twitch display name to that Discord channel');
    expect(html).toContain('Off by default');
  });
});

describe('privacy view — sessions and push (#1550)', () => {
  it('states the rolling 24 hour and 7 day session limits and the stored push subscription', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('Your login session ends 24 hours after it was last renewed, and at most 7 days after you sign in.');
    expect(html).toContain('The cookie expires 24 hours after the site last sent it');
    expect(html).toContain('at most once every 5 minutes');
    expect(html).toContain('Login sessions expire 24 hours after they were last renewed (by opening a page or doing something on the site), and at most 7 days after you sign in.');
    expect(html).toContain('it can stay in your browser for up to 24 hours after your session has ended');
    expect(html).toContain('your browser\'s push subscription (the address the push service gave it and its encryption keys), a label naming the browser, and when a push service last accepted a notification for it.');
    expect(html).toContain('turn browser push notifications off with the Turn off button on the Health page');
    expect(html).toContain('The button isn\'t always there, for example when that browser has lost its subscription or the page can\'t check it.');
    expect(html).toContain('after the push service reports it gone, trying again after a later send if that fails');
    expect(html).toContain('passkeys, push subscriptions, your API keys');
  });
});

describe('privacy view — account removal (#1623)', () => {
  it('says what is not deleted with the account', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('A hash of a Streamdeck key made before API keys were introduced is not deleted automatically');
    expect(html).toContain('Data about you as a viewer of other streamers\' channels, including Recent Events entries, Loyalty Points balances and exclusions, welcome messages, companion confirmation records, advanced command uses and raffle wins, is stored against your Twitch identity and is not deleted with your account.');
  });
});

describe('privacy view — welcome messages (#1615)', () => {
  it('lists what a welcome stores, where it shows, and what removing it keeps', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('we store your Twitch user ID, login and display name, the message you typed, when you redeemed it, when the message was last changed and whether by you or the streamer, and the start time of the last stream you were welcomed in.');
    expect(html).toContain('The bot posts your message in that channel\'s chat on your first message of a stream.');
    expect(html).toContain('The streamer can see it on their Welcome Messages page, and edit or remove it there.');
    expect(html).toContain('we keep your Twitch user ID, login, display name and welcome times');
    expect(html).toContain('deleted if the streamer connects a different Twitch account');
    expect(html).toContain('Disconnecting Twitch does not delete it.');
    expect(html).toContain('The Recent Events feed, Loyalty Points balances and exclusions, welcome messages, companion confirmation records, advanced command uses and raffle wins above are the data we store');
    expect(html).not.toContain('are the only data we store');
  });
});

describe('privacy view — redemption text and confirmation records (#1615, #1621)', () => {
  it('says typed redemption text is kept in Recent Events, even after a welcome is removed', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('a redeemed reward\'s name and any text you typed with it; a refused welcome message\'s text is left out');
    expect(html).toContain('removing or replacing the welcome message does not change that copy');
    expect(html).not.toContain('none of which we store');
  });

  it('lists the companion confirmation record and how long it is kept', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('your Twitch login, the reward, when you redeemed it and whether it was completed or refunded.');
    expect(html).toContain('A companion confirmation record is deleted about 6 hours after the redemption is completed or refunded.');
  });
});

describe('privacy view — viewer records and files that outlive an account (#1636)', () => {
  it('lists advanced command uses, raffle wins and exclusions, how long they are kept, and undeleted files', async () => {
    const html = (await ejs.renderFile(viewPath, { user: null, csrfToken: '' })).replace(/\s+/g, ' ');
    expect(html).toContain('If you use a streamer\'s advanced command in their Twitch chat: your Twitch login');
    expect(html).toContain('If you win Loyalty Points in a raffle in a streamer\'s chat: your Twitch login');
    expect(html).toContain('If they couldn\'t be added, your login and the amount also appear in that streamer\'s Recent Events.');
    expect(html).toContain('a video you added to the public video library or the shared overlay stays there, as do copies');
    expect(html).toContain('other streamers imported from the library.');
    expect(html).toContain('excludes your Twitch account from earning Loyalty Points on a channel: your Twitch login.');
    expect(html).toContain('Records of advanced command uses and raffle wins are kept until the streamer\'s channel is removed');
    expect(html).toContain('A Loyalty Points exclusion is also deleted when the streamer lifts it.');
    expect(html).toContain('Server logs can include Twitch user IDs and names, including a viewer\'s. They are kept for 14 days');
    expect(html).toContain('Your own overlay video files are removed afterwards by a scheduled cleanup, but uploaded alert images and sounds are not deleted automatically');
  });
});

describe('privacy view — charity donations (#1760)', () => {
  it('says what is stored about a donor, who supplies it and how long it is kept', async () => {
    const html = await ejs.renderFile(viewPath, { user: null, csrfToken: '' });
    const text = html.replace(/\s+/g, ' ');
    expect(text).toContain('the name and message you gave with the donation');
    expect(text).toContain('<strong>Tiltify</strong>');
    expect(text).toContain('Charity donation records are kept until the server connects a different campaign.');
    expect(text).toContain('Removing the bot from a server does not delete them');
  });
});
