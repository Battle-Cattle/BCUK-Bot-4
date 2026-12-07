import { GLOBAL_COOLDOWN_MS } from '../shared/config';

/** A per-key cooldown gate: `tryClaim` throttles, `forget` drops a key's recorded claim time. */
export interface CooldownGate {
  tryClaim(key: string): boolean;
  /** Returns true if `key` is still inside its cooldown, without claiming it. */
  isCoolingDown(key: string): boolean;
  forget(key: string): void;
}

/**
 * Creates an independent per-key cooldown gate backed by `GLOBAL_COOLDOWN_MS`. Used to
 * throttle the custom-command and counter-trigger chat handlers per guild/channel, mirroring
 * the per-guild cooldown `commandRouter.ts` already applies to SFX triggers — without it, any
 * unprivileged chat member can spam a matching message as fast as they can send it.
 * @param windowMs - Cooldown length in milliseconds; defaults to `GLOBAL_COOLDOWN_MS`.
 * @returns A new gate with its own empty claim-time map.
 */
export function createCooldownGate(windowMs: number = GLOBAL_COOLDOWN_MS): CooldownGate {
  const lastClaimedAt = new Map<string, number>();

  return {
    /**
     * Returns true and records `now` for `key` if it is off cooldown; returns false — leaving
     * the recorded time untouched — if a previous claim for `key` is still within the window.
     * @param key - Throttle scope, e.g. `discord:<guildId>` or a Twitch channel key.
     * @returns True if the claim was granted, false if `key` is still on cooldown.
     */
    tryClaim(key: string): boolean {
      const now = Date.now();
      const last = lastClaimedAt.get(key) ?? 0;
      if (now - last < windowMs) return false;
      lastClaimedAt.set(key, now);
      return true;
    },

    /**
     * Reports whether `key` is still inside its cooldown window, leaving its claim time untouched.
     * @param key - Throttle scope to check.
     * @returns True if a previous claim for `key` is still within the window.
     */
    isCoolingDown(key: string): boolean {
      return Date.now() - (lastClaimedAt.get(key) ?? 0) < windowMs;
    },

    /**
     * Forgets `key`'s recorded claim time. Safe to call for a key with no state (no-op).
     * @param key - Throttle scope whose claim time to drop.
     */
    forget(key: string): void {
      lastClaimedAt.delete(key);
    },
  };
}
