import { describe, it, expect } from 'vitest';
import type mysql from 'mysql2/promise';
import { getPool } from './pool';
import {
  upsertPushSubscription, deletePushSubscriptionByHash, deleteUserPushSubscription,
  listOwnerPushSubscriptions, countPushSubscriptionsForUser, hashPushEndpoint, recordPushSubscriptionSuccess,
} from './pushSubscriptions';
import { insertRow } from '../test-utils/realDbRows';

// push_subscription against a real MySQL (npm run test:db): the upsert keys on the endpoint hash,
// the owner list joins on user.is_owner, and rows go with their user.

let counter = 0;
/** Builds a unique subscription input. */
function input() {
  counter += 1;
  return { endpoint: `https://push.example/${Date.now()}-${counter}`, p256dh: 'pk', auth: 'au', vapidKeyId: 'k1', userAgentLabel: 'Chrome' };
}

describe('push_subscription (real MySQL)', () => {
  it('re-subscribing the same endpoint replaces the keys, keeps one row and keeps created_at', async () => {
    const id = String((await insertRow('user')).discord_id);
    const sub = input();
    await upsertPushSubscription(id, sub);
    // Backdate created_at so an upsert that rewrote it would show (two upserts in one second would not).
    await getPool().execute("UPDATE push_subscription SET created_at = '2020-01-01 00:00:00' WHERE endpoint_hash = ?", [hashPushEndpoint(sub.endpoint)]);
    const [[first]] = await getPool().execute<mysql.RowDataPacket[]>('SELECT created_at FROM push_subscription WHERE endpoint_hash = ?', [hashPushEndpoint(sub.endpoint)]);

    await upsertPushSubscription(id, { ...sub, p256dh: 'pk2', auth: 'au2', vapidKeyId: 'k2' });

    const [rows] = await getPool().execute<mysql.RowDataPacket[]>('SELECT * FROM push_subscription WHERE endpoint_hash = ?', [hashPushEndpoint(sub.endpoint)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ p256dh: 'pk2', auth: 'au2', vapid_key_id: 'k2' });
    expect(rows[0]!.created_at).toEqual(first!.created_at);
    expect(await countPushSubscriptionsForUser(id, 'k2', 'other')).toBe(1);
  });

  it('moves the row to another user who subscribes with the same endpoint', async () => {
    const a = String((await insertRow('user')).discord_id);
    const b = String((await insertRow('user')).discord_id);
    const sub = input();
    await upsertPushSubscription(a, sub);
    await upsertPushSubscription(b, sub);
    expect(await countPushSubscriptionsForUser(a, 'k1', 'other')).toBe(0);
    expect(await countPushSubscriptionsForUser(b, 'k1', 'other')).toBe(1);
  });

  it('counts only rows under the current key, and leaves out the endpoint being subscribed', async () => {
    const id = String((await insertRow('user')).discord_id);
    const current = input();
    const rotatedOut = { ...input(), vapidKeyId: 'old' };
    const other = input();
    await upsertPushSubscription(id, current);
    await upsertPushSubscription(id, rotatedOut);
    await upsertPushSubscription(id, other);
    expect(await countPushSubscriptionsForUser(id, 'k1', 'none')).toBe(2);
    expect(await countPushSubscriptionsForUser(id, 'k1', hashPushEndpoint(current.endpoint))).toBe(1);
  });

  it('keeps the last success across an identical re-subscribe, and clears it when the keys, VAPID key or user change', async () => {
    const a = String((await insertRow('user')).discord_id);
    const b = String((await insertRow('user')).discord_id);
    const sub = input();
    const hash = hashPushEndpoint(sub.endpoint);
    /** The stored last success of the subscription. */
    const lastSuccess = async (): Promise<Date | null> => {
      const [[found]] = await getPool().execute<mysql.RowDataPacket[]>('SELECT last_success_at FROM push_subscription WHERE endpoint_hash = ?', [hash]);
      return found!.last_success_at as Date | null; // the row was upserted above
    };
    await upsertPushSubscription(a, sub);
    const [[stored]] = await getPool().execute<mysql.RowDataPacket[]>('SELECT id FROM push_subscription WHERE endpoint_hash = ?', [hash]);
    /** The identity the sender would hold for the subscription as first stored. */
    const sent = { id: stored!.id as string, endpointHash: hash, p256dh: sub.p256dh, auth: sub.auth, vapidKeyId: sub.vapidKeyId, discordId: a };
    for (const [user, next] of [[a, { ...sub, p256dh: 'x' }], [a, { ...sub, p256dh: sub.p256dh.toUpperCase() }], [a, { ...sub, auth: sub.auth.toUpperCase() }], [a, { ...sub, auth: 'x' }], [a, { ...sub, vapidKeyId: 'x' }], [b, sub]] as const) {
      await upsertPushSubscription(a, sub);
      await recordPushSubscriptionSuccess(sent);
      await upsertPushSubscription(a, { ...sub, userAgentLabel: 'Firefox' });
      expect(await lastSuccess()).not.toBeNull();
      await upsertPushSubscription(user, next);
      expect(await lastSuccess()).toBeNull();
      // A push sent to the old subscription and accepted late doesn't stamp its replacement.
      await recordPushSubscriptionSuccess(sent);
      expect(await lastSuccess()).toBeNull();
    }
    // Nor does it stamp the same subscription removed and stored again, which is a new row.
    await deletePushSubscriptionByHash(hash);
    await upsertPushSubscription(a, sub);
    await recordPushSubscriptionSuccess(sent);
    expect(await lastSuccess()).toBeNull();
  });

  it('lists only owner subscriptions', async () => {
    const owner = String((await insertRow('user', { is_owner: 1 })).discord_id);
    const other = String((await insertRow('user', { is_owner: 0 })).discord_id);
    const mine = input();
    await upsertPushSubscription(owner, mine);
    await upsertPushSubscription(other, input());
    const listed = await listOwnerPushSubscriptions();
    expect(listed.find((r) => r.endpoint === mine.endpoint)).toMatchObject({ discordId: owner, userAgentLabel: 'Chrome', lastSuccessAt: null });
    expect(listed.every((r) => r.discordId !== other)).toBe(true);
  });

  it('rejects a second row with the same endpoint hash', async () => {
    const id = String((await insertRow('user')).discord_id);
    const sub = input();
    await upsertPushSubscription(id, sub);
    const dup = insertRow('push_subscription', { discord_id: id, endpoint_hash: hashPushEndpoint(sub.endpoint) });
    // Check the code, not instanceof: the error comes from another realm under vmThreads.
    await expect(dup).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('stops listing a user once they are no longer the owner', async () => {
    const owner = String((await insertRow('user', { is_owner: 1 })).discord_id);
    const sub = input();
    await upsertPushSubscription(owner, sub);
    expect((await listOwnerPushSubscriptions()).some((r) => r.endpoint === sub.endpoint)).toBe(true);
    await getPool().execute('UPDATE `user` SET is_owner = 0 WHERE discord_id = ?', [owner]);
    expect((await listOwnerPushSubscriptions()).some((r) => r.endpoint === sub.endpoint)).toBe(false);
    expect(await countPushSubscriptionsForUser(owner, 'k1', 'other')).toBe(1);
  });

  it("deleteUserPushSubscription won't touch another user's row; delete-by-hash will", async () => {
    const a = String((await insertRow('user')).discord_id);
    const b = String((await insertRow('user')).discord_id);
    const sub = input();
    const hash = hashPushEndpoint(sub.endpoint);
    await upsertPushSubscription(a, sub);
    expect(await deleteUserPushSubscription(b, hash)).toBe(false);
    expect(await countPushSubscriptionsForUser(a, 'k1', 'other')).toBe(1);
    expect(await deletePushSubscriptionByHash(hash)).toBe(true);
    expect(await deletePushSubscriptionByHash(hash)).toBe(false);
  });

  it('deletes a user\'s subscriptions with the user', async () => {
    const id = String((await insertRow('user')).discord_id);
    await upsertPushSubscription(id, input());
    await getPool().execute('DELETE FROM `user` WHERE discord_id = ?', [id]);
    expect(await countPushSubscriptionsForUser(id, 'k1', 'other')).toBe(0);
  });
});
