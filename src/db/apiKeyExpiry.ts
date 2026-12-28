// When an API key expires: `inactivity_days` after its last activity. The one place that says so, as
// SQL over the `api_key` columns, so the lookup, the panel and the cleanup can't disagree.

/** When the key expires, by the database's clock. */
export const EXPIRES_AT = 'last_used_at + INTERVAL inactivity_days DAY';

/** True (1) for a key that has expired. */
export const IS_EXPIRED = `${EXPIRES_AT} <= NOW()`;

/** True (1) once `last_used_at` is old enough to be worth writing again. */
export const IS_STALE = 'last_used_at <= NOW() - INTERVAL 1 HOUR';
