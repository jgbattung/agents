---
name: state-machine
description: Defines the .gsd state directory - the per-feature folder layout, the status and notes files, the finding format and routes, and the stop protocol every role follows.
user-invocable: false
---

# State Machine Protocol (.gsd)

Roles never hand work to each other in conversation. They hand it off through the files below. Every role reads its inputs from these files and writes its results to them, so a role can be stopped, replaced, or restarted at any point without losing anything.

Git already records what changed. These files record only what git cannot: what was approved, where the pipeline is, and what went differently.

## 1. Layout

```
.gsd/
  project-context.md          shared by every feature
  <slug>/
    spec.md                   what was approved
    plan.xml                  the tasks
    status.md                 where the pipeline is, and any open stop
    notes.md                  decisions, deviations, findings, test ledger
    evidence/                 runtime proof from QA: screenshots, console logs, Playwright scripts (never committed)
    review.md                 the Reviewer's last self review
    pr.md                     the PR draft awaiting ship approval
  specs/<spec-slug>.md        epic spec written by /spec, shared by every feature
  specs/<spec-slug>.draft.md  the epic spec while it awaits approval
  specs/<spec-slug>.review.md the Reviewer's plan review of that epic spec
  specs/<spec-slug>/          approved mockups of that epic spec, one HTML file per surface
  peer-reviews/<slug>.md      Reviewer output for another developer's PR
  runs/<workspace folder>.json  the coordinator's run record in Orca, with its sign of life, resume claims and lock beside it; written only by run-watch.mjs
```

Each feature has its own folder. Folders coexist, so several features can be in progress at once. Finished features stay where they are.

## 2. Setup Rule

