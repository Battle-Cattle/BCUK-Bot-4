---
name: work-sub-issue
description: Takes one numbered sub-issue of a BCUK Bot 4 parent issue (e.g. "Dashboard refresh 3/13" under #998) from recheck to a green PR - dependency and freshness checks, an advisor plan where the work is risky, tests, ui-check for visible changes, a security review for auth/SSE changes, an acceptance check and ticking it off on the parent. Use when starting work on any sub-issue.
---

# Working a sub-issue

One sub-issue, one branch, one PR. The parent issue holds the full design; the sub-issue holds this part's scope.

## 1. Before writing code
- **List the parts compactly first; never pull every sub-issue body at once** (the MCP `get_sub_issues` call returns them all: about 167k characters for #998's 13 parts):
  ```bash
  node .claude/skills/work-sub-issue/list-sub-issues.mjs <parent>
  ```
  One line per sub-issue: number, state, title, its "Depends on" list with each dependency's state (issue references, and part references such as `2/9` resolved to the sibling with that part number), then `ready`, `waiting on a dependency`, or how it closed (`closed by PR #N`, `closed by hand; merged PR #N mentions it`, `closed as not planned`). Dependencies are parsed from prose, so confirm them in the chosen sub-issue's own "Depends on" section. It reads through `gh api search/issues`. Check the count it prints against the parent's `sub_issues_summary.total` (from the MCP `issue_read` `get` of the parent, below). If they differ, a sub-issue doesn't mention its parent in its body: save the parent's sub-issues to a file and run the script with `--from-file <that file>` instead of reading them: `gh api 'repos/Battle-Cattle/BCUK-Bot-4/issues/<parent>/sub_issues?per_page=100' > <scratchpad>/subs.json` (or, in a local session, the saved result of the MCP `get_sub_issues` call).
- Then read in full, with MCP `issue_read`: the parent (`get`), its progress comments (`get_comments`: the dated notes on which part merged in which PR and which later part took over a deferred item, e.g. from #1101 → #1075), and only the **chosen** sub-issue (`get`). Cloud sessions have no GitHub MCP tools: read `gh api repos/Battle-Cattle/BCUK-Bot-4/issues/<n>` (and `/comments?per_page=100`) instead. The parent's "Must keep", "Initial scope boundary" and constraints apply to every part.
- **Order:** take any part the listing shows as `ready`. Parents differ: #998's parts are all independent, while #917's form a build order (each lists earlier parts under "Depends on"), so don't assume any order is fine without the listing.
- **Dependencies:** check every issue in its "Depends on" list is closed (its PR merged; the listing shows this for the parent's own parts, but prints `?` and `waiting on a dependency` for any other issue it finds there, so check those yourself: closed ones, and mere mentions, don't block) **and** that GitHub records no open blocker: `gh api 'repos/Battle-Cattle/BCUK-Bot-4/issues/<n>/dependencies/blocked_by?per_page=100' --jq '[.[]|select(.state=="open")|.number]'` must be empty. If either finds an open issue, stop and tell the user which. A blocker found in only one place is a gap: fix the other (`issue-management`, Blocked-by links).
- **Freshness** (`issue-management` skill): check the file paths, line counts and defaults the issue names against current `main`. If they've drifted, add a dated recheck note with the new sha before starting.
- **Simplify first:** ask "what should we reshape or delete first?" and write the answer in the plan, even when it is "nothing needs to". Reshaping is its own first part (a sub-issue and PR of its own, with no behaviour change): if this sub-issue needs it and no earlier part covers it, propose that part to the user before building.
- **Scope:** list what this part does and, explicitly, what belongs to other parts. Don't pull work forward from a later sub-issue.
- **Ask `advisor` for a plan** when the part touches the server side (routes, SSE, auth, caches, the status payload) or more than a couple of modules. Give it the sub-issue, the parent and the files. Skip it for a pure styling or markup change.
- Anything the issue marks as needing explicit approval (e.g. "additive server change … needs approval") is the user's call: ask before building it.

## 2. Build
- Tests first where the issue pins the behaviour down (e.g. the own-channel-not-duplicated cases, the SSE close cases). Views: `src/web/<view>View.test.ts`; browser scripts: `src/web/<script>Script.test.ts`; routes/SSE: the route's test. Follow `views/CLAUDE.md` (front end) and `src/web/CLAUDE.md` (routes).
- **Visible changes:** run the `ui-check` skill with a fixture per state the issue lists (a few-line variant that `extends` an existing fixture; see its "Fixtures" section). Fix any CSP violation, overflow or reduced-motion animation it reports.
- **Auth, session or SSE changes** (e.g. closing streams on sign-out or guild change, membership pushes): run the built-in `/security-review` on the branch before opening the PR, and treat its findings as blocking.

## 3. Before the PR leaves draft
- Run the `precommit` skill.
- Run the `acceptance-checker` agent with the issue number. Every row must be **proven**, or listed in the PR description as out of scope with the sub-issue that covers it. Then run `node .claude/hooks/workflow-state.mjs record acceptance`; the PR can't leave draft until you do. Record only for a head the checker has seen: a follow-up commit gets its own checker run first. If the auto-mode classifier denies the record call, don't retry it: run the checker on that head and record again, or end the turn so the user is asked.
- File the out-of-scope findings (the checker's list, plus anything `ui-check`, CI or review turned up) under "Out-of-scope findings" in the `issue-management` skill: its table says whether each is a trivial fix for this PR, its own issue (set its Priority and Effort yourself), a leftovers checklist line or a note in the PR. Apart from the trivial ones, raise them, don't fix them: the owner prioritises them. List each in the PR description.
- PR title: the sub-issue's title. Body: what changed, the acceptance table, `ui-check` screenshots (before and after) for visible changes, and `Closes #<sub-issue>`.
- Then follow the `drive-pr` skill until it's green.

## 4. After it merges
- Tick the part off (`issue-gardener` in a local session, yourself in a cloud one) on the parent (strike through or tick, saying when and in which PR) and update any later sub-issue whose premise this part changed. If the closed issue blocked others (`.../issues/<n>/dependencies/blocking`), recheck their bodies too.
- If this was the last open sub-issue, the parent is complete: close it as completed, with a dated comment naming the PRs that finished it, and tell the user. Leave it open only when what remains is optional or its scope is unclear (e.g. an epic whose last parts are marked optional), and say why.
