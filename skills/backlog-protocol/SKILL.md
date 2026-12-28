---
name: backlog-protocol
description: Defines strict protocols for CRUD operations on backlog items — file creation, status transitions, ID management, and archive moves. Use this skill when creating, updating, or managing backlog items in the backlog/ folder.
user-invocable: false
---

# Backlog Protocol

All agents that interact with the `backlog/` folder must follow these rules to ensure consistent formatting, naming, and state transitions.

## 1. Folder Structure

```
project-root/
└── backlog/
    ├── {ID}-{slug}.md          # Active items (draft, ready, in-progress)
    ├── archive/                # Completed items
    │   └── {ID}-{slug}.md      # status: done
    ├── ROADMAP.md              # Auto-generated (see roadmap-generator skill)
    └── ROADMAP.html            # Optional visual board
```

- The `backlog/` folder lives at the project root.
- It is git-excluded via `.git/info/exclude` (not `.gitignore`).
- If `backlog/` does not exist, run the Setup Rule from the `state-machine` skill (it creates the shared folder when the Backlog workflow option is `on`). If it is still missing, stop and tell the user. Never create it by hand.
- In an Orca linked worktree, `backlog/` is a link to the primary checkout's folder, so there is one shared copy.

## 2. Backlog Item File Format

Every backlog item is a single markdown file with YAML frontmatter:

```markdown
---
id: {PREFIX}-{NUMBER}
title: {Short descriptive title}
type: {feature|fix|chore|refactor}
priority: {P0|P1|P2|P3}
status: {draft|ready|in-progress|done}
epic: {epic-slug}
size: {S|M|L}
created: {YYYY-MM-DD}
spec: {.gsd/specs/<spec-slug>.md}
depends: [{ID}, {ID}]
branch: {branch-name}
risk-tier: {1|2|3}
escaped-from: {feature-slug}
---

## Description
{Detailed description of the work item.}

## Acceptance Criteria
- [ ] {Criterion 1}
- [ ] {Criterion 2}
- [ ] {Criterion 3}

## Notes
{Optional. Dependencies, PRD references, context, links.}
```

### Field Rules

| Field | Required | Rules |
|---|---|---|
| `id` | Yes | Project prefix + auto-incremented number. E.g., `MM-001`, `MM-002`. Prefix is derived from the project name. Always zero-pad to 3 digits. |
| `title` | Yes | Short, imperative. E.g., "Add recurring transactions" |
| `type` | Yes | One of: `feature`, `fix`, `chore`, `refactor` |
| `priority` | No | One of: `P0` (critical), `P1` (high), `P2` (medium), `P3` (low). Omit if not yet prioritized. |
| `status` | Yes | One of: `draft`, `ready`, `in-progress`, `done` |
| `epic` | Yes | Kebab-case epic slug. E.g., `transaction-management`, `user-auth` |
| `size` | No | Effort estimate: `S` (single session), `M` (one to a few sessions), `L` (multi-phase). Omit if not yet sized. |
| `created` | Yes | ISO date (YYYY-MM-DD) |
| `spec` | No | Path of the epic spec under `.gsd/specs/` the ticket belongs to. |
| `depends` | No | List of ticket IDs that must be merged into the Base branch before this one starts. |
| `branch` | No | The ticket's feature branch, written by the Architect when it plans the ticket (Ticket Planning Mode), never by `/spec`. Archiving keeps it. |
| `risk-tier` | No | `1` (copy, config, docs, isolated UI), `2` (feature logic), `3` (database migrations, auth, money math, infrastructure). |
| `escaped-from` | No | Slug of a shipped feature a bug escaped from. |

An item with `spec:` is a factory ticket, written by `/spec`. An item without it is a legacy item and is left alone until `/spec {ID}` converts it.

### File Naming Convention

`{ID}-{slug}.md` where slug is derived from the title in kebab-case.

Examples:
- `MM-001-base-transaction-model.md`
- `MM-012-budget-alerts.md`

## 3. ID Management

- **Project prefix**: Derive from the project name. Use 2-3 uppercase letters. E.g., `money-map` → `MM`, `dev-portfolio` → `DP`.
- **Auto-increment**: Scan all files in `backlog/` AND `backlog/archive/` to find the highest existing ID number, then increment by 1.
- **IDs are permanent**: Never reuse or renumber IDs, even if items are deleted.

### How to determine the next ID

1. Read all `.md` filenames in `backlog/` and `backlog/archive/` (excluding ROADMAP files).
2. Extract the numeric portion from each ID (e.g., `MM-014` → `14`).
3. Take the maximum and add 1.
4. If no items exist, start at `001`.

## 4. Status Transitions

```
draft → ready → in-progress → done
```

| Transition | Who | When |
|---|---|---|
| `draft` → `ready` | `/spec` | Item is fully specified with AC, ready for development |
| `ready` → `in-progress` | Architect Agent | Architect plans the ticket in Ticket Planning Mode |
| `in-progress` → `done` | Integrator Agent | The PR is open. The merge is tracked by the feature's `stage`, not by this status |

- Status changes are made by editing the YAML frontmatter `status` field in place.
- When transitioning to `done`, also move the file from `backlog/` to `backlog/archive/`.

## 5. Creating a Backlog Item

