// Facade for the DB layer: callers import from here only, never `src/db/*` directly. Pure
// re-exports, except that writes to cached tables are re-exported from the `db/*Writes.ts`
// wrappers (which invalidate the matching lookup cache) instead of the raw DB modules.
export type { RefreshingLookupCache } from './db/lookupCache';
export {
  createManagedLookupCache,
  DEFAULT_REFRESH_FAILURE_BACKOFF_MS,
  DEFAULT_REFRESH_FAILURE_MAX_BACKOFF_MS,
} from './db/lookupCache';
export { getPool, getSessionPool, closePool } from './db/pool';
export { runMigrations } from './db/migrations';
export { reencryptStoredTokens } from './db/tokenReencryption';
export type { TokenReencryptionResult } from './db/tokenReencryption';
export { pingDb } from './db/health';

// ─── Guilds ──────────────────────────────────────────────────────────────────

export {
  getAllGuilds, getProvisionedGuilds, getGuildById, getGuildsForMember,
} from './db/guilds';
export type { DbGuild } from './db/guilds';
export { upsertGuild } from './db/guildWrites';

export {
  getMemberAccessLevel,
  // Not wrapped in guildMemberWrites: it only changes the level of an existing member, which no guild-info listener reads.
  updateMemberAccessLevel,
  getEffectiveAccessLevelForUser,
} from './db/guildMembers';
export { setMemberAccessLevel, removeGuildMember } from './db/guildMemberWrites';
// Fired by the wrappers above and by userWrites when a guild's name or Twitch-enabled members may have changed.
export { onGuildInfoChanged } from './db/guildInfoEvents';

export { getOverridesForGuild } from './db/guildCommandOverrides';
export type { DbGuildCommandOverride } from './db/guildCommandOverrides';
export { upsertOverride, removeOverride } from './db/guildCommandOverrideWrites';

// ─── User / access-level ────────────────────────────────────────────────────

export {
  AccessLevel, ACCESS_LEVEL_LABELS,
  findUser, findUsersByIds, findUserByTwitchName, findOwnerUser, getGuildMemberUsers,
  updateDiscordName, getTwitchEnabledChannels, getAllTwitchLinkedUsers, bumpSessionGeneration,
} from './db/users';
export type { AccessLevelValue, DbUser, DbGuildMemberUser } from './db/users';
export { upsertUser, updateTwitchBotEnabled, deleteUnlinkedUser } from './db/userWrites';

// ─── Custom commands ────────────────────────────────────────────────────────

export { getAllCustomCommandsWithAssignments, getCustomCommandCount } from './db/customCommands';
export { isCommandSelfManageableBy } from './db/commandSelfService';
export { isTimerSelfManageableBy } from './db/timerSelfService';
export type {
  DbCustomCommand, DbCustomCommandAssignedUser, DbCustomCommandWithAssignments,
} from './db/customCommands';
export {
  getCustomCommandForTwitchChannel, getCustomCommandForDiscord,
} from './db/customCommandCache';
export {
  addCustomCommand, updateCustomCommand, removeCustomCommand,
  updateOwnCustomCommand, removeOwnCustomCommand, discardOwnNewCustomCommand,
  assignUserToCommand, assignUsersToCommand, unassignUserFromCommand,
} from './db/customCommandWrites';
export { CommandNotFoundError, CommandSelfServiceDeniedError, CommandConflictError } from './db/commandErrors';
export { isMysqlDuplicateEntryError } from './db/utils';
export { ReservedCommandError } from './db/reservedCommands';

// ─── Counter commands ───────────────────────────────────────────────────────

export { CounterNotFoundError, getCountersForGuild, getCounterCount, isCounterCommandTaken } from './db/counters';
export { getCounterHistory, getPublicCounters } from './db/counterArchive';
export type { PublicCounter } from './db/counterArchive';
export { findCounterByCommand } from './db/counterCache';
export {
  addCounter, updateCounter, removeCounter, resetCounterCurrentValue, incrementCounter,
  archiveAndResetYearlyCounters,
} from './db/counterWrites';

