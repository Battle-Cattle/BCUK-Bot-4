import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { AccessLevel } from '../shared/accessLevel';
import { ACCESS_LEVEL_MOCK } from './accessLevelMock';

describe('ACCESS_LEVEL_MOCK', () => {
  it('is the production AccessLevel object, so it cannot drift', () => {
    expect(ACCESS_LEVEL_MOCK).toBe(AccessLevel);
  });

  it('pins the ladder values', () => {
    expect(AccessLevel).toEqual({ USER: 0, MOD: 1, MANAGER: 2, ADMIN: 3 });
  });

  it('src/db/users.ts re-exports AccessLevel from the shared module instead of defining its own', () => {
    const source = readFileSync(join(__dirname, '../db/users.ts'), 'utf8');
    expect(source).toMatch(/export \{ AccessLevel \} from '\.\.\/shared\/accessLevel'/);
    expect(source).not.toMatch(/export const AccessLevel\b/);
  });
});