1. Determine the project prefix (or read it from existing items).
2. Determine the next ID number (see ID Management above).
3. Create the file at `backlog/{ID}-{slug}.md` using the template above.
4. Set `status: draft` if AC is incomplete, `status: ready` if fully specified.

## 6. Archiving a Completed Item

1. Update the item's `status` field to `done` in the frontmatter.
2. Move the file: `backlog/{ID}-{slug}.md` → `backlog/archive/{ID}-{slug}.md`. Every frontmatter field is kept, including `branch`.
3. Trigger the roadmap-generator skill to update ROADMAP.md.

## 7. Notion Mirror

The Notion `Tasks` database is a one-way mirror of `backlog/`. The files stay the source of truth.

After any operation in sections 4-6 (creating an item, changing a status, or archiving), run once from the project root:

```
node "${CLAUDE_SKILL_DIR}/scripts/notion-sync/sync.ts" .
```

- Run it once at the end of a batch, not once per item. It syncs the whole project in one pass.
- It only mirrors allowlisted projects. For any other project it prints a skip message and exits 0.
- **Failure is non-fatal.** If the command exits non-zero, report the error line to the user as a warning and carry on. Never retry in a loop, and never let it block a status transition, a build, or a PR. The next successful run catches up.
- Never edit the Notion database directly. Notion edits are overwritten.
- If `${CLAUDE_SKILL_DIR}` is not substituted in your environment, the script is at `scripts/notion-sync/sync.ts` inside this skill's folder.

## 8. Closing an Item After Its PR Opens

Used by the Integrator, only when the project's Backlog workflow option is `on`, a PR exists for the feature branch (opened in this run, found open or merged with the branch's current head), and the spec's **Backlog ID** names an item. Never guess an item from the `backlog/` folder.

1. Run the Setup Rule from the `state-machine` skill, so `backlog/` is the shared folder.
2. Archive the item per Section 6 (set `status: done`, move it to `backlog/archive/`, keeping every frontmatter field). An item already archived as `done` is left as it is, so a rerun is idempotent.
3. Load the `roadmap-generator` skill and regenerate `backlog/ROADMAP.md` and `backlog/ROADMAP.html`.
4. Run the Notion sync per Section 7. A failure is a warning, never a blocker.

## 9. Ticket Intake

Used by the coordinator and by the Architect in Ticket Planning Mode, only when the project's Backlog workflow option is `on`. The coordinator reads only the frontmatter fields: `spec:` and `branch:` for the spec check and feature resolution, the selection fields for `next`, and `depends:` and `status:` of the ticket and its dependencies, plus the `Replaced by` line in the Notes of an archived dependency or of an archived ticket given by ID. The Architect reads the whole ticket.

- **Backlog ID:** a given ID is looked up in `backlog/{ID}-*.md`, else in `backlog/archive/{ID}-*.md`. Read the title, description, acceptance criteria, `spec`, `depends` and `risk-tier`. An archived item only leads to its existing feature and is never planned: resuming it needs `spec:`, `branch:` and the feature folder of that branch. Without all three there is nothing to resume: say that the item is closed (with its `Replaced by` IDs when it has them), plan nothing, and stop. This comes before "Spec required", so a closed legacy item is not sent to `/spec`. "Next" reads only `backlog/*.md`, and Ticket Planning Mode takes only an active item.
- **Spec required:** the item must have `spec:`. If it does not, tell the user to run `/spec {ID}` and stop.
- **Next:** when asked for `next`, scan `backlog/*.md` (excluding ROADMAP files), keep items with `status: ready` and `spec:` whose dependencies are all merged, and pick the highest `priority` (P0 first), breaking ties by the lowest ID number. If nothing qualifies, list each `ready` ticket with the dependency it waits on and the PR URL or the reason, and stop.
- **Planning:** the Architect writes `branch: <the branch the ticket is planned on>` in the ticket's frontmatter as soon as the branch exists, whether it was created or reused, with `status: ready`. When planning finishes it sets `status` to `in-progress`, runs the Notion sync per Section 7, and records the ID in the spec's **Backlog ID** field. When a planning stop is raised before the branch exists, the Architect writes `branch:` before the stop and leaves `status: ready`, so the coordinator can find the stop from the ticket.
- **Merged dependency:** a ticket is runnable only when every ticket in `depends:` is merged. `status: done` never proves a merge, because items are archived when the PR opens. For each ID, read `backlog/{ID}-*.md`, else `backlog/archive/{ID}-*.md`, and take the first that matches:
  1. Archived with a `Replaced by <IDs>` line in Notes: merged only when every replacement is merged by this same rule.
  2. It has `branch:`: run `gh pr view <branch> --json state,baseRefName,url`. Merged only when `state` is `MERGED` and `baseRefName` is the Base branch.
  3. Archived, `status: done`, with neither `spec:` nor `branch:`: a legacy completion, merged.
  4. Anything else is not merged. Give the reason as one of: no item, no `branch:`, no PR, lookup failed (with the error), or the PR's state and URL (with its base when that is not the Base branch).

## 10. Converting a Legacy Item

Used by `/spec {ID}` on an item without `spec:`. After the interview, the new tickets are created per Section 5. Then archive the old item per Section 6 with `status: done`, and add a line to its Notes: `Replaced by <IDs> (spec <path>)`.
