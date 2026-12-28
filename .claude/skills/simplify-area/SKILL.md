---
name: simplify-area
description: Read-only simplification review of one BCUK Bot 4 feature, read end to end across layers, for duplication, dead options and code, rules spread across layers and leaky boundaries. Files at most one "Simplify:" chore issue per run, with evidence and a behaviour-preserving plan. Use when asked to simplify or review the design of a feature, and on the weekly review's feature turn.
---

# Simplification review of one feature

The other checks judge a function, a file or a diff. This one asks whether a feature's design still makes sense. **It changes no code**: the only output is at most one issue (split into sub-issues if it needs it). #1684 (channel points) is the worked example.

## 1. Choose one feature

A **feature** is something a user would name (channel points, shared overlay, custom commands), not a folder. Use the one asked for. On a scheduled run, take it from the "Features" table in the rotation tracker (#1281): one never reviewed, otherwise the one reviewed longest ago. Add the table, or a missing feature, if it isn't there.

Search first: if an open `Simplify:` issue already covers the feature, add new evidence to it as a comment and file nothing.

## 2. Read it end to end

- Find every layer it touches: `views/` and `public/`, `src/web/routes/`, `src/twitch/`, `src/discord/`, `src/commands/`, `src/audio/`, `src/db/`, `migrations/`.
- Read its source in full, not by search hits. Read tests only to learn what behaviour is pinned down.
- Run `npm run report:test-only` and check the entries in the feature's files: it lists exports that nothing in production uses. Many are deliberate test hooks, so confirm each one before counting it.

## 3. Look for

- **Duplication:** the same rule, check or mapping written in more than one place.
- **Dead options and code:** settings nothing reads, branches nothing reaches, queries only tests call.
- **Rules spread across layers:** adding one rule would mean editing several handlers.
- **Leaky boundaries:** a layer that knows another's internals, or business rules inside route handlers or views.
- **Stacked safeguards:** two locks, caches or checks where one does the job.

Check each finding against the source before reporting it. A lower complexity score alone is not a finding: a change must mean a reader opens fewer files or holds fewer ideas.

## 4. File the result

At most one issue per run, titled `Simplify: <feature>` (with the longer topic after a colon if useful), with the `chore` type, `severity:low` and `area:*` labels, and Priority and Effort set (`issue-management`). Its body has:

- **Problem:** the findings, each with its files as evidence.
- **Expected change:** a behaviour-preserving plan, what is deleted or moved first. Split it into sub-issues if one PR can't hold it (`issue-management`; ask `advisor` for the split).
- **Acceptance criteria**, including what proves behaviour did not change.
- **Scope:** what is left out. Bugs found on the way are filed on their own (`issue-management`, Out-of-scope findings), not folded in, since mixing them in loses the proof of no behaviour change.
- ``checked against `main` @ `<sha>` ``.

If nothing is worth changing, file no issue and say so. On a scheduled run, record the feature, date, commit and issue number (or "none") in the #1281 "Features" table either way.
