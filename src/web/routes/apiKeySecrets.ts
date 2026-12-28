// Showing a new API key secret: it is only shown once, but a form sent twice gets the same one back.
import { isApiKeyVersionCurrent, type NewKeySecret } from '../../db';

// A double click sends a form twice. For a short time the same form gets the same secret back,
// rather than an error page that hides the only copy. After that, the form's marker refuses it.
const RESHOW_WINDOW_MS = 10_000;
const recentSecrets = new Map<string, NewKeySecret>();

/**
 * Test-only: forgets every just-made secret.
 * @internal
 */
export function __resetRecentSecretsForTests(): void {
  recentSecrets.clear();
}

/**
 * Keeps a just-made secret for {@link RESHOW_WINDOW_MS}.
 * @param form - Identifies the owner and the form that made it.
 * @param made - The secret to re-show.
 */
function rememberSecret(form: string, made: NewKeySecret): void {
  recentSecrets.set(form, made);
  setTimeout(() => {
    if (recentSecrets.get(form) === made) recentSecrets.delete(form);
  }, RESHOW_WINDOW_MS).unref();
}

/**
 * Makes a secret once per form: a repeat within the window gets the same one back, as long as the key
 * still has it. Call only inside the user's mutation queue.
 * @param discordId - Discord snowflake of the key owner.
 * @param form - Identifies the form that was submitted.
 * @param make - Creates or replaces the secret.
 * @returns The secret to show.
 */
export async function secretOnce(discordId: string, form: string, make: () => Promise<NewKeySecret>): Promise<NewKeySecret> {
  const cacheKey = `${discordId}:${form}`;
  const recent = recentSecrets.get(cacheKey);
  if (recent && await isApiKeyVersionCurrent(discordId, recent.id, recent.version)) return recent;
  const made = await make();
  rememberSecret(cacheKey, made);
  return made;
}
