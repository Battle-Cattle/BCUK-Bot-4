import { ChatClient, UserState } from '@twurple/chat';
import { onOwnUserState, isPrivilegedInChannel, clearPrivilegeState } from './twitchChannelPrivilege';
import { buildBotAuthProvider, BOT_AUTH_CONNECT_URL } from './twitchBotAuthProvider';
import { sendOwnerAlert } from '../discord/ownerAlerts';
import { handleTwitchMessage } from './twitchMessageDispatch';
import { setTwitchChannel } from '../shared/statusStore';
import { recordTwitchChatConnected } from '../shared/healthStore';
import { normalizeTwitchChannelName } from './twitchChannelName';
import { throttledTwitchSend, withTimeout } from './twitchSendQueue';
import { createLogger } from '../shared/logger';
import { CHAT_COMMAND_GUARD, leadingChatCommandChar } from '../shared/textTemplate';
import { getBotChatToken } from '../db';
import {
  setChatClient,
  setConnected,
  clearMembershipState,
  getActiveChannels,
  reconcileJoinedChannels,
  initializeActiveChannels,
} from './twitchChannelMembership';

const log = createLogger('Twitch');

let client: ChatClient | null = null;
let connected = false;
/**
 * The four listeners registered on `client` in {@link startTwitchBot} for the bot's own
 * lifetime — kept at module scope (unlike `connectAndWait`'s own temporary listeners, which are
 * always torn down within that same function) so {@link stopTwitchBot} can unbind them too, not
 * just `quitAndWait`'s own temporary disconnect listener. `ChatClient#quit()` does not itself
 * remove them — without this, a late event on the discarded client (a message, a reconnect's
 * authentication success, a disconnect, or a raw USERSTATE) could still run its handler against
 * whatever client/module state is current by then, e.g. after a restart's `startTwitchBot()` has
 * already begun — duplicating message handling, wrongly marking the new session (dis)connected,
 * or corrupting its privilege state.
 */
let messageListener: { unbind: () => void } | null = null;
let authSuccessListener: { unbind: () => void } | null = null;
let disconnectListener: { unbind: () => void } | null = null;
let userStateListenerId: string | null = null;

/**
 * Unbinds every listener {@link startTwitchBot} registered on `chatClient` and clears the
 * module-level references, so a late event on a client we're abandoning (a failed connect, or
 * a disconnect during {@link stopTwitchBot}) can never reach them.
 * @param chatClient The client the listeners were registered on.
 */
function teardownTwitchListeners(chatClient: ChatClient): void {
  messageListener?.unbind();
  authSuccessListener?.unbind();
  disconnectListener?.unbind();
  if (userStateListenerId) { chatClient.irc.removeMessageListener(userStateListenerId); }
  messageListener = null;
  authSuccessListener = null;
  disconnectListener = null;
  userStateListenerId = null;
}

/**
 * Upper bound on how long {@link stopTwitchBot} waits for the `onDisconnect` event to fire after
 * calling `client.quit()`. `quit()` itself doesn't return a promise — bounding the wait here
 * guarantees shutdown always proceeds instead of hanging indefinitely if the event never arrives.
 */
export const DISCONNECT_TIMEOUT_MS = 5_000;

/**
 * Upper bound on how long {@link startTwitchBot} waits for authentication to complete after
 * calling `client.connect()`. If Twitch accepts the raw socket but registration never completes,
 * none of `connectAndWait`'s events would otherwise fire — bounding the wait here guarantees
 * startup always settles (successfully or with an error) instead of hanging indefinitely.
 */
export const CONNECT_TIMEOUT_MS = 30_000;

/**
 * Twurple `onAuthenticationSuccess` event handler: marks the bot connected, logs the active
 * channel list, pessimistically resets every active channel's status to disconnected, then kicks
 * off an async reconciliation of actually-joined channels via {@link reconcileJoinedChannels}. Bound
 * to authentication succeeding rather than the raw `onConnect` (IRC socket connected, but not yet
 * authenticated) — joining channels or sending before authentication completes would fail.
 */
