import { describe, it, expect, vi } from 'vitest';
import { mockLogger } from './test-utils/loggerMock';

// The facade loads every DB module; `shared/config` throws on missing env vars at import time,
// and only `EVENTSUB_TOKEN_SECRET` is read by DB modules other than the (mocked) pool.
vi.mock('./shared/config', () => ({ EVENTSUB_TOKEN_SECRET: 'test' }));
vi.mock('./shared/logger', () => ({ createLogger: mockLogger }));
vi.mock('./db/pool', () => ({ getPool: vi.fn(), closePool: vi.fn() }));

import * as db from './db';
import * as userWrites from './db/userWrites';
import * as guildCommandOverrideWrites from './db/guildCommandOverrideWrites';
import * as guildMemberWrites from './db/guildMemberWrites';
import * as guildWrites from './db/guildWrites';
import { onGuildInfoChanged } from './db/guildInfoEvents';
import * as customCommandWrites from './db/customCommandWrites';
import * as counterWrites from './db/counterWrites';
import * as alertConfigWrites from './db/alertConfigWrites';
import * as sfxWrites from './db/sfxWrites';
import * as loyaltyPointsWrites from './db/loyaltyPointsWrites';
import * as loyaltyPointsExclusionWrites from './db/loyaltyPointsExclusionWrites';
import * as advancedCommandWrites from './db/advancedCommandWrites';
import * as timerCommandWrites from './db/timerCommandWrites';
import * as streamMonitorWrites from './db/streamMonitorWrites';
import * as pushSubscriptionWrites from './db/pushSubscriptionWrites';
import * as sharedOverlayVideoWrites from './db/sharedOverlayVideoWrites';
import * as viewerWelcomeWrites from './db/viewerWelcomeWrites';
import { onPushSubscriptionsChanged } from './db/pushSubscriptionEvents';
import { pingDb } from './db/health';

// The facade must hand out the cache-invalidating wrappers, never the raw DB-module writes of
// the same name — re-exporting e.g. `addCounter` from './db/counters' would silently skip
// invalidation. The wrappers' own behaviour is tested in each `db/*Writes.test.ts`.
describe('db facade', () => {
  it.each([
    ['userWrites', userWrites],
    ['guildCommandOverrideWrites', guildCommandOverrideWrites],
    ['guildMemberWrites', guildMemberWrites],
    ['guildWrites', guildWrites],
    ['customCommandWrites', customCommandWrites],
    ['counterWrites', counterWrites],
    ['alertConfigWrites', alertConfigWrites],
    ['sfxWrites', sfxWrites],
    ['loyaltyPointsWrites', loyaltyPointsWrites],
    ['loyaltyPointsExclusionWrites', loyaltyPointsExclusionWrites],
    ['advancedCommandWrites', advancedCommandWrites],
    ['timerCommandWrites', timerCommandWrites],
    ['streamMonitorWrites', streamMonitorWrites],
    ['pushSubscriptionWrites', pushSubscriptionWrites],
    ['sharedOverlayVideoWrites', sharedOverlayVideoWrites],
    ['viewerWelcomeWrites', viewerWelcomeWrites],
  ])('re-exports every %s wrapper', (_name, writes) => {
    const entries = Object.entries(writes);
    expect(entries.length).toBeGreaterThan(0);
    for (const [exportName, wrapper] of entries) {
      expect(db[exportName as keyof typeof db], exportName).toBe(wrapper);
    }
  });

  it('re-exports onGuildInfoChanged from db/guildInfoEvents', () => {
    expect(db.onGuildInfoChanged).toBe(onGuildInfoChanged);
  });

  it('re-exports onPushSubscriptionsChanged from db/pushSubscriptionEvents', () => {
    expect(db.onPushSubscriptionsChanged).toBe(onPushSubscriptionsChanged);
  });

  it('re-exports pingDb from db/health', () => {
    expect(db.pingDb).toBe(pingDb);
  });
});