Before reading or writing `.gsd/` for the first time in a run, run this from the repository:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/gsd-setup.mjs"
```

It creates `.gsd/`, git-excludes it, sets up Orca's shared `.gsd` (`orca.yaml`, and the link from a linked worktree), and, when the Backlog workflow option in `project-context.md` is `on`, does the same for the shared `backlog/`. It is safe to run every time. A role never creates `backlog/` itself: only this script does, in the primary checkout. If it exits non-zero, stop and show the user its message. If it warns about `orca.yaml`, pass the warning on to the user.

If `${CLAUDE_SKILL_DIR}` is not substituted in your environment, the script is at `scripts/gsd-setup.mjs` inside this skill's folder.

Never stage or commit anything under `.gsd/`.

## 3. Slug and Active Feature

- **Slug:** the kebab-case short description of the branch name. Branch `feature/add-net-worth-component` gives the slug `add-net-worth-component`.
- **Active feature:** the folder whose name matches the slug of the current branch (`git branch --show-current`).
- If no folder matches the current branch, do not pick another one. Say which folders exist and ask.
- `.gsd/specs/`, `.gsd/peer-reviews/` and `.gsd/runs/` are not feature folders.
- **Base ref:** what a branch is compared with. Run `git fetch origin +refs/heads/<Base Branch>:refs/remotes/origin/<Base Branch>` as best effort. The base ref is `origin/<Base Branch>` when that ref exists, else the local `<Base Branch>`. The destination is spelled out because `git fetch origin <branch>` can succeed and update only `FETCH_HEAD`, leaving `origin/<branch>` stale: every role that fetches a branch to use its `origin/<branch>` ref uses this form. Roles that diff or log a branch against its base use the base ref.
- A feature `spec.md` written before Boundaries existed has `What NOT To Do` instead. Every role reads each of its entries as a **Never** boundary.
- Read and write only the active feature's folder and `project-context.md`. Other features' folders belong to other work. Three exceptions:
  - **Shared epic specs.** `/spec` writes the draft `specs/<spec-slug>.draft.md` and renames it to `specs/<spec-slug>.md` on approval; only a file without `.draft` is approved, and tickets and the Architect never name a draft. The Reviewer in Plan Mode writes `specs/<spec-slug>.review.md`. The Architect in Ticket Planning Mode and the Reviewer in Plan Mode read the epic spec a ticket names in `spec:`. `/spec` also writes `specs/<spec-slug>/` (approved mockups) before the spec is approved; once the spec is approved, that folder is immutable like the spec, and any role may read it. Any role may read the epic spec named under **Spec** in the active feature's `spec.md`.
  - **Pre-feature planning.** The coordinator's ticket-planning start and the Architect in Ticket Planning Mode run before a feature folder exists. The Architect creates it, so the "no folder matches, ask" rule does not apply to them.
  - **Loop Mode.** The coordinator reads, read-only, for every candidate ticket's feature folder, `status.md` and the `severity`, `route` and `status` lines of `notes.md`, plus the frontmatter of `backlog/*.md` and `backlog/archive/*.md` and the `Replaced by` line of an archived item's Notes (reads it also makes when it resolves a given ticket ID and checks that ticket's dependencies). The "no folder matches, ask" rule does not apply to it there.

## 4. Project Context

`.gsd/project-context.md` is the repository's memory across features.

- **Merge-only:** add new patterns, stack details, and discoveries. Never delete or overwrite what is there.
- **Four sections reflect the present, not history, and are updated in place** when the user gives new or corrected information:
  - `## Conventions` - base branch, branch naming, commit format, PR template, ticket reference, protected files, other team rules.
  - `## Commands` - the exact commands the gates use, one per line:
    ```markdown
    ## Commands
    - test: <command>
    - lint: <command>
    - dev: <command that starts the app locally>
    - url: <local URL of the running app>
    ```
    Write `none` for a command the project does not have (`dev` and `url` are `none` when the project has no app).
  - `## Workflow options` - which optional parts of the workflow this project uses:
    ```markdown
    ## Workflow options
    - Visual alignment (Lavish): on | off
    - Backlog (/spec tickets, backlog folder, roadmap, Notion): on | off
    - Auto-merge: on (checks: <name>; <name>) | off
    ```
    With Auto-merge on, the coordinator merges each PR after the named checks pass. The names are the CI checks that run the project's full test suite on PRs into the Base branch, exactly as GitHub shows them, separated by `;` because a name can contain a comma. A missing line, or `on` with no names, means `off`.
    When an option is `off` or the section is missing, do not read the skills or files that option covers.
  - `## Role runtimes` (optional) - which tool runs each role by default, `claude` or `codex`, one line per role key (`architect`, `coordinator`, `builder`, `qa`, `reviewer`, `integrator`):
    ```markdown
    ## Role runtimes
    - builder: codex
    - qa: claude
    ```
    A role that is missing, or a missing section, falls back to the role's default tool in the `coordinator` skill's model table (`codex` for `reviewer`, `claude` for the rest). The user maintains this section; no role edits it.

## 5. The Plan

`plan.xml` keeps the `<phase>` and `<task>` structure. Every task has an `id` (`<task id="2.1">`), a `<name>`, an `<action>`, and a `<verify>`.

- Never write completion status into the plan. Progress lives in `status.md`.
- Only the Architect edits the plan. Fixes are appended as a new phase, never by rewriting earlier phases. One exception: while no task is ticked, the Architect revises the unbuilt plan in place after plan review, and then rewrites `## Tasks` in `status.md` to match the revised plan.

## 6. The Status File

`status.md` says where the pipeline is. The coordinator decides what happens next from this file and from the `route` and `status` lines of the findings in `notes.md`, and from nothing else.

```markdown
# Status: <slug>

stage: planning | plan-review | test-first | build | qa | gates | review | ship | merge | done
stop: none | deviation | blocker | budget | remediation-approval | findings | ship-approval
runtimes: <empty, or role=tool pairs, e.g. qa=codex, reviewer=claude>
ticket: <empty, or the backlog ID this feature implements>
merge: <empty, or auto | user, then pr=<number> head=<commit>>
stop_detail: <empty, or the stop block (Section 9) on the lines below, up to ## Tasks>

## Tasks
- [x] 1.1 <task name> (<commit hash>)
- [ ] 1.2 <task name>

## History
- <date> <role>: <one-line outcome>
```

Rules:

- The stage order is `planning`, `plan-review`, `test-first`, `build`, `qa`, `gates`, `review`, `ship`, `merge`, `done`. `merge` is used only with Auto-merge on; otherwise `ship` goes to `done`. `test-first` is skipped when the spec's Protected Behaviors read `None - this work changes no behavior`, and `qa` is skipped then too unless the spec has a **mockup AC**: an acceptance criterion tagged `proof: runtime` that names an approved mockup file under `.gsd/specs/<spec-slug>/` (written by `/spec` only when Visual alignment is `on`). On such a spec, a `qa` run is verification-only (no tests, Verify only) when `## Test Ledger` has no test entries and no `route: qa` finding is open; otherwise QA takes its usual mode (see the QA role's Mode Check). Neither `test-first` nor `qa` is skipped when the feature has carried test work (Section 8), and a `qa` run is verification-only only when it has none.
- Before a role ends its run, it sets `stage` and `stop`, and appends one line to `## History`.
- The Builder ticks a task only after its `<verify>` passed (with any check that a carried finding contradicts replaced as Section 8 says), every finding carried on it is satisfied, and its commit exists. The one exception: `<verify>` fails only on a QA-written test that the Builder has raised as a `route: qa` finding (see the Builder's definition). It never covers an unsatisfied carried finding.
- When the Architect appends a phase to the plan, it adds that phase's tasks to `## Tasks` unticked.
- `stage` names the step that should run next, not the one that just finished.
- Only the coordinator writes `runtimes:`, when the user asks for a tool for a role in this feature. It overrides `## Role runtimes` in `project-context.md` for that feature.
- The Architect writes `ticket:` in Ticket Planning Mode when it first creates `status.md`: the resolved ID, also when it was asked for `next`. No other role edits it.
- In the `merge:` line, `auto` means the coordinator merges the PR and `user` means the user does. `head` is the shipped commit. Who writes the line depends on the stage. At `stage: ship` the Integrator writes it once the PR exists, and replaces a line left from before a fix with the new `head` and the new choice, whatever the old choice was. At `stage: merge` only the coordinator changes it (a clean base update, or `auto` to `user` on the user's decision). No other role edits it.
- When the coordinator shows a `route: user` finding, it appends a History line containing `asked user F<n>`, so the count survives a later change of route.

## 7. The Notes File

`notes.md` has fixed sections. A role appends to its own sections and never edits another role's entries, with two exceptions: the role that resolves a finding updates that finding's `status` line, and a carried finding gets the updates that Section 8 names.

| Section | Written by | Content |
|---|---|---|
| `## Decisions` | Architect | The approach chosen, trade-offs, and findings deliberately not planned |
| `## Deviations` | Builder | Where the build departed from the plan, and why |
| `## Findings` | QA Engineer, Reviewer, gates script, the coordinator at `stage: merge`, and the Architect for review feedback from people | One entry per finding, in the format of Section 8 |
| `## Test Ledger` | QA Engineer | Each test, the behavior it protects, its reason, and its failure statement |
| `## Verification` | QA Engineer | Each `proof: runtime` AC, pass or fail, and its evidence file in `evidence/`; a mockup AC records `captured` with its evidence files, or a capture failure; with Auto-merge on, also the commit it was checked at |
| `## Not Tested` | QA Engineer | Behaviors deliberately not tested or left as manual checks, with reasons |

Write an entry only when there is something to record. A build that followed the plan leaves `## Deviations` empty.

## 8. Findings

Every problem one role raises for another is a finding in `notes.md`:

```markdown
### F<n> - <one-line title>
- source: builder | qa | reviewer | gates | integrator | coordinator | user
- severity: blocker | important | suggestion
- route: direct | architect | qa | user | none
- where: <file>:<line>
- proof: <failing test name, gate check name, or none>
- catchable-by: lint | type | test | gates | none
- status: open | planned (<task id>) | carried (<task id>) | resolved (<commit hash>) | resolved (answered, no change) | resolved (plan revised) | accepted by user
- detail: <what is wrong, expected versus actual>
```

`planned` means the Architect has put the fix into an approved plan task; only `open` findings are routed. `resolved (plan revised)` is set by the Reviewer in Plan Mode on a `planned` plan finding the revised plan fixes. `<n>` is the next unused number in the file. A finding must be locatable from `where` without re-scanning the code. `catchable-by` names the cheapest deterministic check that would have caught the finding; it is required on Reviewer blocker and important findings and optional elsewhere.

### Routes

Whoever raises a finding sets its `route`. A finding with `source: coordinator` takes its route from the coordinator's merge problem table instead of these rules. For every other finding, apply these rules in order and take the first that matches:

1. **`user`** - AI attribution in the branch's commit history (no role rewrites history), or a finding that repeats an earlier one which was already resolved or answered, or a `test-lock` finding of the gates (the tests could not start and no role can fix that).
2. **`qa`** - the finding concerns test code only: a `[Test Quality]` finding, a skip this branch introduced, or a protected behavior with no test.
3. **`direct`** - all three of these hold:
   - it names the exact location or locations to change (a lint failure names them in its output);
   - fixing it adds or changes no protected behavior;
   - a failing test or a gate check already proves it, or it is the removal of a `[Debug Leftover]`, or it is a mockup mismatch the Reviewer raised with its evidence pair (the built and mockup captures) as `proof`.
4. **`architect`** - everything else.

The Builder re-checks the three `direct` conditions before acting on such a finding. If any does not hold, it leaves the finding unfixed, changes its `route` to `architect`, and ends its run without a stop; the coordinator's loop then sends it to the Architect.

A finding is routed once. If the same finding is raised again after its fix or its answer, it is raised with `route: user` and names the earlier finding, and the user decides.

Suggestions are not routed. A finding with `severity: suggestion` takes `route: none` and is listed in the PR description.

### Carried Findings

A finding with status `carried (<task id>)` travels with a task instead of costing another plan revision. No feature reaches `stage: ship` with a `carried` finding.

- **What it is.** An important plan finding that the Reviewer, from the third plan review on, attached to an existing task instead of sending the plan back. Only the Reviewer's Plan Mode sets it, and that mode says when. It keeps `route: architect` and is not routed, because only `open` findings are. Its `detail` says what must hold in the built code.
- **A required check on its task.** It counts as part of the task's `<action>` and `<verify>`. Where its `detail` contradicts either of them, the finding wins: a check in `<verify>` that expects the opposite is replaced by the same check expecting what `detail` requires, and every other check stays. It wins over the task only, never over the spec (an acceptance criterion, a listed Protected Behavior or a Boundary).
- **Satisfied.** The built code does what `detail` requires, established by comparing the two. A test never replaces that comparison, and an exception for a test (deferred, in `## Not Tested`, or raised as `route: qa`) lifts only the test.
- **Carried test work.** With `catchable-by: test`, the behavior in the finding counts as a listed Protected Behavior of its task, for QA, for the stages, and for the related tests of the `testing-standards` skill, Section 8. QA writes `carried F<n>` in the reason of its Test Ledger entry. A feature has carried test work when a finding is `carried` with `catchable-by: test`, or when a Test Ledger entry names `carried F<n>`. The second half keeps QA in the loop for later fixes, after the status has changed to `resolved` or `open`.
- **Its task ID.** When the Architect renumbers, removes or replaces that task, it changes the ID to the task that now takes the finding in. When no task can, it plans the finding itself and sets `planned (<task id>)`.
- **How it ends.** Only the Reviewer in Self Mode settles it. Reopening it there is its first routing and not a repeat, so the repeat rule (`route: user`) applies only if it comes back after that fix.

## 9. The Stop Protocol

A stop is the only time a role waits for the user. Each role's definition lists the stops it may raise. It may raise no others.

To stop:

1. Write `stop: <type>` in `status.md`, and the stop block below `stop_detail:`. The block must let the user decide without opening other files.
2. Append the `## History` line. It must contain `stop <type>` (for example `stop ship-approval`) so the ledger can count it.
3. End your run with the stop block as your final message. Do not continue past the stop in the same run. If anything reaches your session after the stop, even the user's answer typed into your own pane, do not act on it and change no file. Reply only that the answer goes to the coordinator, or, when no coordinator runs, to a fresh instance of your role started with `Resume. The user's answer to your <stop type> stop: "<their words>"`.

The stop block is laid out for reading at a glance, never as a paragraph:

```markdown
**<Stop type>: <the decision, as one question>**

**Context**
- <one fact the user needs to decide, per bullet: what happened, what it affects>

**Options**
1. <option> - <what happens if chosen>
2. <option> - <what happens if chosen>

**Recommended:** <option number>. <the reason, in one line>

**Reply:** a number, or your own words.
```

- Each option names exactly one action, taken by one role. Never put a choice inside an option ("the Architect or QA"): that forces a second stop.
- Keep each bullet to one line. Give only what the decision needs; point to a file for the full text, but never instead of the facts.
- Use no `#` headings inside the block: `status.md` uses them for its sections.
- Each role's definition says what its stops put under Context and Options.

To resume, a fresh instance of your role is started with a `Resume` instruction that quotes the user's answer. This is the only way a stop is cleared. When `status.md` shows your stop and your prompt carries that instruction, the quoted answer is the user's decision: act on it, set `stop: none`, remove the stop block below `stop_detail:`, and continue from the state files. You do not need your earlier context, and you do not need the user to repeat the answer to you directly.

An answer that leaves the choice to you ("you decide", "whatever you think is best", "you handle it") is the user's choice of your **Recommended** option. Act on it as you would on that option's number. Do not stop again to ask the same question.

Do not ask for confirmation of work that was already approved. Approved work proceeds without a stop.

## 10. Heavy Test Runs

Only one heavy test job runs on a machine at a time.

- **Heavy:** a run that includes browser tests, a run that starts or uses a local cloud or database, and the full test command of `## Commands`, whatever its size. **Not heavy:** small unit test runs, lint, type checks, builds, and the app or capture script of QA's Verify, which is not a test run.
- This applies with Auto-merge on or off, to every role that runs such tests. It changes how a test runs, never which tests run: a `<verify>` that names a heavy test without the script is run through the script, and that is no deviation.
- The call takes the command as one argument, quoted for the shell:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/heavy-run.mjs" -- "<command line>"
```

If `${CLAUDE_SKILL_DIR}` is not substituted in your environment, the script is at `scripts/heavy-run.mjs` inside this skill's folder.

- Waiting for another heavy job is normal and counts against the time limit of the shell call: run it in the background when it may take longer than the limit. Never run the command without the script to avoid waiting.
- Exit 75 with the message that the command did not run: no test ran, so it is no test result. Run it once more. When that repeats, treat it as a verification that cannot run, under your role's own definition (the Builder: a `blocker` stop; QA: a Category C failure).
- The gates take the lock for `--test` by themselves. Never wrap the gates script in this one: the lock would then also cover lint.
