import { AccessLevel } from '../shared/accessLevel';

/**
 * Stand-in for `AccessLevel` in `vi.mock('.../db/users', ...)` factories. It is the production object itself
 * (from the dependency-free `src/shared/accessLevel.ts`), so it cannot drift from `src/db/users.ts` and loading
 * it needs neither `DISCORD_TOKEN` nor a DB.
 */
export const ACCESS_LEVEL_MOCK = AccessLevel;
