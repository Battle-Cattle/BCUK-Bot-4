// The live events the bot pushes to the web panel. Kept outside src/web so the layers that raise them can
// name their shape without importing from the panel (#1690).
import type { StreamerEventType } from '../db';

/** A live streamer activity event, pushed to the dashboard's "Recent Events" feed. */
export interface DashboardEvent {
  /**
   * The event's `streamer_event_log` row id, so a page can tell that a live push is an event it already shows from a
   * snapshot (#1177). Additive: absent when the row couldn't be recorded, and pages ignore a payload without one.
   */
  id?: number;
  eventType: StreamerEventType;
  displayName: string;
  detail: string | null;
  occurredAt: string;
}

/** A live price/demand update for one reward, pushed to the Channel Points admin page. */
export interface PricingUpdateEvent {
  rewardId: string;
  cost: number;
  demand: number;
  recordedAt: number;
}
