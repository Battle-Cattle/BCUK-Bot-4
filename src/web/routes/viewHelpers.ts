import fs from 'fs';
import path from 'path';
import type { Request, Response } from 'express';
import type { SessionUser } from '../../types/express';
import { getStreamerByDiscordId, type DbStreamerEventSub } from '../../db';
import { getSessionUser } from '../session';

const VIEWS_DIR = path.join(__dirname, '../../../views');
let knownViews: Set<string> | undefined;

/**
 * Lazily reads and caches the set of view names from the `.ejs` files under `views/`.
 * @returns The view names (filenames without `.ejs`), read from disk on first call.
 */
function getKnownViews(): Set<string> {
  if (!knownViews) {
    knownViews = new Set(
      fs.readdirSync(VIEWS_DIR)
        .filter((f) => f.endsWith('.ejs'))
        .map((f) => f.slice(0, -'.ejs'.length)),
    );
  }
  return knownViews;
}

/**
 * Keys that must never appear in `renderView`'s `data` argument. EJS before v7 copied
 * option-named keys (e.g. `filename`, `async`, `delimiter`) from the template data straight
 * into its compile options, a known EJS option-injection class of SSTI. EJS 7 no longer does,
 * but the EJS compile-option names stay blocked as defence in depth, so a template engine
 * downgrade or swap can't silently reopen that hole. `__proto__`/`constructor`/`prototype` are
 * blocked against prototype pollution of the object EJS reads its options from.
 */
const RESERVED_RENDER_DATA_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'cache',
  'filename',
  'views',
  'root',
  'client',
  'escape',
  'compileDebug',
  'debug',
  'delimiter',
  'openDelimiter',
  'closeDelimiter',
  'strict',
  '_with',
  'localsName',
  'rmWhitespace',
  'outputFunctionName',
  'async',
  'destructuredLocals',
  'context',
  'scope',
  'beautify',
  'includer',
  // EJS's `renderFile` still reads a `settings` key on the data object (where Express puts its
  // app settings): `settings.views` sets the include lookup path and `settings['view cache']`
  // turns on template caching. Blocking `settings` stops a caller overriding either. (EJS
  // before v7 also copied `settings['view options']` into its options unfiltered.)
  'settings',
]);

/**
 * Whether `value` is a plain object: an object literal (prototype `Object.prototype`) or one made
 * with `Object.create(null)`. Arrays, class instances (e.g. `Date`, `Map`) and primitives are not.
 * @param value - The value to check.
 * @returns True for a plain object, narrowing `value` to `object`.
 */
function isPlainObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Renders an EJS view after checking `view` against the actual `.ejs` files present
 * under `views/`. Throws if `view` isn't a real template, so a template name can never
 * be attacker-controlled or silently mistyped. Also validates `data`: it must be a plain
 * object and must not contain any key in {@link RESERVED_RENDER_DATA_KEYS}, preventing a
 * caller from ever smuggling EJS compile-option or prototype-pollution keys into the
 * render call.
 * @param res - Express response object.
 * @param view - Name of the view to render (without the `.ejs` extension).
 * @param data - Template data: a plain object of template variables, forwarded to `res.render`
 *   unchanged once validated. Anything else (array, class instance such as a `Date`, primitive,
 *   `null`) throws.
 */
export function renderView(res: Response, view: string, data?: unknown): void {
  if (!getKnownViews().has(view)) {
    throw new Error(`renderView: unknown view "${view}"`);
  }
  if (data !== undefined) {
    // Typed `unknown` so this guard is a real check: it narrows `data` to a plain object and
    // also catches a caller passing loosely-typed (`any`) data or a class instance such as a Date.
    if (!isPlainObject(data)) {
      throw new Error('renderView: data must be a plain object');
    }
    for (const key of Object.keys(data)) {
      if (RESERVED_RENDER_DATA_KEYS.has(key)) {
        throw new Error(`renderView: data contains reserved key "${key}"`);
      }
    }
  }
  res.render(view, data);
}

/**
 * Renders the `error` EJS view with the given HTTP status and message.
 * @param res - Express response object.
 * @param status - HTTP status code to set.
 * @param message - Human-readable error message shown to the user.
 * @param sessionUser - Current session user, or `undefined` if unauthenticated.
 */
export function renderError(
  res: Response,
  status: number,
  message: string,
  sessionUser: SessionUser | undefined,
): void {
  res.status(status);
  // The app puts the session's token on every signed-in request; the nav's Logout form posts it.
  const csrfToken = (res.locals.csrfToken as string | undefined) ?? '';
  renderView(res, 'error', { message, user: sessionUser ?? null, csrfToken });
}

/**
 * Looks up `key` in a page's `error`-code-to-message map, falling back to a generic
 * "An error occurred (<key>)" message for an unrecognized code (e.g. a stale bookmark or a
 * code from a since-removed error path) rather than showing nothing.
 * @param messages The page's `error` query-param code-to-message map.
 * @param key The `error` query-param value to look up.
 * @returns The friendly message for `key`, or a generic fallback if `key` isn't in `messages`.
 */
export function getFriendlyErrorMessage(messages: Record<string, string>, key: string): string {
  return Object.prototype.hasOwnProperty.call(messages, key)
    ? messages[key]!
    : `An error occurred (${key}).`;
}

/**
 * Loads the requesting user's streamer record, redirecting to `notAStreamerRedirectPath`
 * if they aren't one. Shared by every streamer-scoped admin page (channel points, overlay
 * settings), each of which passes its own not-a-streamer error redirect so the pages stay
 * decoupled from one another.
 * @param req - Express request; reads `session.user.discordId`.
 * @param res - Express response, used to redirect on failure.
 * @param notAStreamerRedirectPath - Full redirect target (path + query string) to use when
 *   the requester has no streamer record.
 * @returns The streamer record, or `null` if the response has already been redirected.
 */
export async function requireStreamer(
  req: Request,
  res: Response,
  notAStreamerRedirectPath: string,
): Promise<DbStreamerEventSub | null> {
  const streamer = await getStreamerByDiscordId(getSessionUser(req).discordId);
  if (!streamer) {
    res.redirect(notAStreamerRedirectPath);
    return null;
  }
  return streamer;
}
