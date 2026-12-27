import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import { getTokenStatus, issueToken, revokeToken } from './companionTokens';
import { insertRow } from '../test-utils/realDbRows';

// issueToken against a real MySQL (npm run test:db): re-issuing leaves the old key revoked and one active.

/** The user's keys, oldest first. */
async function keys(discordId: string): Promise<mysql.RowDataPacket[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT key_hash, revoked_at FROM api_key WHERE discord_id = ? ORDER BY id', [discordId],
  );
  return rows;
}

describe('issueToken (real MySQL)', () => {
  it('adds an active token after a revocation, leaving the old one revoked', async () => {
    const discordId = String((await insertRow('user')).discord_id);
    await issueToken(discordId);
    await revokeToken(discordId);
    expect(await getTokenStatus(discordId)).toMatchObject({ hasToken: false });

    await issueToken(discordId);

    expect(await getTokenStatus(discordId)).toMatchObject({ hasToken: true });
    const rows = await keys(discordId);
    expect(rows.map((r) => r.revoked_at === null)).toEqual([false, true]);
    expect(rows[1]!.key_hash).not.toBe(rows[0]!.key_hash);
  });

  it('leaves one active token when two are issued at once', async () => {
    const discordId = String((await insertRow('user')).discord_id);
    await issueToken(discordId);

    await Promise.all([issueToken(discordId), issueToken(discordId)]);

    expect((await keys(discordId)).filter((r) => r.revoked_at === null)).toHaveLength(1);
  });
});