// ─── Stream monitor ──────────────────────────────────────────────────────────

export {
  getStreamGroupsForGuild, addStreamGroup, updateStreamGroup,
  getStreamersForGuild, getAllStreamersWithGroups,
  setStreamerLive, clearStreamerLive,
  // Not wrapped in streamMonitorWrites: a move keeps the streamer's id and discord_id, the only
  // things the streamer-ID cache holds.
  moveStreamerToGroup,
} from './db/streamMonitor';
export { addStreamer, removeStreamer, removeStreamGroupAndStreamers } from './db/streamMonitorWrites';
export { findStreamerIdByDiscordId } from './db/streamerIdCache';
export type {
  DbStreamGroup, AddStreamGroupInput, UpdateStreamGroupInput,
  DbStreamer, DbStreamerFull,
} from './db/streamMonitor';

// ─── EventSub ────────────────────────────────────────────────────────────────

export {
  getAllEventSubStreamers, listOfflinePauseStreamers, getEventSubConnectionStatusForGuild, getStreamerByDiscordId, getStreamerById, getStreamerByTwitchUserId,
  saveStreamerToken, listGuildStreamerIds, saveStreamerScopesIfUnknown, getStreamersWithUnknownScopes, clearStreamerToken, clearStreamerTokenIfRefreshToken, initEventConfig, saveEventConfig,
  DEFAULT_EVENT_CONFIG,
} from './db/eventSub';
export type { DbStreamerEventSub, DbOfflinePauseStreamer, EventSubConfig } from './db/eventSub';

// ─── Clip settings ───────────────────────────────────────────────────────────

export { getClipConfigForStreamer, getClipConfigForGuild, upsertClipConfig, CLIP_ROLES, DEFAULT_CLIP_CONFIG } from './db/clipConfig';
export type { DbClipConfig, ClipRole, StreamerClipConfig } from './db/clipConfig';

// ─── Twitch bot chat OAuth token ────────────────────────────────────────────

export {
  getBotChatToken, saveBotChatTokenIfLatestAttempt, restoreBotChatTokenIfOwnedByConnection,
  saveBotChatTokenIfOwnedBy, clearBotChatTokenIfOwnedBy,
} from './db/twitchBotAuth';
export type { BotChatToken } from './db/twitchBotAuth';

// ─── Alerts overlay ─────────────────────────────────────────────────────────

export type { AlertEventType, TextAnimation } from './db/alertConfig';
export { ALERT_EVENT_TYPES, ALERT_TEXT_ANIMATIONS } from './db/alertConfig';
export { getAlertConfigsForStreamer, getAlertConfig, getEnabledAlertEventTypesBatch } from './db/alertConfig';
export { findCachedAlertConfig } from './db/alertConfigCache';
export { initAlertConfigs, saveAlertConfig, setAlertImage, setAlertSound } from './db/alertConfigWrites';

// ─── Streamer event log ──────────────────────────────────────────────────────

export type { StreamerEventType, StreamerEvent } from './db/eventLog';
export { recordStreamerEvent, getRecentStreamerEvents } from './db/eventLog';
export { fitStreamerEventText } from './db/eventLogText';
export type { RedemptionProgress, RedemptionEffect } from './db/redemptionLedger';
export { getRedemptionProgress, markRedemptionEffect, pruneRedemptionLedger } from './db/redemptionLedger';
export {
  setPauseRewardsOffline, listOfflinePauseOptedOutRewardIds, listBotPausedRewardIds, markRewardPausedByBot, clearRewardPausedByBot,
  getOfflinePauseSettings, getRewardOfflinePauseRow, setRewardOfflinePauseOptOut, deleteRewardOfflinePauseRow,
  deleteRewardOfflinePauseRows,
} from './db/rewardOfflinePause';
export type { OfflinePauseSettings } from './db/rewardOfflinePause';
export type {
  RedemptionAckStatus, RedemptionRefundReason, PendingRedemptionAck,
} from './db/redemptionCompanionAck';
export {
  listCompanionConfirmationRewardIds, isCompanionConfirmationRequired, setCompanionConfirmationRequired,
  recordPendingRedemptionAck, claimRedemptionAck, releaseRedemptionAck, finishRedemptionRefund,
  getRedemptionAckStreamerId, listPendingRedemptionAcks, pruneResolvedRedemptionAcks,
} from './db/redemptionCompanionAck';