function onConnected(): void {
  connected = true;
  setConnected(true);
  recordTwitchChatConnected(true);
  log.info('Connected to Twitch chat.');
  log.info(`Listening on: ${[...getActiveChannels()].join(', ') || '(none)'}`);
  // Reset every activeChannels entry via setTwitchChannel to a pessimistic
  // disconnected state until reconcileJoinedChannels() asynchronously
  // rechecks the actual joined memberships and corrects the status.
  getActiveChannels().forEach((ch) => { setTwitchChannel(ch, false); });
  void reconcileJoinedChannels().catch((err: unknown) => {
    log.error('Failed to reconcile joined channels:', err);
  });
}

/**
 * Twurple `onDisconnect` event handler: marks the bot disconnected (via {@link setConnected},
 * which also clears `twitchChannelMembership.ts`'s own `confirmedJoinedChannels` tracking — see
 * its doc for why: Twurple's `ChatClient#currentChannels` is *not* reset by an automatic
 * reconnect, only by this process's own one-time `connect()` call, so it can't be trusted as
 * "still joined" across one), marks every active channel's status as disconnected, and clears
 * `twitchChannelPrivilege.ts`'s tracked privilege state via {@link clearPrivilegeState}. Clearing
 * privilege state matters because Twurple reconnects within the same `ChatClient` instance (this
 * handler doesn't imply a new client, unlike {@link stopTwitchBot}) — without this, a channel that
 * revoked the bot's mod/VIP status while disconnected would keep the stale privileged rate-limit
 * ceiling until its next `USERSTATE`, rather than reverting to the conservative default immediately.
 * @param manually - Whether the disconnect was requested by this process (e.g. via {@link stopTwitchBot}).
 * @param reason - The error that caused the disconnect, if any.
 */
function onDisconnected(manually: boolean, reason?: Error): void {
  connected = false;
  setConnected(false);
  recordTwitchChatConnected(false);
  log.warn(`Disconnected${manually ? ' (manual)' : ''}: ${reason?.message ?? 'no reason given'}`);
  getActiveChannels().forEach((ch) => { setTwitchChannel(ch, false); });
  clearPrivilegeState();
}

/**
 * Wraps `ChatClient#connect()` — which itself returns `void` and reports outcome only via events —
 * in a promise that resolves once `onAuthenticationSuccess` fires, or rejects on an authentication
 * or token fetch failure. Resolves on authentication rather than the earlier `onConnect` (raw IRC
 * socket connected, before the account is registered) — joining channels or sending messages
 * before authentication completes would fail.
 * @param c - The Twurple chat client to connect.
 * @returns Resolves once authenticated; rejects with an error describing the failure otherwise.
 */
function connectAndWait(c: ChatClient): Promise<void> {
  return new Promise((resolve, reject) => {
    // Settles the promise exactly once, however connect() turns out — resolve on success, reject
    // on either failure — then tears down all three listeners so none can fire again later.
    const authSuccessListener = c.onAuthenticationSuccess(() => { cleanup(); resolve(); });
    const authFailureListener = c.onAuthenticationFailure((text) => {
      cleanup();
      reject(new Error(`Twitch chat authentication failed: ${text}`));
    });
    const tokenFailureListener = c.onTokenFetchFailure((err) => { cleanup(); reject(err); });
    /** Unbinds all three listeners registered above, once any one of them has fired. */
    function cleanup(): void {
      authSuccessListener.unbind();
      authFailureListener.unbind();
      tokenFailureListener.unbind();
    }
    c.connect();
  });
}

/**
 * Starts the Twitch bot: initializes the active-channel set, then creates and configures the
 * Twurple chat client using the bot's own OAuth-connected, auto-refreshing account (see #550)
 * — falling back to a no-op if no account has been connected yet (see {@link BOT_AUTH_CONNECT_URL})
 * rather than crashing the whole process, since Discord and the web panel don't depend on Twitch
 * chat being up. Wires up message/connect/disconnect handlers and connects.
 * @returns Resolves once the client has authenticated, or once it's given up because no bot
 *   chat account is connected; rejects if a connection attempt is actually made and fails.
 */
