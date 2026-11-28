/** Dependency-free access ladder shared by the DB layer, the web panel and test mocks; keep it free of imports so tests can load it without the DB config. */
export const AccessLevel = {
  USER: 0,
  MOD: 1,
  MANAGER: 2,
  ADMIN: 3,
} as const;

/** Union of the numeric values in `AccessLevel`. */
export type AccessLevelValue = (typeof AccessLevel)[keyof typeof AccessLevel];
