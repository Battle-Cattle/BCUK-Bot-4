// Asking to use API keys in a server, shared by the API Keys page and the app consent page.
import { requestServerAccess } from '../db';
import { runStreamdeckKeyGrant } from '../shared/streamdeckKeyQueue';
import { readCurrentAccessLevel } from './guildAccess';

/** This server's earlier request was denied by an Admin, so the user can't re-request it. */
export class RequestDeniedError extends Error {}

/**
 * Records a request to use keys in a server. Call only inside the user's mutation queue.
 * @param discordId - Requesting user's Discord snowflake.
 * @param guildId - The server.
 * @param since - `streamdeckKeyRevokeCount` from when the request was made: a revoke since then wins.
 * @returns Resolves once the request is recorded.
 * @throws {RequestDeniedError} when an earlier request was denied; an `Error` when the user has left the server.
 */
export async function applyAccessRequest(discordId: string, guildId: string, since: number): Promise<void> {
  // Read here, not from the session: a demotion or removal may have committed while this waited.
  const accessLevel = await readCurrentAccessLevel(discordId, guildId);
  if (accessLevel === null) throw new Error('API access request rejected: no longer a member of this server');
  const status = await runStreamdeckKeyGrant(discordId, guildId, since, () => requestServerAccess(discordId, accessLevel, guildId));
  if (status === 'denied') throw new RequestDeniedError('API access request rejected: previous request was denied');
}
