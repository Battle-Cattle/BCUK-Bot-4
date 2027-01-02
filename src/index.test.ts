import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockLogger } from './test-utils/loggerMock';
import { waitFor } from './test-utils/waitFor';

// All vi.mock calls are hoisted before imports. After vi.resetModules() in beforeEach,
// re-importing any of these modules will re-run the factory and give fresh vi.fn() instances.

vi.mock('mediaplex', () => ({}));
vi.mock('./db', () => ({
  getPool: vi.fn(() => ({
    getConnection: vi.fn().mockResolvedValue({
      ping: vi.fn().mockResolvedValue(undefined),
      release: vi.fn(),
    }),
  })),
  closePool: vi.fn().mockResolvedValue(undefined),
  pingDb: vi.fn().mockResolvedValue(true),
  runMigrations: vi.fn().mockResolvedValue(undefined),
  reencryptStoredTokens: vi.fn().mockResolvedValue({ reencrypted: 0, unreadable: 0, pending: 0 }),
}));
vi.mock('./shared/healthStore', () => ({
  recordDbPing: vi.fn(),
}));
vi.mock('./push/ownerPushSender', () => ({
  stopOwnerPushDatabaseUse: vi.fn(),
}));
vi.mock('./discord/ownerAlerts', () => ({
  registerOwnerAlertRuntime: vi.fn(),
  announceShutdown: vi.fn().mockResolvedValue(undefined),
  announceStartup: vi.fn().mockResolvedValue(undefined),
  sendOwnerAlert: vi.fn().mockResolvedValue(true),
}));
vi.mock('./discord/ownerAlertWatcher', () => ({
  primeOwnerAlertBaseline: vi.fn(),
  startOwnerAlertWatcher: vi.fn(),
  stopOwnerAlertWatcher: vi.fn(),
}));
vi.mock('./discord/discordBot', () => ({
  startDiscordBot: vi.fn(),
  stopDiscordBot: vi.fn(),
  waitForDiscordReady: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./discord/discordClientStore', () => ({
  getDiscordClient: vi.fn(),
  setDiscordClient: vi.fn(),
}));
vi.mock('./discord/guildRegistry', () => ({
  reloadGuildRegistry: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./twitch/twitchBot', () => ({
  startTwitchBot: vi.fn().mockResolvedValue(undefined),
  stopTwitchBot: vi.fn().mockResolvedValue(undefined),
  sayInChannel: vi.fn(),
}));
vi.mock('./twitch/twitchChannelMembership', () => ({
  getActiveChannels: vi.fn(),
  getActiveChannelUserIds: vi.fn(),
  setChannelJoinedHook: vi.fn(),
}));
vi.mock('./twitch/twitchChannelReconciliationPoll', () => ({
  startChannelReconciliationPoll: vi.fn(),
  stopChannelReconciliationPoll: vi.fn(),
}));
vi.mock('./twitch/monitor/twitchMonitor', () => ({
  startTwitchMonitor: vi.fn().mockResolvedValue(undefined),
  stopTwitchMonitor: vi.fn().mockResolvedValue(undefined),
  getMultiTwitchDataForChannel: vi.fn(),
}));
vi.mock('./twitch/eventsub/twitchEventSub', () => ({
  startEventSub: vi.fn(),
  stopEventSub: vi.fn(),
  reloadEventSubSubscriptions: vi.fn(),
}));
vi.mock('./twitch/eventsub/twitchEventSubReconciliation', () => ({
  startEventSubReconciliation: vi.fn(),
  stopEventSubReconciliation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./twitch/twitchApi', () => ({ abortTwitchReads: vi.fn() }));
vi.mock('./twitch/twitchScopeBackfill', () => ({ backfillStreamerScopes: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./web/server', () => ({ startWebPanel: vi.fn(), stopWebPanel: vi.fn() }));
vi.mock('./web/routes/overlayVideoTranscode', () => ({ stopWebmTranscodes: vi.fn() }));
vi.mock('./web/routes/overlayOrphanSweep', () => ({ startOverlayOrphanSweep: vi.fn(), stopOverlayOrphanSweep: vi.fn() }));
vi.mock('./web/apiKeyMaintenance', () => ({ startApiKeyMaintenance: vi.fn(), stopApiKeyMaintenance: vi.fn() }));
vi.mock('./audio/audioPlayer', () => ({ disconnect: vi.fn() }));
vi.mock('./web/rateLimitedPaths', () => ({ flushRateLimitedPaths: vi.fn().mockResolvedValue(undefined) }));
vi.mock('./commands/customCommandHandler', () => ({ registerTwitchChatRuntime: vi.fn() }));
vi.mock('./commands/counterHandler', () => ({ registerCounterTwitchRuntime: vi.fn() }));
vi.mock('./commands/pointsHandler', () => ({ registerPointsTwitchRuntime: vi.fn() }));
vi.mock('./commands/gambleHandler', () => ({ registerGambleTwitchRuntime: vi.fn() }));
vi.mock('./commands/raffle/raffleHandler', () => ({ registerRaffleTwitchRuntime: vi.fn(), stopAllRaffles: vi.fn() }));
vi.mock('./commands/multiCommandHandler', () => ({ registerMultiTwitchRuntime: vi.fn() }));
vi.mock('./commands/shoutoutHandler', () => ({ registerShoutoutRuntime: vi.fn() }));
vi.mock('./commands/countdownHandler', () => ({ registerCountdownTwitchRuntime: vi.fn() }));
vi.mock('./commands/followageHandler', () => ({ registerFollowageRuntime: vi.fn() }));
vi.mock('./commands/clipRun', () => ({ registerClipRuntime: vi.fn() }));
vi.mock('./twitch/welcome/welcomeOnFirstMessage', () => ({ registerWelcomeTwitchRuntime: vi.fn() }));
vi.mock('./commands/advancedCommands/advancedCommandRuntime', () => ({ registerAdvancedCommandRuntime: vi.fn() }));
vi.mock('./commands/advancedCommands/advancedCommandRefunds', () => ({
  sweepPendingAdvancedCommandUsage: vi.fn().mockResolvedValue(0),
}));
vi.mock('./twitch/eventsub/twitchEventSubRedemptionAcks', () => ({
  sweepPendingRedemptionAcks: vi.fn().mockResolvedValue(0),
}));
vi.mock('./twitch/eventsub/twitchEventSubRuntime', () => ({
  registerEventSubOverlayRuntime: vi.fn(),
  registerEventSubTwitchRuntime: vi.fn(),
  registerEventSubCompanionRuntime: vi.fn(),
  registerEventSubAlertRuntime: vi.fn(),
  registerEventSubDashboardRuntime: vi.fn(),
  registerEventSubReloadRuntime: vi.fn(),
}));
vi.mock('./web/routes/overlaySource', () => ({ pushOverlayEvent: vi.fn() }));
vi.mock('./web/routes/companionEvents', () => ({ pushCompanionEvent: vi.fn(), hasCompanionConnection: vi.fn() }));
vi.mock('./web/routes/alertsOverlaySource', () => ({ pushAlertEvent: vi.fn() }));
vi.mock('./web/routes/channelPointsEvents', () => ({ pushPricingUpdate: vi.fn() }));
vi.mock('./web/routes/dashboardEvents', () => ({ pushDashboardEvent: vi.fn() }));
vi.mock('./commands/counterScheduler', () => ({
  startCounterScheduler: vi.fn(),
  stopCounterScheduler: vi.fn(),
}));
vi.mock('./twitch/pricing/rewardPricingScheduler', () => ({
  startRewardPricingScheduler: vi.fn(),
  stopRewardPricingScheduler: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./twitch/rewardOfflinePause', () => ({
  startRewardOfflinePause: vi.fn(),
  stopRewardOfflinePause: vi.fn(),
}));
vi.mock('./charity/donationPoll', () => ({
  startDonationPoll: vi.fn(),
  stopDonationPoll: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('./shared/debugLogging', () => ({
  restoreDebugLogging: vi.fn().mockResolvedValue(null),
  startDebugLogPruning: vi.fn(),
  stopDebugLogPruning: vi.fn(),
}));
vi.mock('./shared/eventLoopMonitor', () => ({
  startEventLoopMonitor: vi.fn(),
  stopEventLoopMonitor: vi.fn(),
}));
vi.mock('./shared/diskSpaceMonitor', () => ({
  startDiskSpaceMonitor: vi.fn(),
  stopDiskSpaceMonitor: vi.fn(),
}));
vi.mock('./shared/uploadFolderPermissions', () => ({
  checkUploadFolderPermissions: vi.fn().mockResolvedValue([]),
}));
vi.mock('./twitch/pricing/rewardPricingService', () => ({
  registerRewardPricingRuntime: vi.fn(),
}));
// Captures the 'Bot'-named logger instance each createLogger('Bot') call produces, so tests can
// assert on log.error calls in addition to process.exit — mockLogger() returns a fresh vi.fn()
// set per call, so the instance used inside index.ts isn't otherwise reachable from the test.
let lastBotLogger: ReturnType<typeof mockLogger> | undefined;
vi.mock('./shared/logger', () => ({
  createLogger: (name: string) => {
    const logger = mockLogger();
    if (name === 'Bot') lastBotLogger = logger;
    return logger;
  },
  flushLogs: vi.fn().mockResolvedValue(undefined),
}));

let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  // vi.mock() creates one shared mock instance per factory; resetModules clears the
  // module cache but does not reset call counts. clearAllMocks() resets counts to 0
  // so failure-path assertions on mocks like startDiscordBot start from a clean slate.
  vi.clearAllMocks();
  // Each import('./index.js') registers fresh SIGINT/SIGTERM/unhandledRejection/
  // uncaughtException listeners on the real process object; resetModules doesn't
  // remove the old ones. Clear them so a test that emits a signal or error only
  // triggers its own run's handler.
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('unhandledRejection');
  process.removeAllListeners('uncaughtException');
  // Throw on the first call so main() stops executing after a catch block calls
  // process.exit(1). Revert to a no-op on subsequent calls so the outer
  // main().catch() path — which also calls process.exit(1) after the inner throw
  // propagates out — doesn't produce an unhandled rejection.
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
    exitSpy.mockImplementation((() => {}) as never);
    throw new Error('process.exit');
  }) as never);
});

afterEach(() => {
  exitSpy.mockRestore();
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  process.removeAllListeners('unhandledRejection');
  process.removeAllListeners('uncaughtException');
});

/** Imports index.ts (which fires main() immediately) and waits for it to settle. */
async function runMain(): Promise<void> {
  await import('./index.js');
  await new Promise<void>((resolve) => setImmediate(resolve));
}

// ─── Startup preload contract ─────────────────────────────────────────────────

describe('startup — guild registry preload', () => {
  it('calls reloadGuildRegistry before startDiscordBot on a clean startup', async () => {
    const { reloadGuildRegistry } = await import('./discord/guildRegistry.js');
    const { startDiscordBot } = await import('./discord/discordBot.js');

    await runMain();

    expect(vi.mocked(reloadGuildRegistry)).toHaveBeenCalledOnce();
    expect(vi.mocked(startDiscordBot)).toHaveBeenCalledOnce();

    const [registryCallOrder] = vi.mocked(reloadGuildRegistry).mock.invocationCallOrder;
    const [botCallOrder] = vi.mocked(startDiscordBot).mock.invocationCallOrder;
    expect(registryCallOrder).toBeLessThan(botCallOrder!);
  });

  it('registers the companion event runtime with pushCompanionEvent on a clean startup', async () => {
    const { registerEventSubCompanionRuntime } = await import('./twitch/eventsub/twitchEventSubRuntime.js');
    const { pushCompanionEvent, hasCompanionConnection } = await import('./web/routes/companionEvents.js');

    await runMain();

    expect(vi.mocked(registerEventSubCompanionRuntime)).toHaveBeenCalledWith({ pushCompanionEvent, hasCompanionConnection });
  });

  it('registers the alerts overlay runtime with pushAlertEvent on a clean startup', async () => {
    const { registerEventSubAlertRuntime } = await import('./twitch/eventsub/twitchEventSubRuntime.js');
    const { pushAlertEvent } = await import('./web/routes/alertsOverlaySource.js');

    await runMain();

    expect(vi.mocked(registerEventSubAlertRuntime)).toHaveBeenCalledWith({ pushAlertEvent });
  });

  it('wires the welcome runtime to the Twitch chat send', async () => {
    const { registerWelcomeTwitchRuntime } = await import('./twitch/welcome/welcomeOnFirstMessage.js');
    const { sayInChannel } = await import('./twitch/twitchBot.js');
    await runMain();
    expect(vi.mocked(registerWelcomeTwitchRuntime)).toHaveBeenCalledWith({ send: sayInChannel });
  });

  it('registers the reward pricing runtime with pushPricingUpdate on a clean startup', async () => {
    const { registerRewardPricingRuntime } = await import('./twitch/pricing/rewardPricingService.js');
    const { pushPricingUpdate } = await import('./web/routes/channelPointsEvents.js');

    await runMain();

    expect(vi.mocked(registerRewardPricingRuntime)).toHaveBeenCalledWith({ pushPricingUpdate });
  });

  it('registers the dashboard events runtime with pushDashboardEvent on a clean startup', async () => {
    const { registerEventSubDashboardRuntime } = await import('./twitch/eventsub/twitchEventSubRuntime.js');
    const { pushDashboardEvent } = await import('./web/routes/dashboardEvents.js');

    await runMain();

    expect(vi.mocked(registerEventSubDashboardRuntime)).toHaveBeenCalledWith({ pushDashboardEvent });
  });

  it('registers the EventSub reload runtime with reloadEventSubSubscriptions on a clean startup', async () => {
    const { registerEventSubReloadRuntime } = await import('./twitch/eventsub/twitchEventSubRuntime.js');
    const { reloadEventSubSubscriptions } = await import('./twitch/eventsub/twitchEventSub.js');

    await runMain();

    expect(vi.mocked(registerEventSubReloadRuntime)).toHaveBeenCalledWith({ triggerReload: reloadEventSubSubscriptions });
  });

  it('calls process.exit(1) and does not start the bot when reloadGuildRegistry rejects', async () => {
    const { reloadGuildRegistry } = await import('./discord/guildRegistry.js');
    const { startDiscordBot } = await import('./discord/discordBot.js');
    vi.mocked(reloadGuildRegistry).mockRejectedValueOnce(new Error('DB unavailable'));

    await runMain();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(vi.mocked(startDiscordBot)).not.toHaveBeenCalled();
  });

  it('records the startup DB ping and registers/primes/starts the owner-alert runtime, in order, on a clean startup', async () => {
    const { recordDbPing } = await import('./shared/healthStore.js');
    const { registerOwnerAlertRuntime } = await import('./discord/ownerAlerts.js');
    const { primeOwnerAlertBaseline, startOwnerAlertWatcher } = await import('./discord/ownerAlertWatcher.js');

    await runMain();

    expect(vi.mocked(recordDbPing)).toHaveBeenCalledWith(true);
    expect(vi.mocked(registerOwnerAlertRuntime)).toHaveBeenCalledWith({ send: expect.any(Function), waitUntilReady: expect.any(Function) });
    expect(vi.mocked(primeOwnerAlertBaseline)).toHaveBeenCalledOnce();
    expect(vi.mocked(startOwnerAlertWatcher)).toHaveBeenCalledOnce();
    // primeOwnerAlertBaseline must run before the watcher starts listening — otherwise its
    // first health-changed notification compares against an empty baseline (see
    // ownerAlertWatcher.ts's primeOwnerAlertBaseline JSDoc for why that causes false "down" alerts).
    expect(vi.mocked(primeOwnerAlertBaseline).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(startOwnerAlertWatcher).mock.invocationCallOrder[0]!);
  });

  it('registers the advanced command runtime and sweeps pending uses before Twitch chat starts', async () => {
    const { registerAdvancedCommandRuntime } = await import('./commands/advancedCommands/advancedCommandRuntime.js');
    const { sweepPendingAdvancedCommandUsage } = await import('./commands/advancedCommands/advancedCommandRefunds.js');
    const { hasCompanionConnection } = await import('./web/routes/companionEvents.js');
    const { startTwitchBot } = await import('./twitch/twitchBot.js');

    await runMain();

    expect(vi.mocked(registerAdvancedCommandRuntime)).toHaveBeenCalledWith({ send: expect.any(Function), hasCompanionConnection });
    expect(vi.mocked(sweepPendingAdvancedCommandUsage)).toHaveBeenCalledOnce();
    expect(vi.mocked(sweepPendingAdvancedCommandUsage).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(startTwitchBot).mock.invocationCallOrder[0]!);
  });

  it('logs and carries on when the pending advanced command sweep fails', async () => {
    const { sweepPendingAdvancedCommandUsage } = await import('./commands/advancedCommands/advancedCommandRefunds.js');
    const { startTwitchBot } = await import('./twitch/twitchBot.js');
    vi.mocked(sweepPendingAdvancedCommandUsage).mockRejectedValueOnce(new Error('DB down'));

    await runMain();

    expect(vi.mocked(startTwitchBot)).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('sweeps redemptions pending companion confirmation before EventSub starts', async () => {
    const { sweepPendingRedemptionAcks } = await import('./twitch/eventsub/twitchEventSubRedemptionAcks.js');
    const { startEventSub } = await import('./twitch/eventsub/twitchEventSub.js');

    await runMain();
    expect(vi.mocked(sweepPendingRedemptionAcks)).toHaveBeenCalledOnce();
    expect(vi.mocked(sweepPendingRedemptionAcks).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(startEventSub).mock.invocationCallOrder[0]!);
  });

  it('logs and carries on when the pending redemption confirmation sweep fails', async () => {
    const { sweepPendingRedemptionAcks } = await import('./twitch/eventsub/twitchEventSubRedemptionAcks.js');
    const { startEventSub } = await import('./twitch/eventsub/twitchEventSub.js');
    vi.mocked(sweepPendingRedemptionAcks).mockRejectedValueOnce(new Error('DB down'));

    await runMain();

    expect(vi.mocked(startEventSub)).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('runs the schema migrations after the DB ping and before loading the guild registry', async () => {
    const db = await import('./db.js');
    const { recordDbPing } = await import('./shared/healthStore.js');
    const { reloadGuildRegistry } = await import('./discord/guildRegistry.js');

    await runMain();

    expect(vi.mocked(db.runMigrations)).toHaveBeenCalledOnce();
    expect(vi.mocked(recordDbPing).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(db.runMigrations).mock.invocationCallOrder[0]!);
    expect(vi.mocked(db.runMigrations).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(reloadGuildRegistry).mock.invocationCallOrder[0]!);
  });

  it('re-encrypts stored tokens after the migrations and before loading the guild registry', async () => {
    const db = await import('./db.js');
    const { reloadGuildRegistry } = await import('./discord/guildRegistry.js');

    await runMain();

    expect(vi.mocked(db.reencryptStoredTokens)).toHaveBeenCalledOnce();
    expect(vi.mocked(db.runMigrations).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(db.reencryptStoredTokens).mock.invocationCallOrder[0]!);
    expect(vi.mocked(db.reencryptStoredTokens).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(reloadGuildRegistry).mock.invocationCallOrder[0]!);
  });

  it('keeps starting when re-encrypting stored tokens fails', async () => {
    const db = await import('./db.js');
    const { startDiscordBot } = await import('./discord/discordBot.js');
    const failure = new Error('DB hiccup');
    vi.mocked(db.reencryptStoredTokens).mockRejectedValueOnce(failure);

    await runMain();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(lastBotLogger!.warn).toHaveBeenCalledWith(
      'Re-encrypting stored tokens under the active key failed; will retry on the next start:',
      failure,
    );
    expect(vi.mocked(startDiscordBot)).toHaveBeenCalledOnce();
  });

  it('calls process.exit(1) and does not start the bot when a migration fails', async () => {
    const db = await import('./db.js');
    const { startDiscordBot } = await import('./discord/discordBot.js');
    vi.mocked(db.runMigrations).mockRejectedValueOnce(new Error('Migration 0002_x failed: syntax error'));

    await runMain();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(vi.mocked(startDiscordBot)).not.toHaveBeenCalled();
  });

  it('flushes the log files before exiting on a startup failure', async () => {
    const db = await import('./db.js');
    const { flushLogs } = await import('./shared/logger.js');
    vi.mocked(db.runMigrations).mockRejectedValueOnce(new Error('Migration 0002_x failed: syntax error'));

    await runMain();

    expect(lastBotLogger?.error).toHaveBeenCalledWith('Database migration failed:', expect.any(Error));
    expect(vi.mocked(flushLogs).mock.invocationCallOrder[0]).toBeLessThan(exitSpy.mock.invocationCallOrder[0]!);
  });

  it('calls process.exit(1) and does not start the bot when the DB connection ping fails', async () => {
    const db = await import('./db.js');
    const { startDiscordBot } = await import('./discord/discordBot.js');
    vi.mocked(db.getPool).mockReturnValueOnce({
      getConnection: vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    } as any);

    await runMain();

    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(vi.mocked(startDiscordBot)).not.toHaveBeenCalled();
  });
});

// ─── Reward pricing scheduler startup/shutdown ────────────────────────────────

describe('startup — reward pricing scheduler', () => {
  it('starts the scheduler and continues startup through to startEventSub on a clean run', async () => {
    const { startOverlayOrphanSweep } = await import('./web/routes/overlayOrphanSweep.js');
    const { startRewardPricingScheduler } = await import('./twitch/pricing/rewardPricingScheduler.js');
    const { startRewardOfflinePause } = await import('./twitch/rewardOfflinePause.js');
    const { startDonationPoll } = await import('./charity/donationPoll.js');
    const { startEventSub } = await import('./twitch/eventsub/twitchEventSub.js');
    const { startEventSubReconciliation } = await import('./twitch/eventsub/twitchEventSubReconciliation.js');
    const { startChannelReconciliationPoll } = await import('./twitch/twitchChannelReconciliationPoll.js');
    const { startEventLoopMonitor } = await import('./shared/eventLoopMonitor.js');
    const { startDiskSpaceMonitor } = await import('./shared/diskSpaceMonitor.js');
    const { checkUploadFolderPermissions } = await import('./shared/uploadFolderPermissions.js');
    const { sendOwnerAlert } = await import('./discord/ownerAlerts.js');
    const { restoreDebugLogging, startDebugLogPruning } = await import('./shared/debugLogging.js');

    await runMain();

    expect(vi.mocked(restoreDebugLogging)).toHaveBeenCalledOnce();
    expect(vi.mocked(startDebugLogPruning)).toHaveBeenCalledOnce();
    expect(vi.mocked(startOverlayOrphanSweep)).toHaveBeenCalledOnce();
    const { startApiKeyMaintenance } = await import('./web/apiKeyMaintenance.js');
    expect(vi.mocked(startApiKeyMaintenance)).toHaveBeenCalledOnce();
    expect(vi.mocked(startRewardPricingScheduler)).toHaveBeenCalledOnce();
    expect(vi.mocked(startRewardOfflinePause)).toHaveBeenCalledOnce();
    expect(vi.mocked(startDonationPoll)).toHaveBeenCalledOnce();
    expect(vi.mocked(startEventLoopMonitor)).toHaveBeenCalledOnce();
    expect(vi.mocked(startDiskSpaceMonitor)).toHaveBeenCalledOnce();
    expect(vi.mocked(checkUploadFolderPermissions)).toHaveBeenCalledExactlyOnceWith(vi.mocked(sendOwnerAlert));
    expect(vi.mocked(startEventSub)).toHaveBeenCalledOnce();
    expect(vi.mocked(startEventSubReconciliation)).toHaveBeenCalledOnce();
    expect(vi.mocked(startChannelReconciliationPoll)).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('starts the token scope backfill without waiting for it, and only logs when it fails', async () => {
    const { backfillStreamerScopes } = await import('./twitch/twitchScopeBackfill.js');
    const failure = new Error('Twitch down');
    vi.mocked(backfillStreamerScopes).mockRejectedValueOnce(failure);

    await runMain();
    await waitFor(() => expect(lastBotLogger!.error).toHaveBeenCalledWith('Twitch scope backfill failed:', failure));

    expect(vi.mocked(backfillStreamerScopes)).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('starts the web panel before the channel reconciliation poll, matching the documented startup sequence', async () => {
    const { startWebPanel } = await import('./web/server.js');
    const { startChannelReconciliationPoll } = await import('./twitch/twitchChannelReconciliationPoll.js');

    await runMain();

    expect(vi.mocked(startWebPanel)).toHaveBeenCalledOnce();
    expect(vi.mocked(startChannelReconciliationPoll)).toHaveBeenCalledOnce();

    const [webPanelCallOrder] = vi.mocked(startWebPanel).mock.invocationCallOrder;
    const [reconciliationCallOrder] = vi.mocked(startChannelReconciliationPoll).mock.invocationCallOrder;
    expect(webPanelCallOrder).toBeLessThan(reconciliationCallOrder!);
  });

  it('logs and still starts the web panel and schedulers when startTwitchBot rejects', async () => {
    const { startTwitchBot } = await import('./twitch/twitchBot.js');
    const { startWebPanel } = await import('./web/server.js');
    const { startEventSub } = await import('./twitch/eventsub/twitchEventSub.js');
    const { announceStartup } = await import('./discord/ownerAlerts.js');
    const err = new Error('Twitch chat authentication failed: invalid token');
    vi.mocked(startTwitchBot).mockRejectedValueOnce(err);

    await runMain();

    expect(exitSpy).not.toHaveBeenCalled();
    expect(lastBotLogger!.error).toHaveBeenCalledWith('Twitch bot failed to start — continuing without Twitch chat:', err);
    expect(vi.mocked(startWebPanel)).toHaveBeenCalledOnce();
    expect(vi.mocked(startEventSub)).toHaveBeenCalledOnce();
    expect(vi.mocked(announceStartup)).toHaveBeenCalledOnce();
  });

  it('logs and exits(1) without starting the schedulers when the web panel fails to listen', async () => {
    const { startWebPanel } = await import('./web/server.js');
    const { startChannelReconciliationPoll } = await import('./twitch/twitchChannelReconciliationPoll.js');
    const err = Object.assign(new Error('listen EADDRINUSE: address already in use :::3000'), { code: 'EADDRINUSE' });
    vi.mocked(startWebPanel).mockRejectedValueOnce(err);

    await runMain();

    expect(lastBotLogger!.error).toHaveBeenCalledWith('Web panel failed to start:', err);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(vi.mocked(startChannelReconciliationPoll)).not.toHaveBeenCalled();
  });
});

// ─── Owner "back online" startup DM ────────────────────────────────────────────

describe('startup — owner back-online DM', () => {
  it('sends the announceStartup DM once every startup step has run', async () => {
    const { announceStartup } = await import('./discord/ownerAlerts.js');
    const { startEventSubReconciliation } = await import('./twitch/eventsub/twitchEventSubReconciliation.js');

    await runMain();

    expect(vi.mocked(announceStartup)).toHaveBeenCalledOnce();
    const [reconciliationCallOrder] = vi.mocked(startEventSubReconciliation).mock.invocationCallOrder;
    const [announceCallOrder] = vi.mocked(announceStartup).mock.invocationCallOrder;
    expect(reconciliationCallOrder).toBeLessThan(announceCallOrder!);
  });
});

describe('DB health check interval', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not start a second probe while one is still in flight (overlap guard)', async () => {
    // Only fake setInterval/clearInterval — runMain()'s own setImmediate-based settling wait
    // (and anything else main() schedules) keeps running on real timers.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { pingDb } = await import('./db.js');
    let resolvePing!: (ok: boolean) => void;
    vi.mocked(pingDb).mockImplementation(() => new Promise((resolve) => { resolvePing = resolve; }));

    await runMain();
    vi.mocked(pingDb).mockClear();

    // First interval tick starts a probe that never resolves during this window.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(pingDb)).toHaveBeenCalledOnce();

    // A second interval tick fires while the first probe is still pending — the guard
    // should skip it rather than stacking a second call.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(pingDb)).toHaveBeenCalledOnce();

    // Once the in-flight probe resolves, the next tick is free to start a new one.
    resolvePing(true);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(pingDb)).toHaveBeenCalledTimes(2);
  });

  it('logs and recovers (does not get stuck in-flight) when pingDb itself rejects', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { pingDb } = await import('./db.js');
    vi.mocked(pingDb).mockRejectedValueOnce(new Error('connection refused'));

    await runMain();
    vi.mocked(pingDb).mockClear();
    lastBotLogger!.error.mockClear();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(lastBotLogger!.error).toHaveBeenCalledWith('Unexpected error during DB health check:', expect.any(Error));

    // The in-flight guard must have been released in .finally() despite the rejection, or this
    // next tick's probe would be silently skipped.
    vi.mocked(pingDb).mockClear();
    vi.mocked(pingDb).mockResolvedValueOnce(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(pingDb)).toHaveBeenCalledOnce();
  });

  it('records a failed ping and releases the in-flight guard when pingDb hangs past the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const { pingDb } = await import('./db.js');
    const { recordDbPing } = await import('./shared/healthStore.js');
    vi.mocked(pingDb).mockImplementation(() => new Promise<boolean>(() => {}));

    await runMain();
    vi.mocked(pingDb).mockClear();
    vi.mocked(recordDbPing).mockClear();

    // Interval tick starts a probe that never settles; the 10s timeout then fails it.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.mocked(pingDb)).toHaveBeenCalledOnce();
    expect(vi.mocked(recordDbPing)).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.mocked(recordDbPing)).toHaveBeenCalledWith(false, 'DB health check ping timed out after 10000ms');

    // The guard was released, so the next tick starts a fresh probe.
    await vi.advanceTimersByTimeAsync(50_000);
    expect(vi.mocked(pingDb)).toHaveBeenCalledTimes(2);
  });
});

describe('owner-alert runtime', () => {
  it('waits for Discord readiness with the owner-DM timeout', async () => {
    const { registerOwnerAlertRuntime } = await import('./discord/ownerAlerts.js');
    const { waitForDiscordReady } = await import('./discord/discordBot.js');

    await runMain();

    const { waitUntilReady } = vi.mocked(registerOwnerAlertRuntime).mock.calls[0]![0];
    await waitUntilReady!();
    expect(vi.mocked(waitForDiscordReady)).toHaveBeenCalledWith(30_000);
  });

  it('send throws when the Discord client is not ready', async () => {
    const { registerOwnerAlertRuntime } = await import('./discord/ownerAlerts.js');
    const { getDiscordClient } = await import('./discord/discordClientStore.js');
    vi.mocked(getDiscordClient).mockReturnValue(undefined as any);

    await runMain();

    const send = vi.mocked(registerOwnerAlertRuntime).mock.calls[0]![0].send;
    await expect(send('123', 'hi')).rejects.toThrow('Discord client is not ready');
  });

  it('send fetches the user and DMs them when the client is ready', async () => {
    const { registerOwnerAlertRuntime } = await import('./discord/ownerAlerts.js');
    const { getDiscordClient } = await import('./discord/discordClientStore.js');
    const userSend = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({ send: userSend });
    vi.mocked(getDiscordClient).mockReturnValue({ users: { fetch } } as any);

    await runMain();

    const send = vi.mocked(registerOwnerAlertRuntime).mock.calls[0]![0].send;
    await send('123', 'hi');

    expect(fetch).toHaveBeenCalledWith('123');
    expect(userSend).toHaveBeenCalledWith('hi');
  });

  it('send evaluates a deferred message only after the user fetch, so the text reflects the state at the moment of sending', async () => {
    const { registerOwnerAlertRuntime } = await import('./discord/ownerAlerts.js');
    const { getDiscordClient } = await import('./discord/discordClientStore.js');
    let state = 'before';
    const userSend = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockImplementation(async () => {
      state = 'after'; // changes while the fetch is in flight
      return { send: userSend };
    });
    vi.mocked(getDiscordClient).mockReturnValue({ users: { fetch } } as any);

    await runMain();

    const send = vi.mocked(registerOwnerAlertRuntime).mock.calls[0]![0].send;
    await send('123', () => `state: ${state}`);

    expect(userSend).toHaveBeenCalledExactlyOnceWith('state: after');
  });

  it('send sends nothing and resolves false when a deferred message returns null', async () => {
    const { registerOwnerAlertRuntime } = await import('./discord/ownerAlerts.js');
    const { getDiscordClient } = await import('./discord/discordClientStore.js');
    const userSend = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockResolvedValue({ send: userSend });
    vi.mocked(getDiscordClient).mockReturnValue({ users: { fetch } } as any);

    await runMain();

    const send = vi.mocked(registerOwnerAlertRuntime).mock.calls[0]![0].send;
    await expect(send('123', () => null)).resolves.toBe(false);
    expect(userSend).not.toHaveBeenCalled();
  });
});

describe('shutdown', () => {
  it('stops the reward pricing scheduler on SIGINT', async () => {
    const { stopOverlayOrphanSweep } = await import('./web/routes/overlayOrphanSweep.js');
    const { stopRewardPricingScheduler } = await import('./twitch/pricing/rewardPricingScheduler.js');
    const { stopRewardOfflinePause } = await import('./twitch/rewardOfflinePause.js');
    const { stopEventSubReconciliation } = await import('./twitch/eventsub/twitchEventSubReconciliation.js');
    const { stopChannelReconciliationPoll } = await import('./twitch/twitchChannelReconciliationPoll.js');
    const { stopEventLoopMonitor } = await import('./shared/eventLoopMonitor.js');
    const { stopDiskSpaceMonitor } = await import('./shared/diskSpaceMonitor.js');
    const { stopDebugLogPruning } = await import('./shared/debugLogging.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(stopDebugLogPruning)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopOverlayOrphanSweep)).toHaveBeenCalledOnce();
    const { stopApiKeyMaintenance } = await import('./web/apiKeyMaintenance.js');
    expect(vi.mocked(stopApiKeyMaintenance)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopRewardPricingScheduler)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopRewardOfflinePause)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopEventLoopMonitor)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopDiskSpaceMonitor)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopEventSubReconciliation)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(stopChannelReconciliationPoll)).toHaveBeenCalledOnce();
  });

  it('turns off owner-alert reporting and announces the shutdown before any component disconnects', async () => {
    const { announceShutdown } = await import('./discord/ownerAlerts.js');
    const { stopOwnerAlertWatcher } = await import('./discord/ownerAlertWatcher.js');
    const { stopDiscordBot } = await import('./discord/discordBot.js');
    const { stopTwitchBot } = await import('./twitch/twitchBot.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(stopOwnerAlertWatcher)).toHaveBeenCalledOnce();
    expect(vi.mocked(announceShutdown)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopDiscordBot)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopTwitchBot)).toHaveBeenCalledOnce();

    const [stopWatcherOrder] = vi.mocked(stopOwnerAlertWatcher).mock.invocationCallOrder;
    const [announceOrder] = vi.mocked(announceShutdown).mock.invocationCallOrder;
    const [stopDiscordOrder] = vi.mocked(stopDiscordBot).mock.invocationCallOrder;
    const [stopTwitchOrder] = vi.mocked(stopTwitchBot).mock.invocationCallOrder;

    expect(stopWatcherOrder).toBeLessThan(announceOrder!);
    expect(announceOrder).toBeLessThan(stopDiscordOrder!);
    expect(announceOrder).toBeLessThan(stopTwitchOrder!);
  });

  it('stops the donation poll before the bots disconnect and the DB pool closes', async () => {
    const { stopDonationPoll } = await import('./charity/donationPoll.js');
    const { stopTwitchBot } = await import('./twitch/twitchBot.js');
    const { stopDiscordBot } = await import('./discord/discordBot.js');
    const db = await import('./db.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    const [pollOrder] = vi.mocked(stopDonationPoll).mock.invocationCallOrder;
    expect(pollOrder).toBeLessThan(vi.mocked(stopTwitchBot).mock.invocationCallOrder[0]!);
    expect(pollOrder).toBeLessThan(vi.mocked(stopDiscordBot).mock.invocationCallOrder[0]!);
    expect(pollOrder).toBeLessThan(vi.mocked(db.closePool).mock.invocationCallOrder[0]!);
  });

  it('stops the web panel after the shutdown announcement and before the bots disconnect', async () => {
    const { announceShutdown } = await import('./discord/ownerAlerts.js');
    const { stopWebPanel } = await import('./web/server.js');
    const { stopTwitchBot } = await import('./twitch/twitchBot.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(stopWebPanel)).toHaveBeenCalledOnce();
    const [announceOrder] = vi.mocked(announceShutdown).mock.invocationCallOrder;
    const [stopWebOrder] = vi.mocked(stopWebPanel).mock.invocationCallOrder;
    const [stopTwitchOrder] = vi.mocked(stopTwitchBot).mock.invocationCallOrder;
    expect(announceOrder).toBeLessThan(stopWebOrder!);
    expect(stopWebOrder).toBeLessThan(stopTwitchOrder!);
  });

  it('cancels Twitch reads after the web panel has drained and before the Twitch work is stopped', async () => {
    const { stopWebPanel } = await import('./web/server.js');
    const { abortTwitchReads } = await import('./twitch/twitchApi.js');
    const { stopRewardOfflinePause } = await import('./twitch/rewardOfflinePause.js');
    let finishDrain: () => void = () => undefined;
    vi.mocked(stopWebPanel).mockReturnValueOnce(new Promise<void>((resolve) => { finishDrain = resolve; }));

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(vi.mocked(stopWebPanel)).toHaveBeenCalledOnce();
    expect(vi.mocked(abortTwitchReads)).not.toHaveBeenCalled();

    finishDrain();
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(abortTwitchReads)).toHaveBeenCalledOnce();
    const [abortOrder] = vi.mocked(abortTwitchReads).mock.invocationCallOrder;
    expect(abortOrder).toBeLessThan(vi.mocked(stopRewardOfflinePause).mock.invocationCallOrder[0]!);
  });

  it('lets a running reconciliation pass finish before the web panel closes and Twitch reads are cancelled', async () => {
    const { stopWebPanel } = await import('./web/server.js');
    const { abortTwitchReads } = await import('./twitch/twitchApi.js');
    const { stopEventSubReconciliation } = await import('./twitch/eventsub/twitchEventSubReconciliation.js');
    let finishPass: () => void = () => undefined;
    vi.mocked(stopEventSubReconciliation).mockReturnValueOnce(new Promise<void>((resolve) => { finishPass = resolve; }));

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(vi.mocked(stopEventSubReconciliation)).toHaveBeenCalledOnce();
    expect(vi.mocked(stopWebPanel)).not.toHaveBeenCalled();
    expect(vi.mocked(abortTwitchReads)).not.toHaveBeenCalled();

    finishPass();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(vi.mocked(abortTwitchReads)).toHaveBeenCalledOnce();
  });

  it('cancels Twitch reads anyway when a reconciliation pass is stuck', async () => {
    const { abortTwitchReads } = await import('./twitch/twitchApi.js');
    const { stopEventSubReconciliation } = await import('./twitch/eventsub/twitchEventSubReconciliation.js');
    vi.mocked(stopEventSubReconciliation).mockReturnValueOnce(new Promise<void>(() => undefined));

    await runMain();
    vi.useFakeTimers();
    try {
      process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.mocked(abortTwitchReads)).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the DB pool open for a reconciliation pass that outlasted the first wait', async () => {
    const { stopEventSubReconciliation } = await import('./twitch/eventsub/twitchEventSubReconciliation.js');
    const { closePool } = await import('./db.js');
    const stuck = new Promise<void>(() => undefined);
    vi.mocked(stopEventSubReconciliation).mockReturnValueOnce(stuck).mockReturnValueOnce(stuck);

    await runMain();
    vi.useFakeTimers();
    try {
      process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.mocked(stopEventSubReconciliation)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(closePool)).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.mocked(closePool)).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops overlay video conversions once the web panel has stopped taking uploads', async () => {
    const { stopWebPanel } = await import('./web/server.js');
    const { stopWebmTranscodes } = await import('./web/routes/overlayVideoTranscode.js');
    const { closePool } = await import('./db.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(stopWebmTranscodes)).toHaveBeenCalledOnce();
    const [stopWebOrder] = vi.mocked(stopWebPanel).mock.invocationCallOrder;
    const [stopTranscodesOrder] = vi.mocked(stopWebmTranscodes).mock.invocationCallOrder;
    const [closePoolOrder] = vi.mocked(closePool).mock.invocationCallOrder;
    expect(stopWebOrder).toBeLessThan(stopTranscodesOrder!);
    expect(stopTranscodesOrder).toBeLessThan(closePoolOrder!);
  });

  it('stops the push sender using the database after the announcement and before the pool closes', async () => {
    const { announceShutdown } = await import('./discord/ownerAlerts.js');
    const { stopOwnerPushDatabaseUse } = await import('./push/ownerPushSender.js');
    const { closePool } = await import('./db.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    const [announceOrder] = vi.mocked(announceShutdown).mock.invocationCallOrder;
    const [stopPushOrder] = vi.mocked(stopOwnerPushDatabaseUse).mock.invocationCallOrder;
    const [closePoolOrder] = vi.mocked(closePool).mock.invocationCallOrder;
    expect(announceOrder).toBeLessThan(stopPushOrder!);
    expect(stopPushOrder).toBeLessThan(closePoolOrder!);
  });

  it('writes the pending rate-limited path counts once the web panel has stopped and before the pool closes', async () => {
    const { flushRateLimitedPaths } = await import('./web/rateLimitedPaths.js');
    const { stopWebPanel } = await import('./web/server.js');
    const { stopTwitchBot } = await import('./twitch/twitchBot.js');
    const { closePool } = await import('./db.js');

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(flushRateLimitedPaths)).toHaveBeenCalledOnce();
    const [stopWebOrder] = vi.mocked(stopWebPanel).mock.invocationCallOrder;
    const [flushOrder] = vi.mocked(flushRateLimitedPaths).mock.invocationCallOrder;
    const [stopTwitchOrder] = vi.mocked(stopTwitchBot).mock.invocationCallOrder;
    const [closePoolOrder] = vi.mocked(closePool).mock.invocationCallOrder;
    expect(stopWebOrder).toBeLessThan(flushOrder!);
    expect(flushOrder).toBeLessThan(stopTwitchOrder!);
    expect(flushOrder).toBeLessThan(closePoolOrder!);
  });

  it('gives up on a hanging rate-limited paths write after 3s and still shuts down cleanly', async () => {
    const { flushRateLimitedPaths } = await import('./web/rateLimitedPaths.js');
    const { closePool } = await import('./db.js');
    vi.mocked(flushRateLimitedPaths).mockReturnValueOnce(new Promise<void>(() => undefined));

    await runMain();
    vi.useFakeTimers();
    try {
      process.emit('SIGINT');
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.mocked(closePool)).toHaveBeenCalledOnce();
      expect(exitSpy).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still closes the pool and exits(0) when a teardown step rejects', async () => {
    const { closePool } = await import('./db.js');
    const { stopTwitchMonitor } = await import('./twitch/monitor/twitchMonitor.js');
    const { stopDiscordBot } = await import('./discord/discordBot.js');

    vi.mocked(stopTwitchMonitor).mockRejectedValueOnce(new Error('monitor teardown failed'));

    await runMain();
    process.emit('SIGINT');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(stopTwitchMonitor)).toHaveBeenCalledOnce();
    // Steps after the rejecting one must still run.
    expect(vi.mocked(stopDiscordBot)).toHaveBeenCalledOnce();
    expect(vi.mocked(closePool)).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(lastBotLogger?.error).toHaveBeenCalledWith(
      'Error stopping Twitch monitor during shutdown:', expect.any(Error),
    );
  });

  it('ignores a second signal while shutdown is already in progress', async () => {
    const { closePool } = await import('./db.js');
    const { announceShutdown } = await import('./discord/ownerAlerts.js');

    await runMain();
    // No-op exit so the harness's throw-on-first-exit doesn't add a .catch → exit(1) call.
    exitSpy.mockImplementation((() => {}) as never);
    process.emit('SIGINT');
    process.emit('SIGTERM');
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(announceShutdown)).toHaveBeenCalledOnce();
    expect(vi.mocked(closePool)).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('exits 1, not 0, when a fatal error arrives while the shutdown exit is still flushing', async () => {
    const { flushLogs } = await import('./shared/logger.js');
    let finishFlush!: () => void;
    const flush = new Promise<void>((resolve) => { finishFlush = resolve; });
    vi.mocked(flushLogs).mockReturnValueOnce(flush).mockReturnValueOnce(flush);
    await runMain();
    exitSpy.mockImplementation((() => {}) as never);

    process.emit('SIGTERM');
    await waitFor(() => expect(vi.mocked(flushLogs)).toHaveBeenCalled());
    process.emit('uncaughtException', new Error('late failure'));
    finishFlush();

    await waitFor(() => expect(exitSpy).toHaveBeenCalled());
    expect(exitSpy).not.toHaveBeenCalledWith(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('logs and exits 1 after 25s when a teardown step hangs, instead of waiting for systemd to kill it', async () => {
    const { stopTwitchBot } = await import('./twitch/twitchBot.js');
    const { closePool } = await import('./db.js');
    const { flushLogs } = await import('./shared/logger.js');
    vi.mocked(stopTwitchBot).mockReturnValueOnce(new Promise<void>(() => { /* never disconnects */ }));
    await runMain();
    exitSpy.mockImplementation((() => {}) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(24_999);
      expect(exitSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
    expect(exitSpy).not.toHaveBeenCalledWith(0);
    expect(vi.mocked(closePool)).not.toHaveBeenCalled();
    expect(vi.mocked(flushLogs)).toHaveBeenCalled();
    expect(lastBotLogger?.error).toHaveBeenCalledWith(expect.stringContaining('Shutdown still running after 25000ms'));
  });

  it('fits the worst-case announcement and web drain inside the deadline, then closes the pool, flushes and exits 0', async () => {
    const { announceShutdown } = await import('./discord/ownerAlerts.js');
    const { stopWebPanel } = await import('./web/server.js');
    const { closePool } = await import('./db.js');
    const { flushLogs } = await import('./shared/logger.js');
    // Discord never becomes ready, and a web request runs into the 10s drain limit
    // (stopWebPanel's own drain is covered by server.test.ts).
    vi.mocked(announceShutdown).mockReturnValueOnce(new Promise<void>(() => { /* never ready */ }));
    vi.mocked(stopWebPanel).mockImplementationOnce(() => new Promise<void>((resolve) => { setTimeout(resolve, 10_000); }));
    await runMain();
    exitSpy.mockImplementation((() => {}) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(vi.mocked(stopWebPanel)).toHaveBeenCalledOnce();
      expect(vi.mocked(closePool)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(vi.mocked(closePool)).toHaveBeenCalledOnce();
      expect(vi.mocked(flushLogs)).toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(0);
      // Well past the 25s deadline: it was cleared, so nothing exits 1 afterwards.
      await vi.advanceTimersByTimeAsync(15_000);
    } finally {
      vi.useRealTimers();
    }
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(lastBotLogger?.error).not.toHaveBeenCalledWith(expect.stringContaining('Shutdown still running'));
  });

  it('cancels the shutdown deadline once teardown finishes', async () => {
    await runMain();
    exitSpy.mockImplementation((() => {}) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
      await vi.advanceTimersByTimeAsync(30_000);
    } finally {
      vi.useRealTimers();
    }
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it('stops waiting for the shutdown announcement after 5s and carries on shutting down', async () => {
    const { announceShutdown } = await import('./discord/ownerAlerts.js');
    const { stopWebPanel } = await import('./web/server.js');
    vi.mocked(announceShutdown).mockReturnValueOnce(new Promise<void>(() => { /* Discord never ready */ }));
    await runMain();
    exitSpy.mockImplementation((() => {}) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      process.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(4_999);
      expect(vi.mocked(stopWebPanel)).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    expect(vi.mocked(stopWebPanel)).toHaveBeenCalledOnce();
    expect(lastBotLogger?.error).toHaveBeenCalledWith(
      'Error stopping owner alert shutdown announcement during shutdown:', expect.objectContaining({ message: expect.stringContaining('timed out after 5000ms') }),
    );
  });

  it('flushes the log files after closing the pool and before exiting(0)', async () => {
    const { closePool } = await import('./db.js');
    const { flushLogs } = await import('./shared/logger.js');

    await runMain();
    exitSpy.mockImplementation((() => {}) as never);
    process.emit('SIGTERM');
    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));

    const [closePoolOrder] = vi.mocked(closePool).mock.invocationCallOrder;
    const [flushOrder] = vi.mocked(flushLogs).mock.invocationCallOrder;
    expect(closePoolOrder).toBeLessThan(flushOrder!);
    expect(flushOrder).toBeLessThan(exitSpy.mock.invocationCallOrder[0]!);
  });
});

// ─── Global unhandled error handlers ──────────────────────────────────────────

describe('global error handlers', () => {
  beforeEach(() => {
    // The handlers exit asynchronously (after the log flush), so a throwing exit would only turn
    // into an unhandled rejection here; record the call instead.
    exitSpy.mockImplementation((() => {}) as never);
  });

  it('logs and exits the process on an unhandled promise rejection', async () => {
    await runMain();
    const reason = new Error('boom');

    process.emit('unhandledRejection', reason, Promise.reject(reason).catch(() => {}));

    expect(lastBotLogger?.error).toHaveBeenCalledWith('Unhandled promise rejection:', reason);
    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
  });

  it('wraps a non-Error rejection reason in an Error so it is not dropped from the log', async () => {
    await runMain();

    process.emit('unhandledRejection', 'socket hang up', Promise.reject(new Error('x')).catch(() => {}));

    expect(lastBotLogger?.error).toHaveBeenCalledWith(
      'Unhandled promise rejection:', expect.objectContaining({ message: 'socket hang up' }),
    );
    const [, logged] = lastBotLogger!.error.mock.calls.at(-1)!;
    expect(logged).toBeInstanceOf(Error);
    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
  });

  it('wraps a non-Error thrown value in an Error on an uncaught exception', async () => {
    await runMain();

    process.emit('uncaughtException', 'thrown string' as unknown as Error);

    expect(lastBotLogger?.error).toHaveBeenCalledWith(
      'Uncaught exception:', expect.objectContaining({ message: 'thrown string' }),
    );
    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
  });

  it('logs and exits the process on an uncaught exception', async () => {
    await runMain();
    const err = new Error('boom');

    process.emit('uncaughtException', err);

    expect(lastBotLogger?.error).toHaveBeenCalledWith('Uncaught exception:', err);
    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
  });

  it('logs the error first and exits only once the log files have been flushed', async () => {
    const { flushLogs } = await import('./shared/logger.js');
    let finishFlush!: () => void;
    vi.mocked(flushLogs).mockReturnValueOnce(new Promise<void>((resolve) => { finishFlush = resolve; }));
    await runMain();

    process.emit('uncaughtException', new Error('boom'));
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(vi.mocked(flushLogs)).toHaveBeenCalledOnce();
    expect(lastBotLogger!.error.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(flushLogs).mock.invocationCallOrder[0]!,
    );
    expect(exitSpy).not.toHaveBeenCalled();

    finishFlush();
    await waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
  });
});
