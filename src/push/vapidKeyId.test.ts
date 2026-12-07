import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { deriveVapidKeyId } from './vapidKeyId';

describe('deriveVapidKeyId', () => {
  it('is the first 16 hex characters of the key SHA-256, so it fits CHAR(16)', () => {
    const id = deriveVapidKeyId('some-public-key');
    expect(id).toBe(createHash('sha256').update('some-public-key').digest('hex').slice(0, 16));
    expect(id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('differs for a different key', () => {
    expect(deriveVapidKeyId('key-a')).not.toBe(deriveVapidKeyId('key-b'));
  });
});
