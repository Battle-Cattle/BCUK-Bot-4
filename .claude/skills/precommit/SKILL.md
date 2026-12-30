---
name: precommit
description: Runs BCUK Bot 4's "ALWAYS - Before Committing" checks on the current branch - typecheck, the tests for what changed (or the full suite when shared infrastructure changed), the self-tests of changed skills and ESLint on changed files. Use before every commit in this repo.
---

# Pre-commit checks

This is the procedure behind `CLAUDE.md`'s "ALWAYS: Before Committing". CI remains the gate.

1. **Node 24.** If `node -v` isn't 24.x, switch first (`CLAUDE.md` "Node/npm version"). The script refuses to run on another major.

2. **Run the checks:**

   ```bash
   node .claude/skills/precommit/precommit.mjs          # add --full to force the full suite
   node .claude/skills/precommit/precommit.mjs --quick  # typecheck + lint only, for work-in-progress commits
   ```

   **`--quick` vs full.** A quick pass records the tree for `git commit` only, so intermediate commits cost seconds. The push hook needs a full (non-`--quick`) pass on exactly the tree being pushed, so run the full check once before the push (or before each push of a fix round), not on every commit.

   It fetches `origin/main` and runs `npm run typecheck`, then the tests, then any skill self-tests, then ESLint, reporting every failure rather than stopping at the first:
   - **Tests:** the full `npm test` when anything the branch changes (committed, staged, unstaged or untracked) is shared infrastructure: `src/db.ts`, `migrations/`, `DATABASE-SCHEMA.md`, `src/shared/`, `src/test-utils/`, `package(-lock).json`, a `tsconfig*`/`vitest*`/`eslint*`/`stylelint*` file, or `.claude/hooks/` or this skill's folder (`src/workflowGuard.test.ts` runs those as child processes, so `--changed` can't link them). That includes test-only changes under those paths. Otherwise `npx vitest run --changed origin/main`.
   - **Shell-script tests:** `npm run test:scripts` (the `SCRIPT_TESTS` list in `vitest.config.mts`: `deploy.sh`, backup/restore, the systemd installer, `src/workflowGuard.test.ts`; `npm test` leaves them out because they spawn real processes and take most of its time). It runs on every full run, and when the branch changes `deploy.sh`, `deploy/`, `scripts/`, `.claude/settings.json` or one of those test files, since `--changed` can't link them to what they spawn. Not run with `--quick`.
   - **Skill self-tests:** `node --test .claude/skills/<name>/selftest.mjs` for each skill folder the branch changes that has one (they're outside Vitest's `src/**` include). One that loads Playwright is skipped, with a note, where the pre-installed Playwright isn't available.
   - **ESLint:** every `.ts`/`.js`/`.mjs`/`.mts` file the branch adds or changes, measured from the merge base so files that only changed on `main` aren't linted.
   - **CSS lint:** `npm run lint:css`, when the branch changes a `public/` stylesheet or the Stylelint config. It runs with `--quick` too.

   - **Coverage:** every source file needs at least 80% line coverage (`vitest.config.mts`, `LINE_COVERAGE_MIN`; #1692). A full run fails on a file under it; a `tests (changed)` run can't check it, so CI does. **That is the only coverage requirement.** The run also prints the lines the branch adds under `src/` that no test ran, for information: in a file at or above 80% they need no test. A behaviour change still needs one (`CLAUDE.md` "Tests"). When the shell-script tests run too (`npm run test:scripts:coverage`), their report is merged with the main one, so a line only they reach isn't listed; when they didn't run in this pass, the report says so, because such lines show up as uncovered then. It is advice, not a failure: lines only `npm run test:db` reaches show as uncovered here.

   - **Qlty smells:** on a full run, lists what the Qlty CLI finds in the files the branch changes: file and function complexity, functions with many returns, duplication (`.qlty/qlty.toml`). It is Qlty's own analysis, so there is no estimate or threshold here to keep in step. `qlty.mjs` downloads a pinned, checksum-verified CLI into `~/.cache/bcuk-bot/` the first time. Advice, not a failure: fix what the branch adds before pushing. If it says it couldn't run the check, say so in the report.

   Don't run these commands by hand instead: only the script records a pass. Not `npx tsc` (`CLAUDE.md` "TypeScript 6 + 7").

3. **On failure:** fix it yourself when it's in code you just wrote. Hand a batch of lint/JSDoc findings in several files to the `lint-docs-fixer` subagent with the file paths and the eslint output, then review its diff. Rerun step 2 until it passes.

4. **Commit what was checked.** On a pass the script records a hash of the working tree it checked (tracked and untracked files, minus ignored ones) in `.git/claude-workflow/precommit.json`. The commit hook (`.claude/hooks/workflow-guard.mjs`) allows `git commit` only while the working tree still matches it, so any edit after a pass, even to a test file, needs another run. Commit in a Bash call of its own (`git add` before it is fine): the hook checks the tree from before the command line runs. If files change while the checks run, nothing is recorded.

5. If a migration or a DB module's SQL changed and Docker is available, also run `npm run test:db`; otherwise say it's left to CI.

6. **Race and ordering tests:** prove a new test of ordering, queueing or races fails with the fix removed (mutate it and run it once). A one-microtask wait passed without the queue until it became a macrotask wait (#1486).

7. **A Qlty comment that names no file** ("High total complexity"): with the PR's head checked out, run `node .claude/skills/precommit/qlty.mjs`, which lists every smell by file (add file paths to narrow it). What to do with the result, and when to ask the owner instead, is in `drive-pr` "File complexity".

Report the scope the script chose and each check's result in one or two lines.
