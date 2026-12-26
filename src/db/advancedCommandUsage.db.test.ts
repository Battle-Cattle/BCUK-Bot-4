import { describe, it, expect } from 'vitest';
import { getPool } from './pool';
import { adjustBalance, getBalance } from './loyaltyPoints';
import { listRecentAdvancedCommandUsage, resolveAdvancedCommandUsage, spendAndRecordAdvancedCommandUsage, type NewAdvancedCommandUsage } from './advancedCommandUsage';
import { insertRow } from '../test-utils/realDbRows';

// The paid-use charge and its refund against a real MySQL (npm run test:db): the points and the
// usage row change together or not at all, which only a real server's transaction shows.

/**
 * Creates a streamer with a command and a viewer holding `balance` points.
 * @param balance - The viewer's starting balance.
 * @returns A usage to record, plus the streamer's id.
 */
async function setup(balance: number): Promise<{ streamerId: number; usage: NewAdvancedCommandUsage }> {
  const streamerId = Number((await insertRow('streamer')).id);
  const commandId = Number((await insertRow('advanced_command', { streamer_id: streamerId })).id);
  await adjustBalance(streamerId, 'viewer', balance);
  return {
    streamerId,
    usage: {
      eventId: `evt-${streamerId}-${Math.random()}`, commandId, streamerId, commandName: 'Hydrate', source: 'chat',
      twitchUsername: 'viewer', pointsSpent: 100, streamStartedAt: null, status: 'pending',
    },
  };
}

/**
 * Counts the usage rows recorded for an event.
 * @param eventId - The event's id.
 * @returns How many rows exist.
 */
async function usageRows(eventId: string): Promise<number> {
  const [rows] = await getPool().execute<import('mysql2/promise').RowDataPacket[]>(
    'SELECT COUNT(*) AS n FROM advanced_command_usage WHERE event_id = ?', [eventId],
  );
  return Number(rows[0]!.n); // COUNT(*) of one event's rows: a bounded small number
}

describe('spendAndRecordAdvancedCommandUsage (real MySQL)', () => {
  it('spends the points and records the row together', async () => {
    const { streamerId, usage } = await setup(500);

    expect(await spendAndRecordAdvancedCommandUsage(usage)).toBe(400);

    expect(await getBalance(streamerId, 'viewer')).toBe(400);
    expect(await usageRows(usage.eventId)).toBe(1);
  });

  it('leaves the balance untouched when the insert fails', async () => {
    const { streamerId, usage } = await setup(500);

    await expect(spendAndRecordAdvancedCommandUsage({ ...usage, commandId: 999_999_999 })).rejects.toThrow();

    expect(await getBalance(streamerId, 'viewer')).toBe(500);
    expect(await usageRows(usage.eventId)).toBe(0);
  });

  it('records nothing and returns null when the viewer cannot afford it', async () => {
    const { streamerId, usage } = await setup(30);

    expect(await spendAndRecordAdvancedCommandUsage(usage)).toBeNull();

    expect(await getBalance(streamerId, 'viewer')).toBe(30);
    expect(await usageRows(usage.eventId)).toBe(0);
  });
});

// listRecentAdvancedCommandUsage binds LIMIT ? through execute() (#1527).
describe('listRecentAdvancedCommandUsage (real MySQL)', () => {
  it('returns the newest uses, up to the bound limit', async () => {
    const { streamerId, usage } = await setup(500);
    await spendAndRecordAdvancedCommandUsage({ ...usage, eventId: `${usage.eventId}-a` });
    await spendAndRecordAdvancedCommandUsage({ ...usage, eventId: `${usage.eventId}-b` });

    const recent = await listRecentAdvancedCommandUsage(streamerId, 1);

    expect(recent.map((r) => r.eventId)).toEqual([`${usage.eventId}-b`]);
  });
});

/**
 * Reads the status of the usage row recorded for an event.
 * @param eventId - The event's id.
 * @returns The row's status.
 */
async function usageStatus(eventId: string): Promise<string> {
  const [rows] = await getPool().execute<import('mysql2/promise').RowDataPacket[]>(
    'SELECT status FROM advanced_command_usage WHERE event_id = ?', [eventId],
  );
  return String(rows[0]!.status); // every caller has just recorded the row
}

describe('resolveAdvancedCommandUsage (real MySQL)', () => {
  const refund = { status: 'refunded', refundReason: 'no_ack' } as const;

  it('gives the points back once, however often the use is resolved', async () => {
    const { streamerId, usage } = await setup(500);
    await spendAndRecordAdvancedCommandUsage(usage);

    expect(await resolveAdvancedCommandUsage(usage.eventId, refund)).toEqual({
      streamerId, commandName: 'Hydrate', twitchUsername: 'viewer', pointsSpent: 100,
    });
    expect(await resolveAdvancedCommandUsage(usage.eventId, refund)).toBeNull();

    expect(await getBalance(streamerId, 'viewer')).toBe(500);
    expect(await usageStatus(usage.eventId)).toBe('refunded');
  });

  it('credits once when two resolves run at the same time', async () => {
    const { streamerId, usage } = await setup(500);
    await spendAndRecordAdvancedCommandUsage(usage);

    const results = await Promise.all([
      resolveAdvancedCommandUsage(usage.eventId, refund),
      resolveAdvancedCommandUsage(usage.eventId, refund),
    ]);

    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect(await getBalance(streamerId, 'viewer')).toBe(500);
  });

  it('leaves the use pending when the credit fails', async () => {
    const { streamerId, usage } = await setup(500);
    await spendAndRecordAdvancedCommandUsage(usage);
    // A trigger is the only way to make the credit itself fail on a real server.
    await getPool().query(
      "CREATE TRIGGER fail_credit BEFORE UPDATE ON loyalty_points FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'credit refused'",
    );
    try {
      await expect(resolveAdvancedCommandUsage(usage.eventId, refund)).rejects.toThrow('credit refused');
    } finally {
      await getPool().query('DROP TRIGGER fail_credit');
    }

    expect(await usageStatus(usage.eventId)).toBe('pending');
    expect(await getBalance(streamerId, 'viewer')).toBe(400);
  });
});
