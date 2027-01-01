import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ACCESS_LEVEL_MOCK } from '../../test-utils/accessLevelMock';

vi.mock('../../db', () => {
  class CommandConflictError extends Error {}
  class CounterNotFoundError extends Error {}
  class ReservedCommandError extends Error {}
  return {
    getCountersForGuild: vi.fn().mockResolvedValue([]),
    addCounter: vi.fn().mockResolvedValue(undefined),
    updateCounter: vi.fn().mockResolvedValue(undefined),
    removeCounter: vi.fn().mockResolvedValue(undefined),
    resetCounterCurrentValue: vi.fn().mockResolvedValue(undefined),
    isCounterCommandTaken: vi.fn().mockResolvedValue(false),
    CommandConflictError,
    CounterNotFoundError,
    ReservedCommandError,
    isMysqlDuplicateEntryError: vi.fn().mockReturnValue(false),
    AccessLevel: ACCESS_LEVEL_MOCK,
  };
});

const GUILD_ID = '900000000000000001';
vi.mock('../session', () => ({
  getCurrentGuildId: vi.fn(() => GUILD_ID),
}));

vi.mock('../csrf', () => ({
  csrfProtection: (req: any, res: any, next: any) => {
    req.csrfToken = () => 'test-csrf-token';
    next();
  },
}));

const { middlewareCallOrder } = vi.hoisted(() => ({ middlewareCallOrder: [] as string[] }));
vi.mock('../middleware', () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  requireGuildContext: (_req: any, _res: any, next: any) => { middlewareCallOrder.push('requireGuildContext'); next(); },
  requireMod: (_req: any, _res: any, next: any) => { middlewareCallOrder.push('requireMod'); next(); },
  requireManager: (_req: any, _res: any, next: any) => { middlewareCallOrder.push('requireManager'); next(); },
}));

