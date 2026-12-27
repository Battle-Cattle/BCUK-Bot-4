import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  expectCompanionAcks, isFinalCompanionFailure, dropDisconnectedRecipients, forgetCompanionAcks,
} from './companionAckRecipients';

const onAllFailed = vi.fn();

beforeEach(() => {
  forgetCompanionAcks('e1');
  onAllFailed.mockClear();
});

describe('companion ack recipients', () => {
  it('counts a failure only once every recipient has failed', () => {
    expectCompanionAcks('e1', 'u1', [1, 2], onAllFailed);

    expect(isFinalCompanionFailure('e1', 1, 'a')).toBe(false);
    expect(isFinalCompanionFailure('e1', 1, 'a again')).toBe(false);
    expect(isFinalCompanionFailure('e1', 2, 'b')).toBe(true);
  });

  it('refunds when the last one waiting disconnects after another failed', () => {
    expectCompanionAcks('e1', 'u1', [1, 2], onAllFailed);
    isFinalCompanionFailure('e1', 1, 'a');

    dropDisconnectedRecipients('other user', new Set());
    dropDisconnectedRecipients('u1', new Set([2]));
    expect(onAllFailed).not.toHaveBeenCalled();

    dropDisconnectedRecipients('u1', new Set());
    dropDisconnectedRecipients('u1', new Set());
    expect(onAllFailed).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('never refunds on a disconnect alone, but lets a later failure from the rest count', () => {
    expectCompanionAcks('e1', 'u1', [1, 2], onAllFailed);

    dropDisconnectedRecipients('u1', new Set([2]));
    expect(isFinalCompanionFailure('e1', 2, null)).toBe(true);

    expectCompanionAcks('e1', 'u1', [1], onAllFailed);
    dropDisconnectedRecipients('u1', new Set());
    expect(onAllFailed).not.toHaveBeenCalled();
  });

  it.each([[undefined], [[]]])('tracks nothing for recipients %j, so a failure counts at once', (keyIds) => {
    expectCompanionAcks('e1', 'u1', keyIds, onAllFailed);

    expect(isFinalCompanionFailure('e1', 1, null)).toBe(true);
  });
});
