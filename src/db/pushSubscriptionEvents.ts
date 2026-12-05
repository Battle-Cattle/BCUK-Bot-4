// A tiny registry telling interested code (the push sender's subscription cache) that the stored push subscriptions
// may have changed. The `pushSubscriptionWrites.ts` wrappers fire it after a successful write; the raw DB module
// knows nothing about it (see src/db/CLAUDE.md).
import { createLogger } from '../shared/logger';

const log = createLogger('DB');

/** Called after any write that may have changed the stored push subscriptions. */
export type PushSubscriptionListener = () => void;

const listeners = new Set<PushSubscriptionListener>();

/**
 * Registers a listener for push-subscription changes. Listeners run synchronously, in registration order, after the write committed.
 * @param listener - Must not return a promise: start async work with `void` and catch its own errors.
 * @returns A function that removes the listener again.
 */
export function onPushSubscriptionsChanged(listener: PushSubscriptionListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Tells every listener the stored push subscriptions may have changed. A listener that throws is logged and never
 * stops the others, or rejects the write that already committed.
 */
export function notifyPushSubscriptionsChanged(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch (err) {
      log.error('A push-subscription change listener threw:', err);
    }
  }
}