export async function startTwitchBot(): Promise<void> {
  await initializeActiveChannels();

  const stored = await getBotChatToken();
  if (!stored) {
    log.error(`No bot chat token connected — visit ${BOT_AUTH_CONNECT_URL} to connect the bot account. Chat bot will not start.`);
    void sendOwnerAlert(`🔴 Twitch chat bot has no connected account. Reconnect it at ${BOT_AUTH_CONNECT_URL}`);
    return;
  }

  const authProvider = buildBotAuthProvider(stored, restartTwitchBot);
  const newClient = new ChatClient({
    authProvider,
    channels: [],
  });
  client = newClient;
  setChatClient(client);

  messageListener = newClient.onMessage(handleTwitchMessage);
  authSuccessListener = newClient.onAuthenticationSuccess(onConnected);
  disconnectListener = newClient.onDisconnect(onDisconnected);
  // USERSTATE isn't exposed by ChatClient itself — only via the underlying ircv3 client.
  userStateListenerId = newClient.irc.onTypedMessage(UserState, onOwnUserState);

  try {
    await withTimeout(connectAndWait(newClient), CONNECT_TIMEOUT_MS, 'Twitch connect');
  } catch (err) {
    log.error('Failed to connect:', err);
    // withTimeout() abandons connectAndWait() rather than cancelling it — its listeners (and the
    // ones registered above) would otherwise stay live on `newClient` and could still update
    // module state (e.g. marking the bot connected) via a late event, even though startup already
    // reported failure to the caller.
    teardownTwitchListeners(newClient);
    try {
      newClient.quit();
    } catch (quitErr) {
      log.warn('Error quitting client after failed connect:', quitErr);
    }
    client = null;
    setChatClient(null);
    throw err;
  }
}

/**
 * Twitch's practical chat message length limit, in characters. `sayInChannel` splits longer text
 * at this boundary rather than sending it as one oversized message.
 */
const MAX_MESSAGE_LENGTH = 500;

/**
 * Where to cut `text` at `index` when there's no space to break on, moved back one code unit if
 * `index` falls between the two halves of a surrogate pair (an emoji, say), so the character isn't
 * split across two messages. A lone high surrogate with no low half after it doesn't move the cut.
 * @param text - The text being split.
 * @param index - The cut position the length budget allows.
 * @returns `index`, or `index - 1` when that would split a surrogate pair.
 */
function hardCutIndex(text: string, index: number): number {
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index); // NaN past the end, which fails the range check below
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? index - 1 : index;
}

/**
 * Splits `text` into chunks no longer than `maxLength`, breaking on the last space at or before
 * each boundary where possible so words aren't cut mid-word. Adapted from Twurple's own internal
 * `ChatClient#say()` splitting logic (`splitOnSpaces` in `@twurple/chat`'s `messageUtil`), which
 * isn't exported from its public API — needed here because {@link sayInChannel} bypasses
 * `ChatClient#say()` entirely (see {@link sendRawChatMessage}'s docs for why) and so no longer
 * gets that splitting for free.
 * Fixes an off-by-one present in Twurple's original: its fit check used `remaining + 1 <= maxLength`,
 * which — for a final remainder exactly `maxLength` long — falsely failed the check and let an
 * unrelated space inside that remainder force an unnecessary extra chunk.
 * A chunk after the first that begins with `/` or `.` gets {@link CHAT_COMMAND_GUARD} in front
 * (and is cut one character shorter to leave room for it), since that character comes from the
 * middle of the message and Twitch would otherwise read it as a chat command such as `/me`. The
 * first chunk is left as it is: whether a leading command character was meant is decided when the
 * message is built (see `fillChatTemplate`). A cut with no space to break on never splits a surrogate
 * pair (see {@link hardCutIndex}).
 * @param text - The message text to split.
 * @param maxLength - Maximum length of each returned chunk.
 * @returns One or more chunks within `maxLength`, or `[text]` unchanged if it already fits.
 */