vi.mock('../../shared/logger', () => ({
  createLogger: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

import supertest from 'supertest';
import router from './counters';
import {
  getCountersForGuild,
  addCounter,
  updateCounter,
  removeCounter,
  resetCounterCurrentValue,
  isCounterCommandTaken,
  isMysqlDuplicateEntryError,
  CommandConflictError,
  CounterNotFoundError,
  ReservedCommandError,
} from '../../db';
import { AccessLevel } from '../../db';
import { buildTestApp } from '../../test-utils/expressTestApp';

/** Builds a supertest-ready app: the counters router with a stubbed session and a render mock that sends `rendered:<view>` (locals ignored). */
function buildApp() {
  return buildTestApp({
    router,
    bodyParser: 'urlencoded',
    sessionUser: { discord_id: '1', discord_name: 'TestUser', access_level: AccessLevel.MANAGER },
    mockRender: 'text',
  });
}

const VALID_ADD = {
  guild_id: '900000000000000001',
  trigger_command: '!hits',
  check_command: '!count',
  message: 'Count: %d',
  increment_message: 'Now %d!',
};

const VALID_UPDATE = {
  id: '42',
  trigger_command: '!hits',
  check_command: '!count',
  message: 'Count: %d',
  increment_message: 'Now %d!',
};

beforeEach(() => {
  vi.clearAllMocks();
  middlewareCallOrder.length = 0;
  vi.mocked(getCountersForGuild).mockResolvedValue([]);
  vi.mocked(addCounter).mockResolvedValue(undefined);
  vi.mocked(updateCounter).mockResolvedValue(undefined);
  vi.mocked(removeCounter).mockResolvedValue(undefined);
  vi.mocked(resetCounterCurrentValue).mockResolvedValue(undefined);
  vi.mocked(isCounterCommandTaken).mockResolvedValue(false);
  vi.mocked(isMysqlDuplicateEntryError).mockReturnValue(false);
});

// --- GET /counters ---

describe('GET /counters', () => {
  it('renders the counters view with the current guild\'s counters', async () => {
    const counters = [{ id: 1, trigger_command: '!hits', check_command: '!count' }];
    vi.mocked(getCountersForGuild).mockResolvedValue(counters as any);

    const res = await supertest(buildApp()).get('/counters');

    expect(res.status).toBe(200);
    expect(res.text).toBe('rendered:counters');
    expect(getCountersForGuild).toHaveBeenCalledWith(GUILD_ID);
  });

  it('renders a 500 error page when loading counters fails', async () => {
    vi.mocked(getCountersForGuild).mockRejectedValue(new Error('db down'));

    const res = await supertest(buildApp()).get('/counters');

    expect(res.status).toBe(500);
    expect(res.text).toBe('rendered:error');
  });
});

// --- POST /counters/add ---

describe('POST /counters/add', () => {
  it('runs requireGuildContext before requireMod, so a demoted session is re-checked with a fresh access level', async () => {
    await supertest(buildApp()).post('/counters/add').type('form').send(VALID_ADD);
    expect(middlewareCallOrder).toEqual(['requireGuildContext', 'requireMod']);
  });

  it('1. redirects ?error=missing_fields when trigger_command is absent', async () => {
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send({ guild_id: GUILD_ID, check_command: '!count', message: 'Count: %d', increment_message: 'Now %d!' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=missing_fields');
  });

  it('2. redirects ?error=missing_fields when check_command is absent', async () => {
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send({ guild_id: GUILD_ID, trigger_command: '!hits', message: 'Count: %d', increment_message: 'Now %d!' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=missing_fields');
  });

  it('3. redirects ?error=same_commands when trigger_command === check_command', async () => {
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send({ guild_id: GUILD_ID, trigger_command: '!hits', check_command: '!hits', message: 'Count: %d', increment_message: 'Now %d!' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=same_commands');
  });

  it('4. redirects ?error=missing_fields when trigger_command contains whitespace', async () => {
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send({ ...VALID_ADD, trigger_command: '!hi there' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=missing_fields');
  });

  it('5. redirects ?error=duplicate_command when isCounterCommandTaken returns true', async () => {
    vi.mocked(isCounterCommandTaken).mockResolvedValue(true);
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send(VALID_ADD);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=duplicate_command');
  });

  it('6. redirects ?error=reserved_command when addCounter throws ReservedCommandError', async () => {
    vi.mocked(addCounter).mockRejectedValue(new ReservedCommandError('reserved'));
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send(VALID_ADD);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=reserved_command');
  });

  it('7. redirects ?error=duplicate_command when addCounter throws CommandConflictError', async () => {
    vi.mocked(addCounter).mockRejectedValue(new CommandConflictError(['conflict']));
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send(VALID_ADD);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=duplicate_command');
  });

  it('8. redirects ?error=duplicate_command when isMysqlDuplicateEntryError returns true', async () => {
    vi.mocked(addCounter).mockRejectedValue(new Error('ER_DUP_ENTRY'));
    vi.mocked(isMysqlDuplicateEntryError).mockReturnValue(true);
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send(VALID_ADD);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=duplicate_command');
  });

  it('9. redirects ?error=add_failed when addCounter throws unknown error', async () => {
    vi.mocked(addCounter).mockRejectedValue(new Error('unknown db error'));
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send(VALID_ADD);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=add_failed');
  });

  it('10. redirects /counters on valid form data', async () => {
    const res = await supertest(buildApp())
      .post('/counters/add')
      .type('form')
      .send(VALID_ADD);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters');
  });

  it('scopes the duplicate-command check and the insert to the current guild', async () => {
    await supertest(buildApp()).post('/counters/add').type('form').send(VALID_ADD);
    expect(isCounterCommandTaken).toHaveBeenCalledWith(GUILD_ID, ['!hits', '!count']);
    expect(addCounter).toHaveBeenCalledWith(GUILD_ID, {
      triggerCommand: '!hits', checkCommand: '!count', message: 'Count: %d', incrementMessage: 'Now %d!', resetYearly: false, isPublic: false,
    });
  });
});

describe('the public counters flag', () => {
  it.each([
    ['/counters/add', VALID_ADD, addCounter],
    ['/counters/update', VALID_UPDATE, updateCounter],
  ] as const)('%s passes a ticked box through as isPublic', async (url, form, write) => {
    await supertest(buildApp()).post(url).type('form').send({ ...form, is_public: 'on' });

    expect(write).toHaveBeenCalledWith(GUILD_ID, expect.objectContaining({ isPublic: true }));
  });

  it.each([
    ['ticking the box', { is_public: 'on', was_public: '' }, true],
    ['unticking the box', { was_public: 'on' }, false],
    ['leaving it ticked', { is_public: 'on', was_public: 'on' }, null],
    ['leaving it unticked', { was_public: '' }, null],
  ])('an update %s sends isPublic %s', async (_name, fields, isPublic) => {
    await supertest(buildApp()).post('/counters/update').type('form').send({ ...VALID_UPDATE, ...fields });

    expect(updateCounter).toHaveBeenCalledWith(GUILD_ID, expect.objectContaining({ isPublic }));
  });

  it('refuses an add from a form rendered for another server', async () => {
    const res = await supertest(buildApp()).post('/counters/add').type('form').send({ ...VALID_ADD, guild_id: '2' });

    expect(res.headers.location).toBe('/counters?error=guild_changed');
    expect(addCounter).not.toHaveBeenCalled();
  });

  it.each([
    ['links to the public page', true, `/counters-list/${GUILD_ID}`],
    ['has no link when every counter is private', false, null],
  ])('%s', async (_name, isPublic, publicPagePath) => {
    vi.mocked(getCountersForGuild).mockResolvedValue([{ id: 1, is_public: isPublic }] as never);
    const app = buildTestApp({
      router,
      bodyParser: 'urlencoded',
      sessionUser: { discord_id: '1', discord_name: 'TestUser', access_level: AccessLevel.MANAGER },
      mockRender: 'nested',
    });

    const res = await supertest(app).get('/counters');

    expect(res.body.locals.publicPagePath).toBe(publicPagePath);
  });
});

// --- POST /counters/update ---

describe('POST /counters/update', () => {
  it('runs requireGuildContext before requireMod, so a demoted session is re-checked with a fresh access level', async () => {
    await supertest(buildApp()).post('/counters/update').type('form').send(VALID_UPDATE);
    expect(middlewareCallOrder).toEqual(['requireGuildContext', 'requireMod']);
  });

  it('11. redirects ?error=missing_fields when required fields are absent', async () => {
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send({ id: '42' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=missing_fields');
  });

  it('12. redirects ?error=invalid_id when id is non-numeric', async () => {
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send({ ...VALID_UPDATE, id: 'abc' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=invalid_id');
  });

  it('13. redirects ?error=same_commands when trigger_command === check_command', async () => {
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send({ ...VALID_UPDATE, trigger_command: '!same', check_command: '!same' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=same_commands');
  });

  it('14. redirects ?error=counter_not_found when updateCounter throws CounterNotFoundError', async () => {
    vi.mocked(updateCounter).mockRejectedValue(new CounterNotFoundError(1));
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send(VALID_UPDATE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=counter_not_found');
  });

  it('15. redirects ?error=reserved_command when updateCounter throws ReservedCommandError', async () => {
    vi.mocked(updateCounter).mockRejectedValue(new ReservedCommandError('reserved'));
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send(VALID_UPDATE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=reserved_command');
  });

  it('redirects ?error=duplicate_command without updating when isCounterCommandTaken returns true', async () => {
    vi.mocked(isCounterCommandTaken).mockResolvedValue(true);
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send(VALID_UPDATE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=duplicate_command');
    expect(updateCounter).not.toHaveBeenCalled();
  });

  it('redirects ?error=update_failed when updateCounter throws unknown error', async () => {
    vi.mocked(updateCounter).mockRejectedValue(new Error('unknown db error'));
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send(VALID_UPDATE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=update_failed');
  });

  it('16. redirects /counters on valid update', async () => {
    const res = await supertest(buildApp())
      .post('/counters/update')
      .type('form')
      .send(VALID_UPDATE);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters');
  });

  it('scopes the duplicate-command check and the update to the current guild', async () => {
    await supertest(buildApp()).post('/counters/update').type('form').send(VALID_UPDATE);
    expect(isCounterCommandTaken).toHaveBeenCalledWith(GUILD_ID, ['!hits', '!count'], 42);
    expect(updateCounter).toHaveBeenCalledWith(GUILD_ID, {
      id: 42, triggerCommand: '!hits', checkCommand: '!count', message: 'Count: %d', incrementMessage: 'Now %d!', resetYearly: false, isPublic: null,
    });
  });
});

// --- POST /counters/remove ---

describe('POST /counters/remove', () => {
  it('runs requireGuildContext before requireMod, so a demoted session is re-checked with a fresh access level', async () => {
    await supertest(buildApp()).post('/counters/remove').type('form').send({ id: '5' });
    expect(middlewareCallOrder).toEqual(['requireGuildContext', 'requireMod']);
  });

  it('17. redirects ?error=invalid_id when id is non-numeric', async () => {
    const res = await supertest(buildApp())
      .post('/counters/remove')
      .type('form')
      .send({ id: 'notanumber' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=invalid_id');
  });

  it('18. redirects ?error=counter_not_found when removeCounter throws CounterNotFoundError', async () => {
    vi.mocked(removeCounter).mockRejectedValue(new CounterNotFoundError(1));
    const res = await supertest(buildApp())
      .post('/counters/remove')
      .type('form')
      .send({ id: '5' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=counter_not_found');
  });

  it('redirects ?error=remove_failed when removeCounter throws unknown error', async () => {
    vi.mocked(removeCounter).mockRejectedValue(new Error('unknown db error'));
    const res = await supertest(buildApp())
      .post('/counters/remove')
      .type('form')
      .send({ id: '5' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=remove_failed');
  });

  it('19. redirects /counters on valid remove', async () => {
    const res = await supertest(buildApp())
      .post('/counters/remove')
      .type('form')
      .send({ id: '5' });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters');
  });

  it('scopes the delete to the current guild', async () => {
    await supertest(buildApp()).post('/counters/remove').type('form').send({ id: '5' });
    expect(removeCounter).toHaveBeenCalledWith(GUILD_ID, 5);
  });
});

// --- POST /counters/reset/:id ---

describe('POST /counters/reset/:id', () => {
  it('runs requireGuildContext before requireManager, so a demoted session is re-checked with a fresh access level', async () => {
    await supertest(buildApp()).post('/counters/reset/7');
    expect(middlewareCallOrder).toEqual(['requireGuildContext', 'requireManager']);
  });

  it('20. redirects ?error=invalid_id when :id is non-numeric', async () => {
    const res = await supertest(buildApp())
      .post('/counters/reset/notanumber');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=invalid_id');
  });

  it('redirects ?error=counter_not_found when resetCounterCurrentValue throws CounterNotFoundError', async () => {
    vi.mocked(resetCounterCurrentValue).mockRejectedValue(new CounterNotFoundError(7));
    const res = await supertest(buildApp()).post('/counters/reset/7');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=counter_not_found');
  });

  it('redirects ?error=reset_failed when resetCounterCurrentValue throws unknown error', async () => {
    vi.mocked(resetCounterCurrentValue).mockRejectedValue(new Error('unknown db error'));
    const res = await supertest(buildApp()).post('/counters/reset/7');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?error=reset_failed');
  });

  it('21. redirects /counters?reset=1 on valid reset', async () => {
    const res = await supertest(buildApp())
      .post('/counters/reset/7');
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/counters?reset=1');
  });

  it('scopes the reset to the current guild', async () => {
    await supertest(buildApp()).post('/counters/reset/7');
    expect(resetCounterCurrentValue).toHaveBeenCalledWith(GUILD_ID, 7);
  });
});
