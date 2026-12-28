import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  expectCompanionAcks, isFinalCompanionFailure, recheckCompanionAcks, recordCompanionSuccess, forgetCompanionAcks,
  hasCompanionSuccess,
  registerConnectedCompanionKeys,
} from './companionAckRecipients';

const onAllFailed = vi.fn();
let connected: Set<number>;

beforeEach(() => {
  forgetCompanionAcks('e1');
  onAllFailed.mockClear();
  connected = new Set([1, 2]);
  registerConnectedCompanionKeys((discordId) => (discordId === 'u1' ? connected : new Set()));
  expectCompanionAcks('e1', 'u1', [1, 2], onAllFailed);
});

describe('companion ack recipients', () => {
  it('counts a failure only once every recipient has failed', () => {
    expect(isFinalCompanionFailure('e1', 1, 'a')).toBe(false);
    expect(isFinalCompanionFailure('e1', 1, 'a again')).toBe(false);
    expect(isFinalCompanionFailure('e1', 2, 'b')).toBe(true);
  });

  it('refunds when the last one waited for disconnects after another failed', () => {
    isFinalCompanionFailure('e1', 1, 'a');

    recheckCompanionAcks('other user');
    recheckCompanionAcks('u1');
    expect(onAllFailed).not.toHaveBeenCalled();

    connected.delete(2);
    recheckCompanionAcks('u1');
    recheckCompanionAcks('u1');
    expect(onAllFailed).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('never refunds on a disconnect alone', () => {
    connected.clear();
    recheckCompanionAcks('u1');

    expect(onAllFailed).not.toHaveBeenCalled();
  });

  it('waits again for a companion that dropped and came back before anything failed', () => {
    connected.delete(2);
    recheckCompanionAcks('u1');
    connected.add(2);

    expect(isFinalCompanionFailure('e1', 1, 'a')).toBe(false);
  });

  it('counts a failure at once when the other recipients are disconnected', () => {
    connected.delete(2);

    expect(isFinalCompanionFailure('e1', 1, null)).toBe(true);
  });

  it('lets no failure refund after a success', () => {
    recordCompanionSuccess('e1');
    recordCompanionSuccess('unknown');
    expect([hasCompanionSuccess('e1'), hasCompanionSuccess('unknown')]).toEqual([true, false]);

    expect(isFinalCompanionFailure('e1', 1, null)).toBe(false);
    expect(isFinalCompanionFailure('e1', 2, null)).toBe(false);
  });

  it('remembers a success that follows a disconnect-started refund', () => {
    isFinalCompanionFailure('e1', 1, 'a');
    connected.delete(2);
    recheckCompanionAcks('u1');

    recordCompanionSuccess('e1');

    expect(isFinalCompanionFailure('e1', 1, 'a')).toBe(false);
  });

  it('ignores a failure from a key that was never sent the event', () => {
    expect(isFinalCompanionFailure('e1', 9, 'a')).toBe(false);
    connected.clear();
    recheckCompanionAcks('u1');

    expect(onAllFailed).not.toHaveBeenCalled();
  });

  it('treats an event id the same whatever its case', () => {
    expect(isFinalCompanionFailure('E1', 1, 'a')).toBe(false);
    recordCompanionSuccess('E1');
    expect(isFinalCompanionFailure('e1', 2, 'a')).toBe(false);

    forgetCompanionAcks('E1');
    expect(isFinalCompanionFailure('e1', 2, 'a')).toBe(true);
  });

  it.each([[undefined], [[]]])('tracks nothing for recipients %j, so a failure counts at once', (keyIds) => {
    forgetCompanionAcks('e1');
    expectCompanionAcks('e1', 'u1', keyIds, onAllFailed);

    expect(isFinalCompanionFailure('e1', 1, null)).toBe(true);
  });
});
