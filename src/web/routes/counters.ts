import { createLogger } from '../../shared/logger';
import { Router, type Response } from 'express';
import {
  addCounter,
  CounterNotFoundError,
  getCountersForGuild,
  isCounterCommandTaken,
  removeCounter,
  resetCounterCurrentValue,
  updateCounter,
} from '../../db';
import { csrfProtection } from '../csrf';
import { requireFormGuild, GUILD_CHANGED_ERROR } from '../formGuild';
import { requireGuildContext, requireMod, requireManager } from '../middleware';
import { getCurrentGuildId } from '../session';
import { normalizeRequiredText, normalizeSingleTokenRequiredText, parsePositiveIntId, parseCheckboxField, filterQueryParam } from './validation';
import { renderView } from './viewHelpers';
import { logAndRedirectError, handleReservedOrConflictCommandError, renderOrError, redirectWithError } from './errorHandling';

const log = createLogger('Web');
const router = Router();

/** `handleReservedOrConflictCommandError` options scoped to the counters admin page. */
const COUNTER_WRITE_ERROR_OPTIONS = { basePath: '/counters', conflictErrorCode: 'duplicate_command' };

/** How {@link runCounterWrite} reports a failed write: the log prefix and the `?error=` code. */
interface CounterWriteFailure {
  /** Prefix for the logged error. */
  logLabel: string;
  /** `?error=` code for an unexpected failure. */
  errorCode: 'add_failed' | 'update_failed' | 'remove_failed' | 'reset_failed';
}

/**
 * Runs one counter write and redirects with its outcome, mapping the errors every counter route
 * shares: a missing counter to `counter_not_found`, a reserved/conflicting command to its code,
 * and anything else to `failure.errorCode` (logged).
 * @param res - Express response to redirect.
 * @param failure - The log prefix and error code for an unexpected failure.
 * @param write - Does the write; resolves to an `?error=` code to redirect with, or undefined on success.
 * @param successPath - Where to redirect on success.
 * @returns Resolves once the response has been redirected.
 */
async function runCounterWrite(
  res: Response,
  failure: CounterWriteFailure,
  write: () => Promise<string | undefined>,
  successPath = '/counters',
): Promise<void> {
  let errorCode: string | undefined;
  try {
    errorCode = await write();
  } catch (err) {
    if (err instanceof CounterNotFoundError) return redirectWithError(res, '/counters', 'counter_not_found');
    if (handleReservedOrConflictCommandError(err, res, COUNTER_WRITE_ERROR_OPTIONS)) return;
    return logAndRedirectError({ res, log, ...failure, err, basePath: '/counters' });
  }
  if (errorCode) return redirectWithError(res, '/counters', errorCode);
  res.redirect(successPath);
}

const KNOWN_ERRORS = new Set([
  'missing_fields',
  'same_commands',
  'duplicate_command',
  'counter_not_found',
  'reserved_command',
  'invalid_id',
  'add_failed',
  'update_failed',
  'remove_failed',
  'reset_failed',
  GUILD_CHANGED_ERROR,
]);

type CounterFormValidationResult =
  | {
      error: null;
      triggerCommand: string;
      checkCommand: string;
      message: string;
      incrementMessage: string;
      resetYearly: boolean;
      isPublic: boolean;
    }
  | {
      error: 'missing_fields' | 'same_commands';
    };

/**
 * Validates and normalizes a counter add/edit form submission.
 * @param rawForm Raw `req.body` fields.
 * @returns The normalized fields on success, or an `error` code (`missing_fields` if any
 *   required field is blank, `same_commands` if the trigger and check commands match).
 */
function validateAndNormalizeCounterForm(
  rawForm: Record<string, string | undefined>,
): CounterFormValidationResult {
  const normalizedTriggerCommand = normalizeSingleTokenRequiredText(rawForm.trigger_command);
  const normalizedCheckCommand = normalizeSingleTokenRequiredText(rawForm.check_command);
  const normalizedMessage = normalizeRequiredText(rawForm.message);
  const normalizedIncrementMessage = normalizeRequiredText(rawForm.increment_message);
  const resetYearly = parseCheckboxField(rawForm.reset_yearly);
  const isPublic = parseCheckboxField(rawForm.is_public);

  if (!normalizedTriggerCommand || !normalizedCheckCommand || !normalizedMessage || !normalizedIncrementMessage) {
    return { error: 'missing_fields' };
  }

  if (normalizedTriggerCommand === normalizedCheckCommand) {
    return { error: 'same_commands' };
  }

  return {
    error: null,
    triggerCommand: normalizedTriggerCommand,
    checkCommand: normalizedCheckCommand,
    message: normalizedMessage,
    incrementMessage: normalizedIncrementMessage,
    resetYearly,
    isPublic,
  };
}

/**
 * GET /counters — renders the counters page listing the current guild's counters.
 * @param req - Express request; reads `req.session.user`, `error`, and `reset`
 *   query params, and the current guild from session.
 * @param res - Express response; renders the `counters` view, or a 500 error page
 *   if loading counters fails.
 */
router.get('/counters', requireGuildContext, csrfProtection, async (req, res) => {
  await renderOrError({ res, log, logLabel: 'Counters page error:', sessionUser: req.session.user, errorMessage: 'Failed to load counters page.' }, async () => {
    const guildId = getCurrentGuildId(req);
    const counters = await getCountersForGuild(guildId);

    renderView(res, 'counters', {
      user: req.session.user,
      counters,
      publicPagePath: counters.some((counter) => counter.is_public) ? `/counters-list/${guildId}` : null,
      csrfToken: req.csrfToken(),
      error: filterQueryParam(req.query.error, KNOWN_ERRORS),
      reset: req.query.reset === '1',
    });
  });
});

