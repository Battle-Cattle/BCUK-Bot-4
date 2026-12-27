import { Request, Response } from 'express';
import type { Client } from 'discord.js';
import { getApprovedGuildIdsForKey, isKeyApprovedForGuild } from '../../db';
import { getActiveGuildForUser } from '../../discord/voicePresence';
import { getDiscordClient } from '../../discord/discordClientStore';
import { createLogger } from '../../shared/logger';

const log = createLogger('Streamdeck');

/**
 * Returns the ready Discord client, or sends a 503 JSON error response and returns
 * null if the client isn't connected yet. Consolidates the "Discord client not ready"
 * check duplicated across the REST API and Streamdeck voice/SFX routes.
 * @param res - Express response, used to send the 503 when the client isn't ready.
 * @returns The ready Discord client, or null if a 503 response was already sent.
 */
export function getReadyDiscordClientOrRespond(res: Response): Client | null {
  const client = getDiscordClient();
  if (!client) {
    res.status(503).json({ ok: false, error: 'Discord client not ready' });
    return null;
  }
  return client;
}

/**
 * Resolves which guild a voice-channel ID belongs to, or null if the channel
 * doesn't exist / isn't a guild channel.
 * @param client - The bot's Discord client, used to fetch the channel.
 * @param channelId - Discord snowflake of the voice channel.
 * @returns Discord snowflake of the channel's guild, or null when the fetch fails or it isn't a guild channel.
 */
export async function resolveGuildIdFromChannelId(client: Client, channelId: string): Promise<string | null> {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel || !('guildId' in channel)) return null;
    return channel.guildId;
  } catch {
    return null;
  }
}

/**
 * Confirms the request's API key is approved for `guildId`, sending a generic
 * 403 and returning false if not. Shared by every Streamdeck route so
 * approval denial always produces the same response. A failed approval lookup
 * sends a JSON 500 rather than rejecting, which Express would turn into the
 * panel's HTML error page.
 * @param req - Request whose `apiKey` was set by `requireStreamdeckPermission`.
 * @param res - Response used to send the 403 or 500.
 * @param guildId - Discord snowflake of the guild the action targets.
 * @returns True when the key is approved for the guild, false after sending a 403 or 500.
 */
export async function ensureGuildApproved(req: Request, res: Response, guildId: string): Promise<boolean> {
  let approved: boolean;
  try {
    approved = await isKeyApprovedForGuild(req.apiKey!.id, guildId);
  } catch (err) {
    log.error(`Failed to check key approval for guild ${guildId}:`, err);
    res.status(500).json({ ok: false, error: 'Database error' });
    return false;
  }
  if (!approved) {
    res.status(403).json({ ok: false, error: 'Key not approved for this guild' });
    return false;
  }
  return true;
}

/**
 * Confirms the request's API key is approved for at least one guild, sending a 403 and returning
 * false if not. The gate for Stream Deck routes that aren't tied to one guild (the SFX list,
 * streamer-scoped routes, the shared video overlay): a key that is only pending, denied or
 * revoked everywhere, or whose owner has no guild membership left, is refused.
 * `getApprovedGuildIdsForKey` already drops guilds the owner is no longer a member of. A failed
 * lookup sends a JSON 500 rather than rejecting, as {@link ensureGuildApproved} does.
 * @param req - Request whose `apiKey` was set by `requireStreamdeckPermission`.
 * @param res - Response used to send the 403 or 500.
 * @returns True when the key is approved for some guild, false after sending a 403 or 500.
 */
export async function ensureKeyApprovedAnywhere(req: Request, res: Response): Promise<boolean> {
  let approvedGuildIds: string[];
  try {
    approvedGuildIds = await getApprovedGuildIdsForKey(req.apiKey!.id);
  } catch (err) {
    log.error('Failed to check key approval:', err);
    res.status(500).json({ ok: false, error: 'Database error' });
    return false;
  }
  if (approvedGuildIds.length === 0) {
    res.status(403).json({ ok: false, error: 'Key not approved for any guild' });
    return false;
  }
  return true;
}

/**
 * Resolves the guild a channel-scoped Streamdeck action (join/leave) should
 * target from the request's own `channelId`, and confirms the key is approved
 * for that guild. Sends the appropriate error response and returns null on
 * any failure.
 * @param req - Request whose `apiKey` was set by `requireStreamdeckPermission`.
 * @param res - Response used to send the 400, 403 or 500.
 * @param client - The bot's Discord client, used to fetch the channel.
 * @param channelId - Discord snowflake of the voice channel from the request.
 * @returns Discord snowflake of the approved guild, or null after an error response was sent.
 */
export async function resolveChannelGuildOrRespond(req: Request, res: Response, client: Client, channelId: string): Promise<string | null> {
  const guildId = await resolveGuildIdFromChannelId(client, channelId);
  if (!guildId) {
    res.status(400).json({ ok: false, error: 'Unknown voice channel' });
    return null;
  }
  return (await ensureGuildApproved(req, res, guildId)) ? guildId : null;
}

/**
 * Resolves the guild a presence-scoped Streamdeck action (e.g. play SFX)
 * should target: wherever the key owner currently has a live voice-channel
 * connection, since a Discord account can only be in one voice channel across
 * every server at a time. Sends the appropriate error response and returns
 * null on any failure.
 * @param req - Request whose `apiKey` was set by `requireStreamdeckPermission`.
 * @param res - Response used to send the 503, 403 or 500.
 * @param client - The bot's Discord client, used to find the owner's voice connection.
 * @returns Discord snowflake of the approved guild, or null after an error response was sent.
 */
export async function resolvePresenceGuildOrRespond(req: Request, res: Response, client: Client): Promise<string | null> {
  const guildId = getActiveGuildForUser(client, req.apiKey!.discordId);
  if (!guildId) {
    res.status(503).json({ ok: false, error: 'Not currently connected to a voice channel in any server' });
    return null;
  }
  return (await ensureGuildApproved(req, res, guildId)) ? guildId : null;
}
