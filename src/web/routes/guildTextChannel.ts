import { DiscordAPIError } from '@discordjs/rest';
import { ChannelType } from 'discord-api-types/v10';
import { getDiscordClient } from '../../discord/discordClientStore';
import { isDiscordNotFoundError } from '../../discord/discordUtils';
import type { StreamsErrorCode } from './streamsErrors';

/** A Discord snowflake channel ID — 17–20 decimal digits. */
const DISCORD_CHANNEL_ID_RE = /^\d{17,20}$/;

/** Channel types announcements may be posted in: a server's text or announcement channels. */
const ANNOUNCEMENT_CHANNEL_TYPES: ReadonlySet<ChannelType> = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement]);

/**
 * Confirms `channelId` is a text or announcement channel in `guildId`, so a Manager can
 * only point a Discord post (a stream group's live message, a `!clip` link) at a channel in the
 * guild they're managing (the bot later posts there via `client.channels.fetch`).
 * Threads and voice channels are rejected even though discord.js reports them as
 * text-based (`isTextBased()` only checks for a message manager).
 * A not-found or missing-access fetch counts as an invalid channel; any other
 * Discord error is rethrown for the caller's catch-and-redirect.
 * @param guildId - The session's current guild ID.
 * @param channelId - The trimmed `discord_channel` form value.
 * @returns `null` when valid, otherwise the error code to redirect with
 *   (`invalid_channel`, or `discord_unavailable` before the bot is connected).
 */
export async function checkGuildTextChannel(guildId: string, channelId: string): Promise<StreamsErrorCode | null> {
  if (!DISCORD_CHANNEL_ID_RE.test(channelId)) return 'invalid_channel';
  const client = getDiscordClient();
  if (!client) return 'discord_unavailable';
  let channel;
  try {
    channel = await client.channels.fetch(channelId);
  } catch (err) {
    if (!isDiscordNotFoundError(err) && !(err instanceof DiscordAPIError && err.status === 403)) throw err;
    channel = null; // not found or no access: treated as an invalid channel below
  }
  if (!channel || !('guildId' in channel) || channel.guildId !== guildId) return 'invalid_channel';
  return ANNOUNCEMENT_CHANNEL_TYPES.has(channel.type) ? null : 'invalid_channel';
}
