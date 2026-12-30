---
name: issue-management
description: BCUK Bot 4's rules for GitHub issues - severity labels vs the Priority and Effort fields, splitting large issues into sub-issues, and keeping issues up to date. Use when creating, triaging, splitting, rechecking or closing an issue in this repo.
---

# GitHub Issues

Every issue has three independent ratings:

- **Severity = impact**: how much it matters if it's never done (or how bad the bug is). It's a label: `severity:critical`/`severity:high`/`severity:medium`/`severity:low`. Titles don't need a severity prefix. Add a type label too (`bug`, `feature`, `enhancement`, `chore`, `documentation`, `security`, …). `feature` is a capability that doesn't exist yet; `enhancement` improves an existing user-facing feature; `chore` is internal cleanup, refactoring, tooling or test work with no user-facing change. Sub-issues take their parent's type unless their own scope clearly differs.
- **Area = where it lands**: every issue also gets one `area:*` label (two when it genuinely spans two), a dimension separate from type, severity and Priority. Bot areas: `area:web-panel`, `area:twitch`, `area:discord`, `area:commands`, `area:audio-overlay`, `area:companion-api` (Stream Deck and companion routes), `area:database`, `area:dev-tooling` (precommit, hooks, CI, skills, lint) and `area:docs`. Sub-issues take their parent's area unless their scope clearly differs. The sibling repos have their own `area:*` sets; create a label with the `area:` prefix, colour `5319e7` and a one-line description if an issue fits none, and keep the set small.
- **Priority = urgency**: how soon it should be done. It's the org-level **Priority** issue field (`Urgent`/`High`/`Medium`/`Low`), not a label or title prefix. Every open issue has one.
- **Effort = size of the work**: how much it takes to finish. It's the org-level **Effort** issue field (`High`/`Medium`/`Low`), set alongside Priority whenever an issue is created or triaged. Every open issue has one.
  - `Low`: one small, focused PR (a contained fix, a doc or config change).
  - `Medium`: one PR touching several files or a module's tests and docs.
  - `High`: several PRs or a cross-module change. A `High` issue is a candidate for splitting into sub-issues.

The three can differ (e.g. a low-impact fix that's wanted soon, a high-impact feature that can wait, or an urgent change that's small). Don't "correct" one to match another. When an issue is re-scoped or its plan changes, recheck its Effort.

**Large issues are split into sub-issues**, linked as real GitHub sub-issues (not just mentioned in the body). Before splitting, ask "what should we reshape or delete first?": any reshaping is its own first part, with no behaviour change. For a cross-module feature the parent says what existing code changes or goes first, or that nothing needs to.

- Title: `<parent topic> n/N: <what this part does>`, e.g. `Faster test suite 2/4: sub-second, configurable polling in deploy.sh`. Mark optional parts `(optional)`.
- Body: which parent it's part of and which step of the parent's plan it covers, its scope, tests, and a "Depends on" list of the other parts it needs, each also recorded as a blocked-by link (below). The full design stays in the parent.
- **Priority is judged per part**: a foundation or core part can be more urgent than an optional or follow-on one. **The parent's Priority is the highest of its open sub-issues'**, so when a sub-issue's Priority changes or it closes, recheck the parent's (a parent whose only open parts are optional drops with them).
- **Severity is the same as the parent's or lower**, judged on what that part delivers on its own (e.g. a read-only page that's empty until a later part lands is lower than the parts that deliver the feature). **The parent's severity is the highest of its sub-issues'**: when a sub-issue's severity changes, recheck the parent's.
- **Effort is judged per part**, on that sub-issue's own scope. **The parent's Effort covers the whole plan**, so it is at least the highest of its sub-issues' (normally `High` once it's worth splitting).
- Closing the last open sub-issue completes the parent. Close a part that turned out not to be needed as "not planned", with a note on the parent.

**Keeping issues up to date:** an issue says which commit it was checked against (``checked against `main` @ `<sha>` ``). When you recheck one, add a dated note with the new sha rather than silently rewriting it. Mark finished items as done (strike through or tick them, saying when and in which PR) instead of deleting them. When an issue's premise has changed (e.g. the code it describes was rewritten), re-scope it and keep the original description in a collapsed `<details>` block at the bottom. Before starting on an issue, check its file paths, line counts and defaults against current `main`.

## Simplification share

Scope rules keep each PR tight, so cleanup is filed for later and, at Low priority, may never be picked up. **One simplification PR follows every three or four feature PRs** (agreed by the owner, 2026-12-27). When proposing what to work on next and three feature PRs have merged since the last simplification one, propose an open `Simplify:` issue. The `simplify-area` skill finds and files them.

## Blocked-by links

When one issue must be done before another, record it as a **GitHub dependency** on the later issue, not only in prose. That covers a sub-issue's "Depends on" list and notes such as "settle before #N".

- Add the link with the blocking issue's `id` (not its number), then read it back:

  ```bash
  gh api -X POST repos/Battle-Cattle/BCUK-Bot-4/issues/<later>/dependencies/blocked_by -F issue_id=$(gh api repos/Battle-Cattle/BCUK-Bot-4/issues/<blocker> --jq .id)
  gh api 'repos/Battle-Cattle/BCUK-Bot-4/issues/<later>/dependencies/blocked_by?per_page=100' --jq '.[]|[.number,.state]'
  ```

