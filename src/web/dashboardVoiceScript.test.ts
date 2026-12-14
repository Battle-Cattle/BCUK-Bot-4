import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import vm from 'vm';

const scriptPath = path.join(__dirname, '../../public/dashboard-voice.js');

interface FakeResponse {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
}

function response(status: number, body: unknown = {}): FakeResponse {
  return { status, ok: status >= 200 && status < 300, json: () => Promise.resolve(body) };
}

/**
 * Runs public/dashboard-voice.js in a fresh context with a stub dropdown, `fetch` answering
 * from `responses` in order, and a `setTimeout` that records each poll delay without firing.
 */
function runScript(responses: FakeResponse[]) {
  const select = { innerHTML: '', disabled: false, value: '', appendChild: vi.fn() };
  const delays: number[] = [];
  const fetch = vi.fn(() => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected fetch');
    return Promise.resolve(next);
  });
  const context: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => (id === 'voice-channel-select' ? select : null),
      createElement: () => ({}),
    },
    fetch,
    setTimeout: (_fn: unknown, ms: number) => {
      delays.push(ms);
      return delays.length;
    },
    clearTimeout: () => {},
  };
  vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), context);
  const load = context.loadVoiceChannels as () => Promise<void>;
  return { select, delays, fetch, load };
}

describe('public/dashboard-voice.js loadVoiceChannels', () => {
  it('stops polling and says the session expired on a 401', async () => {
    const { select, delays, load } = runScript([response(401)]);
    await load();
    expect(select.innerHTML).toContain('Session expired');
    expect(select.disabled).toBe(true);
    expect(delays).toEqual([]);
  });

  it('backs off after failures in a row, up to once a minute', async () => {
    const { select, delays, load } = runScript(Array.from({ length: 6 }, () => response(429)));
    for (let i = 0; i < 6; i++) await load();
    expect(delays).toEqual([5000, 10000, 20000, 40000, 60000, 60000]);
    expect(select.innerHTML).toContain('Failed to load channels');
  });

  it('backs off on an error body and a network error too, and resets after a successful load', async () => {
    const { delays, fetch, load } = runScript([
      response(200, { ok: false }),
      response(200, { ok: true, channels: [{ id: '1', name: 'General' }] }),
    ]);
    await load();
    await load();
    fetch.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    await load();
    expect(delays).toEqual([5000, 30000, 5000]);
  });
});

/** A fake <option>: markup assigned to it would be parsed by a real one, so it is refused. */
function fakeOption() {
  return {
    value: '', textContent: '', disabled: false,
    set innerHTML(_markup: string) { throw new Error('innerHTML must not be used for channel names'); },
  };
}

/**
 * Runs the script with a dropdown that behaves like a real <select> (its value can only be an option it holds)
 * and a Join/Leave button, with the page globals the script reads (#1427).
 */
function runWithControls(responses: FakeResponse[]) {
  const options: Array<ReturnType<typeof fakeOption>> = [];
  let value = '';
  const markup: string[] = [];
  const select = {
    disabled: false,
    set innerHTML(v: string) { markup.push(v); options.length = 0; value = ''; },
    get innerHTML() { return markup.at(-1) ?? ''; },
    appendChild: (o: ReturnType<typeof fakeOption>) => { options.push(o); if (options.length === 1) value = o.value; },
    get value() { return value; },
    set value(v: string) { value = options.some((o) => o.value === v) ? v : ''; },
  };
  let onClick: (() => Promise<void>) | undefined;
  const button = {
    textContent: 'Join Voice', disabled: false,
    addEventListener: (_type: string, fn: () => Promise<void>) => { onClick = fn; },
  };
  const timers: Array<() => void> = [];
  const fetch = vi.fn((_url: string, _init?: { body?: string }) => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected fetch');
    return Promise.resolve(next);
  });
  const fetchStatus = vi.fn(() => Promise.resolve());
  const context: Record<string, unknown> = {
    document: {
      getElementById: (id: string) => (id === 'voice-channel-select' ? select : id === 'btn-rejoin-voice' ? button : null),
      createElement: fakeOption,
    },
    fetch, fetchStatus, csrfToken: 'tok-1',
    setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  };
  vm.runInNewContext(fs.readFileSync(scriptPath, 'utf8'), context);
  return {
    select, options, markup, button, fetch, fetchStatus, timers,
    load: context.loadVoiceChannels as () => Promise<void>,
    click: () => {
      if (!onClick) throw new Error('the script registered no click handler');
      return onClick();
    },
  };
}

