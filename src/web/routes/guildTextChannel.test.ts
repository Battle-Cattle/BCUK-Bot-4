import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../discord/discordClientStore', () => ({ getDiscordClient: vi.fn() }));

import { DiscordAPIError } from '@discordjs/rest';
import { ChannelType, RESTJSONErrorCodes } from 'discord-api-types/v10';
import { checkGuildTextChannel } from './guildTextChannel';
import { getDiscordClient } from '../../discord/discordClientStore';

const GUILD = '900000000000000001';
const CHANNEL = '800000000000000001';
const fetchChannel = vi.fn();

/** Builds a Discord API error with the given HTTP status and code. */
function apiError(status: number, code: number): DiscordAPIError {
  return new DiscordAPIError({ message: 'x', code }, code, status, 'GET', '/channels/1', {});
}

beforeEach(() => {
  vi.clearAllMocks();
  fetchChannel.mockResolvedValue({ guildId: GUILD, type: ChannelType.GuildText });
  vi.mocked(getDiscordClient).mockReturnValue({ channels: { fetch: fetchChannel } } as never);
});

describe('checkGuildTextChannel', () => {
  it('accepts a text or announcement channel of the guild', async () => {
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBeNull();
    fetchChannel.mockResolvedValue({ guildId: GUILD, type: ChannelType.GuildAnnouncement });
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBeNull();
  });

  it.each(['abc', '123', '1'.repeat(21), ''])('rejects the malformed ID %j without asking Discord', async (id) => {
    await expect(checkGuildTextChannel(GUILD, id)).resolves.toBe('invalid_channel');
    expect(fetchChannel).not.toHaveBeenCalled();
  });

  it('says Discord is unavailable before the bot is connected', async () => {
    vi.mocked(getDiscordClient).mockReturnValue(null);
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('discord_unavailable');
  });

  it('rejects a channel of another guild, a voice channel, a thread and a missing channel', async () => {
    fetchChannel.mockResolvedValue({ guildId: 'other', type: ChannelType.GuildText });
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
    fetchChannel.mockResolvedValue({ guildId: GUILD, type: ChannelType.GuildVoice });
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
    fetchChannel.mockResolvedValue({ guildId: GUILD, type: ChannelType.PublicThread });
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
    fetchChannel.mockResolvedValue(null);
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
  });

  it('rejects a DM channel that has no guild', async () => {
    fetchChannel.mockResolvedValue({ type: ChannelType.DM });
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
  });

  it('counts an unknown channel and a missing-access answer as invalid', async () => {
    fetchChannel.mockRejectedValueOnce(apiError(404, RESTJSONErrorCodes.UnknownChannel));
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
    fetchChannel.mockRejectedValueOnce(apiError(403, RESTJSONErrorCodes.MissingAccess));
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).resolves.toBe('invalid_channel');
  });

  it('rethrows any other Discord error for the caller to handle', async () => {
    const err = apiError(500, 0);
    fetchChannel.mockRejectedValueOnce(err);
    await expect(checkGuildTextChannel(GUILD, CHANNEL)).rejects.toBe(err);
  });
});
