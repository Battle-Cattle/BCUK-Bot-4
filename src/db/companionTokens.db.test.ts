import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool, withTransaction } from './pool';
import { issueTokenOnConnection } from './companionTokens';
import { insertRow } from '../test-utils/realDbRows';
import { makeKey } from '../test-utils/apiKeyRows';

// App logins against a real MySQL (npm run test:db): which keys a login replaces.

/** One app login for the user. */
const logIn = (discordId: string) => withTransaction((conn) => issueTokenOnConnection(conn, discordId));

/** Ids of the user's unrevoked keys, oldest first. */
async function activeIds(discordId: string): Promise<number[]> {
  const [rows] = await getPool().execute<mysql.RowDataPacket[]>(
    'SELECT id FROM api_key WHERE discord_id = ? AND revoked_at IS NULL ORDER BY id', [discordId],
  );
  return rows.map((r) => Number(r.id));
}

describe('an app login (real MySQL)', () => {
  it('replaces the last login\'s key, leaving keys made on the panel', async () => {
    const discordId = String((await insertRow('user')).discord_id);
    const manual = await makeKey(discordId, ['companion.events']);
    const first = await logIn(discordId);
    expect(first.replacedKeyIds).toEqual([]);

    const second = await logIn(discordId);

    expect(second.replacedKeyIds).toHaveLength(1);
    const ids = await activeIds(discordId);
    expect(ids).toHaveLength(2);
    expect(ids).toContain(manual.id);
    expect(ids).not.toContain(second.replacedKeyIds[0]);
  });

  it('leaves one login key when two logins arrive at once', async () => {
    const discordId = String((await insertRow('user')).discord_id);
    await logIn(discordId);

    await Promise.all([logIn(discordId), logIn(discordId)]);

    expect(await activeIds(discordId)).toHaveLength(1);
  });
});