// ─── SFX ────────────────────────────────────────────────────────────────────

export type { SfxTrigger, SfxFile, PublicSfxTrigger } from './db/sfx';
export {
  findTrigger, findSoundFiles, getAllSfxTriggers, getSfxTriggerCount, getPublicSfxTriggers,
  getAllCategories, getSfxFileById,
} from './db/sfx';
export type { SfxLookupResult } from './db/sfxCache';
export { findCachedSfxTrigger } from './db/sfxCache';
export {
  createCategory, renameCategory, deleteCategory,
  createSfxTrigger, updateSfxTrigger, deleteSfxTrigger,
  addSfxFile, updateSfxFile, deleteSfxFile,
} from './db/sfxWrites';

// ─── Overlay videos ─────────────────────────────────────────────────────────

export {
  getVideosForStreamer, getRecordedVideoFilenames, addVideo, deleteVideo,
  getRewardsForStreamer, saveRewardWithVideos, deleteReward,
  getVideosForReward,
} from './db/overlayVideos';
export type { OverlayLibraryVideo, AddVideoToLibraryResult } from './db/overlayVideoLibrary';
export type {
  SharedOverlayVideo, SharedOverlayVideoWithUploader, SharedVideoContent, SharedVideoWithoutDigest,
} from './db/sharedOverlayVideos';
export {
  listSharedVideos, listEnabledSharedVideos, getSharedVideo, getRecordedSharedVideoFilenames, addSharedVideo,
  listSharedVideosWithoutDigest,
  renameSharedVideo, setSharedVideoEnabled,
} from './db/sharedOverlayVideos';
export { removeSharedVideo, setSharedVideoDigestIfMissing } from './db/sharedOverlayVideoWrites';
export { getSharedVideoDigest } from './db/sharedVideoDigestCache';
export {
  addVideoToLibrary, getLibraryVideos, getLibraryVideoFilename, getImportedLibraryEntryIds,
  getRecordedLibraryFilenames, importLibraryVideo, removeLibraryVideo,
} from './db/overlayVideoLibrary';

// ─── Channel point pricing ───────────────────────────────────────────────────

export type { RewardPricingRow, RewardPricingEdit, StreamerPricingSettings } from './db/rewardPricing';
export {
  getPricingForReward, getPricingConfigsForStreamer, getAllEnabledPricingRows,
  updatePricingConfigById, insertPricingConfig, recordPricingUpdate, deletePricingConfig, markPricingUnsupported,
  updatePricingCooldownForReward, getPricingSettingsForStreamer, getPricingSettingsForStreamers, savePricingSettingsForStreamer,
  DEFAULT_PRICING_COOLDOWN_SECONDS,
} from './db/rewardPricing';

export { recordPricingHistory, getPricingHistoryForRewards } from './db/rewardPricingHistory';

// ─── Loyalty points ─────────────────────────────────────────────────────────
// Viewer currency (chat-earn, sub/gift-sub bonuses, !gamble) — unrelated to the Twitch Channel
// Points reward-pricing feature above; named "loyalty points" to avoid confusion with it.