- Name the blocker in the later issue's "Depends on" section too, so the body and the links agree. An open blocker found in only one place is a gap: add the other.
- Link only a real ordering. "Related", "coordinate with" and "optional follow-on" are not blockers, and a parent is not linked to its own sub-issues.
- A closed blocker no longer holds anything up, so a new link isn't needed for one.
- Remove a link that stops being true with `gh api -X DELETE .../issues/<later>/dependencies/blocked_by/<id of the blocker>`, and update "Depends on".

The main session adds these links in every session: `issue-gardener` has no tool for them and the agent guard blocks its `gh` writes.

## Out-of-scope findings

A failure or gap found while working on something else (a `ui-check` run, the `acceptance-checker`, CI, a review) is never left only in the chat. That includes process, tooling and CI problems: a flaky test, a hook or skill that misbehaves, an instruction that is missing or wrong. The owner prioritises these against other work, so **raise them, don't fix them straight away**. Where each one goes, taking the first row that fits:

| Finding | Where it goes |
|---|---|
| Inside the current PR's own scope, or the owner asked for the fix | Fix it in the PR |
| Trivial: a few lines in code the PR already changes, with no new behaviour, migration or design choice | Fix it in the PR, and say so in the description |
| `severity:medium` or higher, or a security weakness (the `security` type) | Its own issue |
| A low-severity finding that blocks, or is blocked by, other work | Its own issue (a checklist line can't carry a blocked-by link) |
| Any other low-severity finding that someone should do | A line on the area's leftovers checklist |
| Something nobody would ever schedule (a theoretical edge case with no user-visible effect) | A line in the PR description saying why it isn't filed |

A rating from CodeRabbit is evidence, not the severity: judge that yourself, weighing likelihood against the deployment's size (`CLAUDE.md`, "Small deployment").

**Search first** (`gh api -X GET search/issues -f q='repo:Battle-Cattle/BCUK-Bot-4 is:issue <keywords>'`, open and closed). If an open issue or checklist line covers it, comment on that issue with the new evidence (page, fixture, ratio, PR) instead of adding another. If a closed one covers it, say so in the new issue or line and link it.

### An issue of its own

1. A title naming the problem, a body with Problem, Expected change, Acceptance criteria and Scope, ``checked against `main` @ `<sha>` `` and which PR or check found it, a type label, a `severity:*` label and an `area:*` label.
2. **Add blocked-by links** (above) if the finding must be done before an existing issue, or after one.
3. **Set Priority and Effort** yourself on every issue this creates, as soon as it exists (see Delegating). An issue without both isn't finished.

### Leftovers checklists

- **One open checklist per area**, titled `Leftovers: <area>` (e.g. `Leftovers: twitch`), with the `chore`, `severity:low` and `area:*` labels, Priority `Low` and Effort `Medium`. Open it when the first line needs it. A finding spanning two areas goes on the one where the fix lands.
- One line per finding in the body: ``- [ ] <problem> (`<file>`). Done when <observable result>. From PR #<n>, `<sha>`.``
- **Re-read the body immediately before editing it**, and append without rewriting other lines: another session may have added one.
- **A CodeRabbit deferral** says so in its line, and the checklist takes `coderabbit:deferred` (plus `coderabbit:security-architecture` when it came from the Security architecture risk or Architecture Findings).
- A line that turns out to be medium or higher moves to its own issue; strike it through with the new number.
- **Clearing one:** a cleanup PR takes a few related lines, says `Part of #<checklist>` (never `Closes` while lines remain), and ticks them with the PR number once merged. Propose a cleanup PR to the owner when a checklist reaches 10 open lines. Close it when every line is ticked or struck through.

A deferred finding that gets its own issue takes the same `coderabbit:*` labels. Don't fix any of these in a PR of their own until the user prioritises them or asks. Name each issue, checklist line and comment added in the PR description's out-of-scope list and in the reply to the user.

## Delegating

**The main session sets Priority and Effort on any issue it creates**, even one: `issue-gardener` can't write issue fields in cloud sessions (no GitHub issue tools, and the agent guard blocks `gh` writes), so a delegated run only fails first (#1417). Use the repo-scoped REST route and read the values back:

```bash
gh api -X POST repos/Battle-Cattle/BCUK-Bot-4/issues/<n>/issue-field-values --input - <<< '{"issue_field_values":[{"field_id":17905683,"value":"Low"},{"field_id":17905686,"value":"Low"}]}'
gh api repos/Battle-Cattle/BCUK-Bot-4/issues/<n>/issue-field-values --jq '.[]|[.issue_field_id,.value]'
```

Priority is field 17905683, Effort 17905686 (if a call rejects an id, read an issue's current `issue-field-values`). Bulk issue work (relabelling, rechecking several issues against `main`) can go to the `issue-gardener` subagent (Haiku) in a local session; in a cloud session it can't write to GitHub, so do it in the main session with `gh api`. Splitting a large issue into a sub-issue plan is a design decision: ask the `advisor` subagent for the split first, then create and link the sub-issues (`issue-gardener` in a local session, the main session in a cloud one).