function splitMessageOnSpaces(text: string, maxLength: number): string[] {
  if (text.length <= maxLength) return [text];
  const trimmed = text.trim();
  const chunks: string[] = [];
  let startIndex = 0;
  while (startIndex < trimmed.length) {
    const guard = startIndex > 0 && leadingChatCommandChar(trimmed.slice(startIndex)) !== null;
    const budget = guard ? maxLength - CHAT_COMMAND_GUARD.length : maxLength;
    let spaceIndex = trimmed.lastIndexOf(' ', startIndex + budget);
    if (spaceIndex === -1 || spaceIndex <= startIndex || trimmed.length - startIndex <= budget) {
      spaceIndex = hardCutIndex(trimmed, startIndex + budget);
    }
    const chunk = trimmed.slice(startIndex, spaceIndex).trim();
    if (chunk.length) chunks.push(guard ? `${CHAT_COMMAND_GUARD}${chunk}` : chunk);
    startIndex = spaceIndex + (trimmed[spaceIndex] === ' ' ? 1 : 0);
  }
  return chunks;
}

/**
 * Sends `chunk` to `channel` via the underlying `ircv3` client directly, bypassing
 * `ChatClient#say()`. Twurple's `say()` runs every send through its own internal rate limiter,
 * which — unless the client is configured with a static `isAlwaysMod: true` — enforces a fixed
 * 1.2s-per-channel floor with no per-call override, regardless of the sender's actual moderator/
 * VIP/broadcaster status. That would silently re-impose a floor under exactly the privileged sends
 * {@link throttledTwitchSend} is meant to exempt from one, on top of whatever `twitchSendQueue.ts`
 * already decided — so `twitchSendQueue.ts` needs to be the only rate limiter on this path. Takes
 * an already-split chunk (see {@link splitMessageOnSpaces}, called by {@link sayInChannel} before
 * this) rather than splitting itself, so each chunk can be individually rate-limited — see
 * {@link sayInChannel}'s docs for why that matters.
 * @param c - The connected Twurple chat client (only its underlying `irc` client is used).
 * @param channel - Normalized Twitch channel name (without a leading `#`).
 * @param chunk - A single message chunk, already within Twitch's length limit.
 * @returns Nothing — sends are fire-and-forget over the IRC connection, like `IrcClient#say()` itself.
 */
function sendRawChatMessage(c: ChatClient, channel: string, chunk: string): void {
  c.irc.say(`#${channel}`, chunk);
}

/**
 * Sends `message` to a Twitch channel, throttled against Twitch's global per-account rate-limit
 * buckets (see {@link throttledTwitchSend}) so this shared entry point — used by every auto-posting
 * feature (custom commands, counters, timers, shoutouts, EventSub, etc.) — can never burst past
 * them, regardless of how many features fire at once or which channels they target. `message` is
 * split first (see {@link splitMessageOnSpaces}) and each chunk is run through its own
 * {@link throttledTwitchSend} call in order — bypassing `ChatClient#say()` (see
 * {@link sendRawChatMessage}'s docs for why) also bypasses its length-based splitting, and a
 * multi-chunk message must count as multiple real sends against the rate limit (including the
 * per-channel floor between them), not one, since Twitch itself receives one `PRIVMSG` per chunk.
 * Whether the bot is currently privileged (moderator/VIP/broadcaster) in the target channel is
 * re-checked live (see {@link isPrivilegedInChannel}) right before each chunk's send actually
 * runs, not when it's queued, since a chunk may sit behind others for a while — the same reason
 * the connection itself is rechecked below rather than trusted from before queueing.
 * @param channel - Twitch channel to send to (normalized before sending).
 * @param message - Message text to send.
 * @param stillWanted - Asked when a chunk reaches the front of the queue; false drops it and the rest.
 * @param onSent - Called after each chunk goes out, so a caller can tell a message that was partly posted from one
 *   that never was.
 * @returns Resolves once every chunk has actually been sent, in order, or has been dropped.
 * @throws If `channel` doesn't normalize to a valid channel name, or the client isn't connected
 *   (checked before queueing and again before each chunk's send actually runs, since the
 *   connection can drop while a chunk is waiting behind others in the global queue). A chunk that
 *   throws aborts any remaining chunks — the rejection propagates without sending the rest.
 */
export async function sayInChannel(
  channel: string, message: string, stillWanted?: () => Promise<boolean>, onSent?: () => void,
): Promise<void> {
  const normalized = normalizeTwitchChannelName(channel);
  if (!normalized) throw new Error(`[Twitch] Invalid channel name: ${channel}`);
  if (!client || !connected) throw new Error(`[Twitch] Cannot send message — not connected`);
  for (const chunk of splitMessageOnSpaces(message, MAX_MESSAGE_LENGTH)) {
    const sent = await throttledTwitchSend(normalized, () => isPrivilegedInChannel(normalized), () => {
      if (!client || !connected) throw new Error(`[Twitch] Cannot send message — not connected`);
      sendRawChatMessage(client, normalized, chunk);
      onSent?.();
      return Promise.resolve();
    }, stillWanted);
    if (!sent) return;
  }
}