export type { LoyaltyPointsConfig, LoyaltyPointsLeaderboardEntry } from './db/loyaltyPoints';
export {
  getBalance as getLoyaltyPointsBalance,
  adjustBalance as adjustLoyaltyPointsBalance,
  resolveGambleOutcome as resolveLoyaltyPointsGambleOutcome,
  spendBalance as spendLoyaltyPoints,
  getLeaderboard as getLoyaltyPointsLeaderboard,
  MAX_BALANCE as MAX_LOYALTY_POINTS_BALANCE,
} from './db/loyaltyPoints';
export { getCachedConfig as getLoyaltyPointsConfig } from './db/loyaltyPointsCache';
export { setLoyaltyPointsConfig } from './db/loyaltyPointsWrites';
export { getExclusions as getLoyaltyPointsExclusions } from './db/loyaltyPointsExclusions';
export { isExcludedFromLoyaltyPoints } from './db/loyaltyPointsExclusionCache';
export { addLoyaltyPointsExclusion, removeLoyaltyPointsExclusion } from './db/loyaltyPointsExclusionWrites';
export type { RafflePayout, RafflePayoutResult } from './db/rafflePayouts';
export { createRafflePayouts, isRafflePayoutPaid, payRafflePayout } from './db/rafflePayouts';

// ─── Advanced commands ──────────────────────────────────────────────────────
// Per-streamer commands with a loyalty-point cost, free Stream Deck triggers, and overlay and
// companion-app effects.

export type {
  AdvancedCommandRole, AdvancedCommandSettings, AdvancedCommandAlert, AdvancedCommandAlertInput,
  AdvancedCommandParam, AdvancedCommandEffectsInput,
} from './db/advancedCommandValidation';
export {
  ADVANCED_COMMAND_ROLES, MAX_ADVANCED_COMMAND_PARAMS, AdvancedCommandValidationError,
} from './db/advancedCommandValidation';
export type { DbAdvancedCommand, AdvancedCommandChatRoute } from './db/advancedCommands';
export { AdvancedCommandConflictError, listAdvancedCommands, getAdvancedCommand } from './db/advancedCommands';
export type { AdvancedCommandVideo } from './db/advancedCommandEffects';
export { saveAdvancedCommandEffects, setAdvancedCommandAlertAsset } from './db/advancedCommandEffects';
export { getAdvancedCommandForTwitchChannel } from './db/advancedCommandCache';
export {
  addAdvancedCommand, updateAdvancedCommand, setAdvancedCommandEnabled, removeAdvancedCommand,
} from './db/advancedCommandWrites';
export type {
  AdvancedCommandUsageSource, AdvancedCommandUsageStatus, AdvancedCommandRefundReason,
  AdvancedCommandUsageEntry, AdvancedCommandUsageWindow, NewAdvancedCommandUsage, ResolvedAdvancedCommandUsage,
} from './db/advancedCommandUsage';
export {
  recordAdvancedCommandUsage, spendAndRecordAdvancedCommandUsage, countAdvancedCommandUses, resolveAdvancedCommandUsage,
  getAdvancedCommandUsageStreamerId, listPendingAdvancedCommandUsage, listRecentAdvancedCommandUsage,
} from './db/advancedCommandUsage';

// ─── Timer commands ─────────────────────────────────────────────────────────

export type {
  DbTimerCommand, DbTimerCommandAssignedUser, DbTimerCommandWithAssignments,
  TimerCommandInput, TimerCommandForScheduler,
} from './db/timerCommands';
export {
  TimerCommandNotFoundError, TimerSelfServiceDeniedError, getAllTimerCommandsWithAssignments,
} from './db/timerCommands';
export {
  updateOwnTimerCommand, setOwnTimerCommandEnabled, removeOwnTimerCommand, discardOwnNewTimerCommand,
  addTimerCommand, updateTimerCommand, removeTimerCommand, setTimerCommandEnabled,
  assignUserToTimer, assignUsersToTimer, unassignUserFromTimer,
} from './db/timerCommandWrites';
export { getEnabledTimerCommandsForScheduler } from './db/timerCommandCache';

// ─── API keys ────────────────────────────────────────────────────────────────

