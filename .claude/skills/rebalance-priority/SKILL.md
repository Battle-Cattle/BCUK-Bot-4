---
name: rebalance-priority
description: Rebalances the org Priority issue field across all BCUK repos (Bot, StreamDeck, Companion Core and ExpiredMinotaur, Game Server Manager) from the owner's project order and issue-category order. Use when the owner asks to rebalance, re-rank or reprioritise issues across projects, or after a new "next feature" is chosen.
---

# Rebalancing Priority across projects

Priority is urgency (see `issue-management`); only the Priority field changes. Never touch Effort or severity labels. The REST calls below work in cloud sessions (`gh api` only; GraphQL and the MCP issue tools aren't needed).

## 1. Get the ranking from the owner
Ask for, or confirm from the last ranking in this conversation:
- **Project order**, highest first (for example: Bot, StreamDeck, Companion, Game Server).
- **Issue-category order** (last time: high security issue, breaking bug, fix before the next feature, the next feature, everything else).
- **The current next feature** (it changes: check which parent issue it is).

## 2. Dump every open issue
Repos: `BCUK-Bot-4`, `BCUK-StreamDeck-Plugin`, `BCUK-Companion-Core`, `BCUK-Companion-ExpiredMinotaur`, `BCUK-Game-Server-Manager` (all `Battle-Cattle/`). Page with `per_page=100&page=N`; drop pull requests (`select(.pull_request|not)`). Each issue's `issue_field_values` holds the current Priority and Effort. Write the dump to the scratchpad, not the repo.

```bash
for R in BCUK-Bot-4 BCUK-StreamDeck-Plugin BCUK-Companion-Core BCUK-Companion-ExpiredMinotaur BCUK-Game-Server-Manager; do
  for page in 1 2 3 4 5; do   # repeat until a page comes back empty
    gh api -X GET "repos/Battle-Cattle/$R/issues" -f state=open -f per_page=100 -f page=$page \
      | jq '[.[]|select(.pull_request|not)|{n:.number,t:.title,l:[.labels[].name],sub:.sub_issues_summary,parent:(.parent_issue_url//null),iss:.issue_field_values}]'
  done
done
```
Note: `-f` on a call with no `-X GET` turns it into a POST.

## 3. Classify, then map to four levels
Priority has only `Urgent`/`High`/`Medium`/`Low`, so map by category first, project order second:
- **Urgent**: high-severity security issues, breaking bugs, and everything the owner says must land **before the next feature**. That includes issues that harden what the feature touches (e.g. the service-worker test before web push) **and the owner's Claude-process/tooling issues that speed up driving that feature's PRs** (PR status script, local CodeRabbit pre-review, `ui-check` page selection, precommit complexity report). Check what the feature's plan will need; ask the owner about borderline tooling issues rather than demoting them. **Existing Urgent tooling issues stay Urgent unless the owner says otherwise.**
- **High**: the next feature's parent and all its parts.
- **Medium**: everything else in the top project(s) that users or the owner see (enhancements, bugs, features), plus bugs in the next project down.
- **Low**: chores, cleanups, optional parts, and the lowest-ranked projects. With four levels the lowest project goes flat Low; its build order stays in its roadmap and "Depends on" lists. Say so in the summary.
- A parent is at least its highest open part. Leave an issue alone if it already has the target.

Show the owner the plan (counts per level, the Urgent and High lists, and any judgement calls) before bulk-writing when the ranking is new. Re-applying a ranking they already approved needs no extra check.

## 4. Write the values
The body takes the option **name**, not its id. The call keeps Effort as it is.

```bash
gh api -X POST "repos/Battle-Cattle/$R/issues/$N/issue-field-values" --input - <<< \
  '{"issue_field_values":[{"field_id":17905683,"value":"Urgent"}]}' \
  --jq '[.[]|select(.issue_field_name=="Priority")|.single_select_option.name][0]'
```
`17905683` is the org Priority field id; read it from an issue's `issue_field_values` if a call rejects it. Write only changed issues (usually a few minutes), serially in a background script, and log `repo#n old -> new : returned` so you can check each returned value equals the target.

## 5. Report
Give the count of changes per direction, the Urgent and High lists, which issues were left Low that the owner might expect higher, and the judgement calls. Offer to move any issue. Don't edit issue bodies or comment on issues for this; Priority is a field change only.