/**
 * Calls `client.quit()` — which itself returns `void` and reports completion only via the
 * `onDisconnect` event — wrapped in a promise that resolves once that event fires. Also returns
 * `unbind` so a caller that gives up waiting (e.g. on a timeout) can remove the listener itself —
 * mirroring `connectAndWait`'s equivalent timeout-cleanup path in `startTwitchBot`.
 * @param c - The Twurple chat client to disconnect.
 * @returns `promise`, resolved once `onDisconnect` has fired, and `unbind` to remove the
 *   `onDisconnect` listener without waiting for it to fire.
 */
function quitAndWait(c: ChatClient): { promise: Promise<void>; unbind: () => void } {
  let listener: { unbind: () => void };
  const promise = new Promise<void>((resolve) => {
    listener = c.onDisconnect(() => { listener.unbind(); resolve(); });
    c.quit();
  });
  /** Removes the `onDisconnect` listener registered above without waiting for it to fire. */
  const unbind = (): void => { listener.unbind(); };
  return { promise, unbind };
}

/**
 * Chains successive {@link restartTwitchBot} calls so they run one at a time — see that
 * function's doc for why.
 */
let restartChain: Promise<void> = Promise.resolve();

/**
 * Stops and restarts the Twitch chat client, serialized behind a module-level promise chain so
 * overlapping calls (e.g. the owner submitting the `/admin/bot-auth` connect form twice, or from
 * two tabs) can't both call {@link stopTwitchBot} before either calls {@link startTwitchBot}.
 * Without this, `stopTwitchBot`/`startTwitchBot` assign the same module-level `client`/listener
 * references, so an overlapping pair would silently overwrite them mid-flight: the first
 * `ChatClient` gets abandoned still connected (nothing left holds a reference to stop it), while
 * its `RefreshingAuthProvider` keeps trying to refresh in the background — harmlessly dropped at
 * the DB level by the `connection_id` compare-and-swap (see `twitchBotAuthProvider.ts`'s
 * `buildBotAuthProvider`), but the orphaned IRC connection itself is never closed.
 * @returns Resolves once this restart's `startTwitchBot()` has settled; rejects if it throws.
 */
export function restartTwitchBot(): Promise<void> {
  const next = restartChain.then(async () => {
    await stopTwitchBot();
    await startTwitchBot();
  });
  // Swallow so one failed restart doesn't permanently poison the chain for later callers — each
  // caller still observes its own rejection via the `next` promise returned to it.
  restartChain = next.catch(() => {});
  return next;
}

/**
 * Stops the Twitch bot: disconnects the Twurple chat client (marking channels
 * disconnected if the disconnect itself fails or doesn't settle within
 * {@link DISCONNECT_TIMEOUT_MS}), tears down the client reference, and
 * clears channel-membership and privilege state.
 * @returns Resolves once shutdown is complete.
 */
export async function stopTwitchBot(): Promise<void> {
  connected = false;
  setConnected(false);
  recordTwitchChatConnected(false);
  if (client) {
    const { promise, unbind } = quitAndWait(client);
    try {
      await withTimeout(promise, DISCONNECT_TIMEOUT_MS, 'Twitch disconnect');
    } catch (err) {
      log.warn('Error during disconnect:', err);
      // withTimeout() abandons the promise rather than cancelling it — its onDisconnect
      // listener would otherwise stay live on the (about-to-be-discarded) client.
      unbind();
      getActiveChannels().forEach((ch) => { setTwitchChannel(ch, false); });
    }
    // Unbind every listener startTwitchBot() registered on this client too — see
    // teardownTwitchListeners for why a late event on this discarded client must not reach any of them.
    teardownTwitchListeners(client);
    client = null;
    setChatClient(null);
  }
  clearMembershipState();
  clearPrivilegeState();
  log.info('Disconnected.');
}