export type { ActiveApiKey, ApiKeyLookup } from './db/apiKeys';
export {
  findActiveKeyByHash,
  getApiKeyDetails,
  countActiveApiKeys,
  touchApiKeys,
  deleteDeadApiKeys,
  API_KEY_LIMIT,
  ApiKeyLimitError,
} from './db/apiKeys';
export type { ManagedApiKey, ManagedApiKeys, ApiKeySettings, NewKeySecret } from './db/apiKeyManagement';
export {
  listApiKeys,
  createApiKey,
  updateApiKey,
  regenerateApiKey,
  isApiKeyVersionCurrent,
  revokeApiKeyById,
  revokeAllApiKeys,
  reactivateApiKey,
  ApiKeyNotFoundError,
  StaleKeyFormError,
} from './db/apiKeyManagement';
export type { StreamdeckKeyGuildStatusRow, ApiKeyServer } from './db/streamdeckKeys';
export {
  requestServerAccess,
  isKeyApprovedForGuild,
  getApprovedGuildIdsForKey,
  getApiKeyServers,
  getGuildStatusForKey,
  approveApiKey,
  denyApiKey,
  revokeApiKey,
  revokeApiKeyAsAdmin,
  GrantChangedError,
  getPendingRequests,
  getAllApiKeys,
} from './db/streamdeckKeys';

// ─── Companion App ───────────────────────────────────────────────────────────

export { findCompanionKeyByHash, revokeTokenByHash } from './db/companionTokens';
export { createCode, exchangeCodeForToken } from './db/companionOAuthCodes';

// ─── Web Push subscriptions ──────────────────────────────────────────────────

export {
  hashPushEndpoint, listOwnerPushSubscriptions, countPushSubscriptionsForUser,
  recordPushSubscriptionSuccess,
} from './db/pushSubscriptions';
export type { PushSubscriptionRow, PushSubscriptionInput } from './db/pushSubscriptions';
export {
  upsertPushSubscription, deletePushSubscriptionByHash, deleteUserPushSubscription,
} from './db/pushSubscriptionWrites';
export { onPushSubscriptionsChanged } from './db/pushSubscriptionEvents';

// ─── Passkeys (WebAuthn) ─────────────────────────────────────────────────────

export {
  listPasskeysForUser,
  listPasskeyDescriptorsForUser,
  findPasskey,
  insertPasskey,
  recordPasskeyUse,
  deletePasskey,
} from './db/webauthnCredentials';
export type { PasskeySummary, StoredPasskey, NewPasskey, InsertPasskeyResult } from './db/webauthnCredentials';
export { saveWebauthnChallenge, consumeWebauthnChallenge } from './db/webauthnChallenges';
export type { WebauthnChallengePurpose } from './db/webauthnChallenges';
export {
  savePasskeyEnrollmentCode,
  consumePasskeyEnrollmentCode,
  deletePasskeyEnrollmentCode,
} from './db/passkeyEnrollmentCodes';
export type { EnrollmentCodeResult } from './db/passkeyEnrollmentCodes';

export { listViewerWelcomes, updateViewerWelcomeMessage, claimViewerWelcome, getViewerWelcomeMessage, getViewerWelcomeSettings, isViewerWelcomeUsed, releaseViewerWelcome, markWelcomeRewardShown, markWelcomeRewardHidden, markWelcomeRewardLive, listLiveWelcomeRewards } from './db/viewerWelcome';
export type { ViewerWelcome, ViewerWelcomeEditor, RedeemedViewerWelcome, ViewerWelcomeSettings, ViewerWelcomeState, LiveWelcomeReward, ViewerWelcomeClaim } from './db/viewerWelcome';
export { hasViewerWelcome } from './db/viewerWelcomeCache';
export { saveRedeemedViewerWelcome, deleteViewerWelcome, enableViewerWelcomes, disableViewerWelcomes, adoptViewerWelcomeAccount } from './db/viewerWelcomeWrites';
export type {
  TiltifyKind, CharityCampaign, CharityCampaignDetails, CharityDonationDetails, CharityPollTarget,
} from './db/charity';
export {
  getCharityCampaignForGuild, listEnabledCharityCampaigns, connectCharityCampaign, setCharityCampaignEnabled,
  storeCharityPollResult, recordCharityPollError,
} from './db/charity';
