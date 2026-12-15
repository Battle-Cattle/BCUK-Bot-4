import { normalizeCommand } from './commandStringUtils';

export interface BuiltInCommandMeta {
  description: string;
}

/**
 * Registry of built-in commands. Add an entry here whenever a new hardcoded
 * command is introduced so it is automatically protected from being claimed as
 * a custom command or counter trigger.
 */
export const BUILT_IN_COMMANDS: Readonly<Record<string, BuiltInCommandMeta>> = {
  '!multi': { description: 'Posts a multitwitch.tv link for the active stream group' },
  '!so': { description: 'Posts a Twitch shoutout for a named streamer (mod/broadcaster only)' },
  '!321': { description: 'Starts a 3-2-1 countdown in Twitch chat' },
  '!clip': { description: 'Clips the live Twitch stream and posts the clip link (replies with a short error when it fails)' },
  '!followage': { description: 'Posts how long a viewer (or a named user) has followed the Twitch channel' },
  '!points': { description: "Posts a viewer's loyalty-points balance, or the leaderboard" },
  '!gamble': { description: 'Bets loyalty points on a coin flip' },
};

export const RESERVED_BUILT_IN_COMMANDS: ReadonlySet<string> = new Set(Object.keys(BUILT_IN_COMMANDS));

/** Thrown when a trigger string collides with a reserved built-in command (see {@link BUILT_IN_COMMANDS}). */
export class ReservedCommandError extends Error {
  constructor(trigger: string) {
    super(`'${trigger}' is a reserved built-in command and cannot be used as a custom command trigger.`);
    this.name = 'ReservedCommandError';
  }
}

/**
 * Throws {@link ReservedCommandError} if `trigger` (trimmed, lowercased) matches a built-in command.
 * @param trigger - Command string to check, e.g. `!help`.
 */
export function assertNotReservedCommand(trigger: string): void {
  const normalized = normalizeCommand(trigger) ?? '';
  if (RESERVED_BUILT_IN_COMMANDS.has(normalized)) {
    throw new ReservedCommandError(normalized);
  }
}
