// Bearer-token authentication for the API key routes (`/api/streamdeck`, `/api/companion`,
// `/api/key`): every route names the permission it needs, and a key only gets what it holds.
import { createHash } from 'node:crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { findActiveKeyByHash, touchApiKeys } from '../db';
import { createLogger } from '../shared/logger';
import type { ApiPermission } from '../shared/apiPermissions';
import { parseBearerToken } from './bearerToken';
import { streamdeckUserLimiter } from './rateLimits';

const log = createLogger('ApiKeys');

/** The permissions a route accepts: holding any one of them is enough. */
export type AcceptedPermissions = [ApiPermission, ...ApiPermission[]];

/** Set on a permission check, so the route-coverage test can read what each route requires. */
export const ACCEPTED_PERMISSIONS = Symbol('acceptedPermissions');

/** A permission check, tagged with the permissions it accepts. */
export type PermissionCheck = RequestHandler & { [ACCEPTED_PERMISSIONS]: AcceptedPermissions };

/**
 * Authenticates a request's `Bearer` key (scheme matched case-insensitively) by its SHA-256 hash
 * and stores it on `req.apiKey`. It identifies the caller only: permissions and server approval are
 * checked separately. Answers 401 for a missing, unknown or revoked key, 401 `key_expired` for one
 * unused for longer than its limit, and 500 if the lookup fails. Records the use without waiting.
 * @param req - Express request.
 * @param res - Express response, used for the 401 or 500; `res.locals.apiKeyExpired` marks an
 *   expired key, so it isn't counted as a guess by the failure limiters.
 * @param next - Called once `req.apiKey` is set.
 * @returns Resolves once `next()` or an error response has been issued.
 */
export async function authenticateApiKey(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = parseBearerToken(req.headers['authorization']);
  if (!token) {
    res.status(401).json({ ok: false, error: 'Unauthorized' });
    return;
  }
  const hash = createHash('sha256').update(token).digest('hex');
  try {
    const key = await findActiveKeyByHash(hash);
    if (!key) {
      res.status(401).json({ ok: false, error: 'Unauthorized' });
      return;
    }
    if (key.expired) {
      res.locals.apiKeyExpired = true;
      res.status(401).json({ ok: false, error: 'key_expired' });
      return;
    }
    const { id, discordId, permissions, stale } = key;
    if (stale) touchApiKeys([id]).catch((err: unknown) => log.warn('Failed to record API key use:', err));
    req.apiKey = { id, discordId, permissions, hash };
    next();
  } catch (err) {
    log.error('Failed to authenticate an API key:', err);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
}

/**
 * Builds the check that refuses an authenticated key holding none of `accepted`, with
 * `403 { ok: false, error: 'missing_permission', permission }` naming the first of them.
 * @param accepted - The permissions that let a key through.
 * @returns The tagged middleware; it must run after {@link authenticateApiKey}.
 */
function permissionCheck(accepted: AcceptedPermissions): PermissionCheck {
  /**
   * Passes a key that holds one of the accepted permissions.
   * @param req - Express request; `req.apiKey` is set by {@link authenticateApiKey}.
   * @param res - Express response, used for the 403.
   * @param next - Called when the key may use the route.
   */
  const check: RequestHandler = (req, res, next) => {
    if (accepted.some((permission) => req.apiKey!.permissions.includes(permission))) {
      next();
      return;
    }
    res.status(403).json({ ok: false, error: 'missing_permission', permission: accepted[0] });
  };
  return Object.assign(check, { [ACCEPTED_PERMISSIONS]: accepted });
}

/**
 * The middleware for a companion route: authentication, then the permission check.
 * @param accepted - The permissions that let a key through.
 * @returns The middlewares, to spread into the route.
 */
export function requireApiPermission(...accepted: AcceptedPermissions): RequestHandler[] {
  return [authenticateApiKey, permissionCheck(accepted)];
}

/**
 * The middleware for a Stream Deck route: authentication, the permission check, then the per-user
 * rate limit (which needs the key's owner). Checked first, so a key that may not use a route can't
 * spend the allowance of the owner's other keys.
 * @param accepted - The permissions that let a key through.
 * @returns The middlewares, to spread into the route.
 */
export function requireStreamdeckPermission(...accepted: AcceptedPermissions): RequestHandler[] {
  return [authenticateApiKey, permissionCheck(accepted), streamdeckUserLimiter];
}