/**
 * POST /counters/add — creates a new counter with a trigger command, check command,
 * increment/check messages, yearly-reset flag and public flag, in the current guild.
 * @param req - Express request; reads `trigger_command`, `check_command`, `message`,
 *   `increment_message`, `reset_yearly`, `is_public`, and `guild_id` (the guild the form was
 *   rendered for; a mismatch redirects with `guild_changed`) from `req.body`.
 * @param res - Express response; redirects to `/counters` on success, or to
 *   `/counters?error=<code>` for validation failures (`missing_fields`,
 *   `same_commands`, `duplicate_command`, `reserved_command`) or a DB failure
 *   (`add_failed`).
 */
router.post('/counters/add', requireGuildContext, requireMod, csrfProtection, requireFormGuild('/counters'), async (req, res) => {
  const guildId = getCurrentGuildId(req);
  const form = validateAndNormalizeCounterForm(req.body as Record<string, string | undefined>);
  if (form.error) {
    return redirectWithError(res, '/counters', form.error);
  }

  await runCounterWrite(res, { logLabel: 'Add counter error:', errorCode: 'add_failed' }, async () => {
    if (await isCounterCommandTaken(guildId, [form.triggerCommand, form.checkCommand])) return 'duplicate_command';
    await addCounter(guildId, {
      triggerCommand: form.triggerCommand,
      checkCommand: form.checkCommand,
      message: form.message,
      incrementMessage: form.incrementMessage,
      resetYearly: form.resetYearly,
      isPublic: form.isPublic,
    });
    return undefined;
  });
});

/**
 * POST /counters/update — updates an existing counter's commands, messages, and
 * yearly-reset and public flags. The counter must belong to the current guild.
 * @param req - Express request; reads `id`, `trigger_command`, `check_command`,
 *   `message`, `increment_message`, `reset_yearly`, `is_public`, and `was_public` (the box as the
 *   form was rendered: an unchanged box leaves the stored flag alone) from `req.body`.
 * @param res - Express response; redirects to `/counters` on success, or to
 *   `/counters?error=<code>` for validation failures (`missing_fields`,
 *   `same_commands`, `invalid_id`, `duplicate_command`, `reserved_command`), if the
 *   counter doesn't exist in this guild (`counter_not_found`), or the update fails
 *   (`update_failed`).
 */
router.post('/counters/update', requireGuildContext, requireMod, csrfProtection, async (req, res) => {
  const guildId = getCurrentGuildId(req);
  const { id } = req.body as Record<string, string | undefined>;

  const parsedId = parsePositiveIntId(id);
  const form = validateAndNormalizeCounterForm(req.body as Record<string, string | undefined>);
  const wasPublic = parseCheckboxField((req.body as Record<string, string | undefined>).was_public);
  if (form.error) {
    return redirectWithError(res, '/counters', form.error);
  }

  if (parsedId === null) {
    return redirectWithError(res, '/counters', 'invalid_id');
  }

  await runCounterWrite(res, { logLabel: 'Update counter error:', errorCode: 'update_failed' }, async () => {
    if (await isCounterCommandTaken(guildId, [form.triggerCommand, form.checkCommand], parsedId)) return 'duplicate_command';
    await updateCounter(guildId, {
      id: parsedId,
      triggerCommand: form.triggerCommand,
      checkCommand: form.checkCommand,
      message: form.message,
      incrementMessage: form.incrementMessage,
      resetYearly: form.resetYearly,
      // Only a box the user changed is written, so a stale form can't undo someone else's change.
      isPublic: form.isPublic === wasPublic ? null : form.isPublic,
    });
    return undefined;
  });
});

/**
 * POST /counters/remove — deletes a counter. The counter must belong to the current guild.
 * @param req - Express request; reads `id` from `req.body`.
 * @param res - Express response; redirects to `/counters` on success, or to
 *   `/counters?error=<code>` if `id` is malformed (`invalid_id`), the counter
 *   doesn't exist in this guild (`counter_not_found`), or the delete fails (`remove_failed`).
 */
router.post('/counters/remove', requireGuildContext, requireMod, csrfProtection, async (req, res) => {
  const guildId = getCurrentGuildId(req);
  const { id } = req.body as { id?: string };
  const parsedId = parsePositiveIntId(id);

  if (parsedId === null) {
    return redirectWithError(res, '/counters', 'invalid_id');
  }

  await runCounterWrite(res, { logLabel: 'Remove counter error:', errorCode: 'remove_failed' }, async () => {
    await removeCounter(guildId, parsedId);
    return undefined;
  });
});

/**
 * POST /counters/reset/:id — resets a counter's current value back to zero
 * (Manager+). The counter must belong to the current guild.
 * @param req - Express request; reads the `id` route param.
 * @param res - Express response; redirects to `/counters?reset=1` on success, or
 *   to `/counters?error=<code>` if `id` is malformed (`invalid_id`), the counter
 *   doesn't exist in this guild (`counter_not_found`), or the reset fails (`reset_failed`).
 */
router.post('/counters/reset/:id', requireGuildContext, requireManager, csrfProtection, async (req, res) => {
  const guildId = getCurrentGuildId(req);
  const parsedId = parsePositiveIntId(req.params.id);
  if (parsedId === null) {
    return redirectWithError(res, '/counters', 'invalid_id');
  }

  await runCounterWrite(res, { logLabel: 'Reset counter error:', errorCode: 'reset_failed' }, async () => {
    await resetCounterCurrentValue(guildId, parsedId);
    return undefined;
  }, '/counters?reset=1');
});

export default router;
