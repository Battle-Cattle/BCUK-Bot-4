import { describe, it, expect } from 'vitest';
import { consumeWebauthnChallenge, saveWebauthnChallenge } from './webauthnChallenges';

// consumeWebauthnChallenge against a real MySQL (npm run test:db): a challenge is single-use,
// unexpired and bound to the ceremony it was issued for.

describe('consumeWebauthnChallenge (real MySQL)', () => {
  it('consumes a challenge once', async () => {
    await saveWebauthnChallenge('challenge-1', 'login', 60);

    expect(await consumeWebauthnChallenge('challenge-1', 'login')).toBe(true);
    expect(await consumeWebauthnChallenge('challenge-1', 'login')).toBe(false);
  });

  it('lets only one of two concurrent verifications consume it', async () => {
    await saveWebauthnChallenge('challenge-1', 'login', 60);

    const results = await Promise.all([
      consumeWebauthnChallenge('challenge-1', 'login'),
      consumeWebauthnChallenge('challenge-1', 'login'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('refuses an expired challenge', async () => {
    // A negative lifetime stores a challenge that has already expired.
    await saveWebauthnChallenge('challenge-1', 'login', -1);

    expect(await consumeWebauthnChallenge('challenge-1', 'login')).toBe(false);
  });

  it('refuses a challenge issued for the other ceremony, without spending it', async () => {
    await saveWebauthnChallenge('challenge-1', 'register', 60);

    expect(await consumeWebauthnChallenge('challenge-1', 'login')).toBe(false);
    expect(await consumeWebauthnChallenge('challenge-1', 'register')).toBe(true);
  });
});
