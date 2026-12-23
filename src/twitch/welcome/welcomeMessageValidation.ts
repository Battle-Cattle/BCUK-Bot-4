// What a viewer may set as their welcome message (#1513). The bot posts it in chat under its own name, so it
// must not run a command, ping anyone or advertise a link.

/** Longest welcome message accepted, in characters. Shorter than Twitch's 500 so one welcome can't fill the chat. */
export const WELCOME_MESSAGE_MAX_LENGTH = 300;

/** Why a welcome message was rejected. */
export type WelcomeMessageProblem = 'empty' | 'too_long' | 'command' | 'link' | 'mention' | 'control_character';

/** The trimmed message when it is allowed, else why it isn't. */
export type WelcomeMessageCheck = { ok: true; message: string } | { ok: false; problem: WelcomeMessageProblem };

// Control characters, line and paragraph separators, and the bidi controls that reorder text on screen.
const CONTROL_CHARACTERS = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
// A scheme, a www. host, a name with a path, or a name ending in a common top-level domain. The list keeps
// "hi.there" allowed, and leaves out endings that are also everyday words (.it, .to, .in).
const LINK_PATTERNS = [
  /[a-z][a-z0-9+.-]*:\/\/|\bwww\.[\p{L}\p{N}]/iu,
  /[\p{L}\p{N}]\.[a-z]{2,}\//iu,
  /[\p{L}\p{N}]\.(?:com|net|org|edu|gov|dev|app|ai|io|co|uk|me|tv|gg|ly|gl|be|de|fr|es|nl|se|eu|ca|au|nz|ru|cn|jp|br|xyz|link|live|stream|chat|shop|store|online|site|club|fun|pro|tech|blog|page|info|biz)(?![\p{L}\p{N}])/iu,
];
// Something a reader would see: a message of only invisible characters counts as empty.
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** Each rule after the empty check, in the order they are reported. */
const RULES: readonly [WelcomeMessageProblem, (message: string) => boolean][] = [
  ['too_long', (m) => Array.from(m).length > WELCOME_MESSAGE_MAX_LENGTH],
  ['control_character', (m) => CONTROL_CHARACTERS.test(m)],
  // Twitch runs a message starting with / or . as a command; ! is the bot commands' prefix.
  ['command', (m) => /^[!/.]/.test(m)],
  ['mention', (m) => m.includes('@')],
  ['link', (m) => LINK_PATTERNS.some((pattern) => pattern.test(m))],
];

/**
 * Checks and trims the text a viewer typed for their welcome message.
 * @param input - The redemption's text input.
 * @returns The trimmed message, or the first rule it breaks.
 */
export function checkWelcomeMessage(input: string): WelcomeMessageCheck {
  const message = input.trim();
  if (!VISIBLE.test(message)) return { ok: false, problem: 'empty' };
  const broken = RULES.find(([, breaks]) => breaks(message));
  return broken ? { ok: false, problem: broken[0] } : { ok: true, message };
}