const CHANNELS: [{ id: string; name: string }, { id: string; name: string }] = [{ id: '1', name: 'General' }, { id: '2', name: 'Games' }];

/** The URL and parsed JSON body of the n-th fetch call, failing the test when there is no such call or body. */
function requestOf(fetch: { mock: { calls: Array<[string, { body?: string }?]> } }, n: number): { url: string; body: unknown } {
  const call = fetch.mock.calls[n];
  const raw = call?.[1]?.body;
  if (!call || raw === undefined) throw new Error(`fetch call ${n} has no request body`);
  return { url: call[0], body: JSON.parse(raw) as unknown };
}

describe('public/dashboard-voice.js channel names and selection (#1427)', () => {
  it('writes hostile channel names as text, never as markup', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const s = runWithControls([response(200, { ok: true, channels: [{ id: '9', name: hostile }] })]);
    await s.load();
    expect(s.options.map((o) => o.textContent)).toEqual([hostile]);
    expect(s.markup.join('')).not.toContain('<img');
  });

  it('keeps the previous selection when it is still listed, else the bot\'s channel, else the default', async () => {
    const s = runWithControls([
      response(200, { ok: true, channels: CHANNELS, currentChannelId: '1' }),
      response(200, { ok: true, channels: CHANNELS, currentChannelId: '1' }),
      response(200, { ok: true, channels: [{ id: '3', name: 'New' }, CHANNELS[1]], currentChannelId: '3', defaultChannelId: '2' }),
      response(200, { ok: true, channels: [{ id: '4', name: 'Other' }, CHANNELS[1]], defaultChannelId: '2' }),
    ]);
    await s.load();
    expect(s.select.value).toBe('1'); // first load: the bot's own channel
    s.select.value = '2'; // the user picks another
    await s.load();
    expect(s.select.value).toBe('2'); // the pick survives a refresh
    await s.load();
    expect(s.select.value).toBe('2'); // still listed, so still chosen over the bot's channel
    s.select.value = '3';
    await s.load();
    expect(s.select.value).toBe('2'); // '3' vanished and there is no current channel: the default
  });
});

describe('public/dashboard-voice.js Join/Leave button (#1427)', () => {
  it('joins the selected channel with the CSRF token, refreshes, and becomes Leave Voice', async () => {
    const s = runWithControls([response(200, { ok: true, channels: CHANNELS }), response(200), response(200, { ok: true, channels: CHANNELS })]);
    await s.load();
    s.select.value = '2';
    await s.click();
    expect(requestOf(s.fetch, 1)).toEqual({ url: '/api/voice/join', body: { _csrf: 'tok-1', channelId: '2' } });
    expect(s.fetchStatus).toHaveBeenCalledTimes(1);
    expect(s.button.textContent).toBe('Leave Voice');
    expect(s.button.disabled).toBe(false);
  });

  it('leaves without a channel id and goes back to Join Voice', async () => {
    const s = runWithControls([response(200), response(200, { ok: true, channels: CHANNELS })]);
    s.button.textContent = 'Leave Voice';
    await s.click();
    expect(requestOf(s.fetch, 0)).toEqual({ url: '/api/voice/leave', body: { _csrf: 'tok-1' } });
    expect(s.button.textContent).toBe('Join Voice');
  });

  it.each([
    ['a failed answer', 'Join Voice', response(500)],
    ['a network error', 'Leave Voice', null],
  ])('shows Failed on %s, then restores the label and re-enables the button', async (_label, startLabel, answer) => {
    const s = runWithControls(answer ? [answer] : []);
    if (!answer) s.fetch.mockImplementationOnce(() => Promise.reject(new Error('offline')));
    s.button.textContent = startLabel;
    await s.click();
    expect(s.button.textContent).toBe('Failed');
    expect(s.button.disabled).toBe(false);
    expect(s.fetchStatus).not.toHaveBeenCalled();
    const revert = s.timers.at(-1);
    if (!revert) throw new Error('no revert timer was set');
    revert();
    expect(s.button.textContent).toBe(startLabel);
  });
});
