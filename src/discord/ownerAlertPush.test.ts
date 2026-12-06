import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../shared/logger', () => ({ createLogger: () => mockLog }));
const sendOwnerPush = vi.hoisted(() => vi.fn());
vi.mock('../push/ownerPushSender', () => ({ sendOwnerPush }));

import { shareAlertText, firstDelivered, discordTimestampsToText, buildPushAlert, sendAlertAsPush } from './ownerAlertPush';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('shareAlertText', () => {
  it('returns a plain string as it is', () => {
    expect(shareAlertText('hello')()).toBe('hello');
  });

  it('builds a function text once however often it is asked for', () => {
    const build = vi.fn(() => 'report');
    const shared = shareAlertText(build);
    expect(shared()).toBe('report');
    expect(shared()).toBe('report');
    expect(build).toHaveBeenCalledOnce();
  });

  it('remembers a throw and rethrows it to every caller without building again', () => {
    const build = vi.fn(() => { throw new Error('boom'); });
    const shared = shareAlertText(build);
    expect(() => shared()).toThrow('boom');
    expect(() => shared()).toThrow('boom');
    expect(build).toHaveBeenCalledOnce();
  });
});

describe('firstDelivered', () => {
  it('resolves true as soon as one channel delivers, without waiting for the other', async () => {
    const never = new Promise<boolean>(() => { /* a channel that is still waiting */ });
    await expect(firstDelivered([never, Promise.resolve(true)])).resolves.toBe(true);
  });

  it('resolves false only once every channel has finished without delivering', async () => {
    let finishSlow!: (delivered: boolean) => void;
    const slow = new Promise<boolean>((resolve) => { finishSlow = resolve; });
    const result = vi.fn();
    void firstDelivered([Promise.resolve(false), slow]).then(result);
    await Promise.resolve();
    await Promise.resolve();
    expect(result).not.toHaveBeenCalled();
    finishSlow(false);
    await vi.waitFor(() => expect(result).toHaveBeenCalledWith(false));
  });

  it('counts a rejected channel as not delivered', async () => {
    await expect(firstDelivered([Promise.reject(new Error('x')), Promise.resolve(true)])).resolves.toBe(true);
    await expect(firstDelivered([Promise.reject(new Error('x')), Promise.resolve(false)])).resolves.toBe(false);
  });

  it('resolves false when there are no channels', async () => {
    await expect(firstDelivered([])).resolves.toBe(false);
  });
});

describe('discordTimestampsToText', () => {
  it('leaves a timestamp outside the range a date can hold as it is, instead of throwing', () => {
    expect(discordTimestampsToText('at <t:999999999999999:f>')).toBe('at <t:999999999999999:f>');
  });

  it('replaces Discord timestamp markup with readable UTC, whatever the style letter', () => {
    expect(discordTimestampsToText('down from <t:1700000000:f> to <t:1700003600>')).toBe('down from 2023-11-14 22:13 UTC to 2023-11-14 23:13 UTC');
    expect(discordTimestampsToText('<t:1700000000:R>')).toBe('2023-11-14 22:13 UTC');
  });

  it('leaves other text alone', () => {
    expect(discordTimestampsToText('🔴 db is down: <not a timestamp>')).toBe('🔴 db is down: <not a timestamp>');
  });
});

describe('buildPushAlert', () => {
  it('groups a component alert under its own tag and topic', () => {
    expect(buildPushAlert('🔴 db is down', 'db')).toEqual({ title: 'BCUK Bot alert', body: '🔴 db is down', tag: 'owner-alert:db', url: '/', component: 'db' });
  });

  it('gives an alert with no component an empty tag, so it never replaces an unrelated one, and no topic', () => {
    const alert = buildPushAlert('hello', undefined);
    expect(alert.tag).toBe('');
    expect(alert).not.toHaveProperty('component');
  });

  it('shows timestamps readably', () => {
    expect(buildPushAlert('since <t:1700000000:f>', undefined).body).toBe('since 2023-11-14 22:13 UTC');
  });
});

describe('sendAlertAsPush', () => {
  /** Runs the alert builder `sendAlertAsPush` hands to the sender, as the sender does just before sending. */
  function builtAlert() {
    const builder = sendOwnerPush.mock.calls[0]![0] as () => unknown;
    return builder();
  }

  it('hands the sender a builder that produces the alert, and returns the sender\'s result', async () => {
    sendOwnerPush.mockResolvedValue(true);
    await expect(sendAlertAsPush(() => 'text', undefined, 'db')).resolves.toBe(true);
    expect(builtAlert()).toMatchObject({ body: 'text', tag: 'owner-alert:db' });
  });

  it('builds nothing and drops the alert when the relevance check says it is stale', async () => {
    sendOwnerPush.mockResolvedValue(false);
    const text = vi.fn(() => 'text');
    await sendAlertAsPush(text, () => false, 'db');
    expect(builtAlert()).toBeNull();
    expect(text).not.toHaveBeenCalled();
  });

  it('never rejects when the sender does', async () => {
    sendOwnerPush.mockRejectedValue(new Error('boom'));
    await expect(sendAlertAsPush(() => 'text', undefined, undefined)).resolves.toBe(false);
    expect(mockLog.error).toHaveBeenCalled();
  });
});
