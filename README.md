# Local AI Agent Workflow

A set of AI agent roles, skills, and scripts that take a ticket from plan to pull request, with you deciding at the points that matter and nowhere else.

Setting up a new machine, or asked by the user to set this repo up? Follow **Setup** below, in order.

The workflow is built on three rules:

1. **Every role works in its own session.** No single context holds the whole feature.
2. **Roles hand off through files, never through a summary.** The files in `.gsd/` are the shared source of truth.
3. **You own the decisions.** You approve the spec, you rule on exceptions, and you merge every PR, unless the project turns on Auto-merge, where the coordinator merges a PR after the named CI checks pass.

The repository can live at any path. It is installed into the tools that use it by a script (see **Setup**).

---

## The Roles

| Role | Invoke | What it does | Edits |
|---|---|---|---|
| **Spec** | `/spec` | Interviews you in rounds, researches the codebase, and writes one epic spec and a breakdown into tickets. A fresh-context Reviewer reviews it before you approve it once. Starts all new work, and sets the project up the first time. | `.gsd/` and `backlog/` |
| **Architect** | `/architect` | Plans each ticket from the approved spec, with no questions to you (Ticket Planning Mode). Also plans fixes that change the spec, and investigates failed builds. | `.gsd/` only |
| **Coordinator** | `/coordinator` | Runs the plan through the roles below and brings you in only at a stop. Starts a ticket only when its dependencies' PRs are merged, and with Auto-merge on merges each PR after the named checks pass. It routes; it never writes content or answers for you. | Status lines, and at the merge step the `merge:` line and findings holding the facts verbatim |
| **Builder** | run by the coordinator | Implements the plan's tasks, one atomic commit each. Builds only what was planned. Before it hands over, it runs the gates without the tests and fixes lint failures and debug leftovers on its own lines. | Source code |
| **QA Engineer** | run by the coordinator | Writes the failing tests before the Builder builds (test-first), then after the build confirms they pass and verifies the running app (Verify). Never edits source. | Tests, and evidence under `.gsd/` |
| **Reviewer** | run by the coordinator, or `/reviewer` | Reviews a spec and each ticket's plan before the build (Plan Mode), the finished branch against its spec, and another developer's PR against its ticket. In its review of the finished branch it judges each captured mockup pair for structural match. On an epic spec, Plan Mode flags any decision deferred to a later role and, with Visual alignment on, a non-small UI surface missing its Visual decisions entry or mockup, and a small-addition exception that does not meet the definition. | Review files only |
| **Integrator** | run by the coordinator | Runs the gates and drafts the PR. For risk tier 1 or 2 it pushes and opens the PR in the same run; for tier 3, and with Auto-merge on for tier 1 or 2 work with manual steps before the merge, it writes an explainer page and waits for your approval first. With Auto-merge on, it also states in the PR where the tests ran, refreshes that entry when it pushes to an open PR, and then hands the PR to the coordinator's merge step. It never merges. | The PR draft and explainer only |

`/builder`, `/qa`, and `/integrator` also exist for running a single role by hand.

---

## How a Ticket Flows

```
you ── idea, PRD, bug ──> /spec ── interview ──> Reviewer (Plan Mode) ──> you approve the spec     (gate 1)
                                                                              │
                                                              epic spec + tickets in backlog/
                                                                              │
/coordinator <ticket> ──> Architect (plans the ticket) ──> Reviewer (Plan Mode, the plan)
                                                                              │
Coordinator ──> QA (test-first) ──> Builder ──> QA (after build + Verify) ──> gates ──> Reviewer ──> Integrator
                                          ^                                          │              │
                                          └──────── fixes, routed by rule ───────────┘     tier 1 or 2: push + PR
                                                                                           tier 3: PR draft ──> you approve  (gate 3)

                    a role may stop on an exception ──> you decide                           (gate 2)

With Auto-merge on only:  Integrator ──> Coordinator (merge: wait for the named checks, then merge)
```

`/spec` runs once per feature or epic. Each ticket then runs through `/coordinator <ticket ID>`, or bare `/coordinator` runs every ready ticket (see **The Loop**). A ticket or request without a spec gets "run `/spec`".

Per ticket, the stages run in this order: `plan-review`, `test-first`, `build`, `qa`, `gates`, `review`, `ship`, `merge`, `done` (`merge` only with Auto-merge on). The Builder runs the gates itself before it hands over, and the `gates` stage after QA is unchanged. In **test-first**, QA writes tests through public interfaces and confirms each fails for the stated reason (an assertion on the missing behavior); the Builder then turns them green without editing them. After the build, QA confirms they pass, fills gaps, and runs **Verify**. `test-first` is skipped when the spec's Protected Behaviors read `None - this work changes no behavior`, and `qa` too unless the spec has a mockup AC (a `proof: runtime` criterion naming an approved mockup), in which case QA only runs Verify, unless it has test work (a ledger test or an open `route: qa` finding). A carried finding that a test can catch also keeps both `test-first` and `qa`. With Auto-merge on, the local runs cover related tests only and the full suite runs in PR CI.

### The three gates

| Gate | When | What you decide |
|---|---|---|
| **1. Spec approval** | Once per feature, before any ticket is written | The objectives, the acceptance criteria and how each is proved, the boundaries (Always, Ask, Never), the decisions made for later roles, the tickets with their risk tier and dependencies, and the **Protected Behaviors** of each ticket (the test budget) |
| **2. Exceptions** | Only when something leaves what you approved | An Ask boundary, a build deviation or blocker, a fix that changes an acceptance criterion or an existing protected behavior, a listed behavior that cannot be tested, a finding still open after the third review, a finding that came back after its fix, a problem at the merge step that no fix from the Architect can settle |
| **3. Ship approval** | Before anything is pushed, for risk tier 3, and with Auto-merge on for tier 1 or 2 work with manual steps before the merge | The PR title and description, the commits going out, any manual steps needed before the merge, and the `explainer.html` page. With Auto-merge off you merge the PR yourself. With Auto-merge on you choose "Ship and merge" (the coordinator merges it after the named checks pass) or "Ship only" (you merge it). Otherwise tiers 1 and 2 open the PR without a stop |

Roles do not stop to report progress or to re-confirm approved work.

### How fixes are routed

Every problem a role raises is a **finding** with a route. The first rule that matches wins:

| Route | When | Who fixes it |
|---|---|---|
| `user` | AI attribution in commit history, or a finding that came back after its fix | You decide |
| `qa` | The finding concerns test code only | QA Engineer |
| `direct` | It names the exact location to change, changes no protected behavior, and a failing test or gate check already proves it. The one exception: a mockup mismatch the Reviewer located, proved by its captured pair and confirmed by recapture | Builder, with no re-planning |
| `architect` | Everything else | Architect plans a phase and Builder builds it. You approve the phase only when it would change an acceptance criterion, an existing protected behavior, or an Ask or Never boundary |

A problem the coordinator finds at the merge step takes its route from its own table in the `coordinator` skill: a failed check or a conflict goes to the Architect, the rest to you. Any change to a tier 3 branch after approval needs a new ship approval, except a clean update from the base.

From the third plan review of a ticket on, only a blocker, a finding about sign-in, security or data loss, or one that no task can take in goes back to the Architect. What goes to you is unchanged. Every other important finding is `carried` on its task: the Builder satisfies it before ticking, QA tests it when a test can catch it, and the Reviewer checks it against the built code before the feature can ship.

When the spec's Protected Behaviors read `None - this work changes no behavior`, QA is skipped, unless the spec has a mockup AC: then QA only runs Verify, unless it has test work (a ledger test or an open `route: qa` finding). A carried finding that a test can catch also keeps `test-first` and `qa`.

---

## State (`.gsd/`)

All state lives in a `.gsd/` folder in the project, excluded from git. Each feature has its own folder, named after its branch, so several features can be in progress at once.

```
.gsd/
  project-context.md        stack, conventions, commands, workflow options
  specs/<spec-slug>.md      epic specs written by /spec (drafts as .draft.md until approved), and their plan reviews (.review.md)
  specs/<spec-slug>/        approved mockups for that spec, one HTML file per surface
  <slug>/
    spec.md                 the ticket's spec, written from the epic spec
    plan.xml                the tasks
    status.md               where the pipeline is, and any open stop
    notes.md                decisions, deviations, findings, test ledger
    review.md               the Reviewer's last review
    pr.md                   the PR draft awaiting your approval
  peer-reviews/<slug>.md    reviews of other developers' PRs
  runs/                     the coordinator's run record in Orca, one per workspace
```

Git records what changed. These files record only what git cannot: what was approved, where things stand, and what went differently. The full protocol is the `state-machine` skill.

---

## Skills (`skills/`)

### Roles

| Skill | Description |
|---|---|
| `spec` | The `/spec` role's definition. Invoked as `/spec` (`$spec` in Codex). |
| `architect` | The Architect's definition. Invoked as `/architect`. |
| `coordinator` | The coordinator's definition. Invoked as `/coordinator`. Its `scripts/wait-role.mjs` waits for a role's pane and reports one of `finished`, `working`, `needs-user`, `idle` or `gone`. Its `scripts/run-watch.mjs` records a run in Orca, so that one cut off by a restart is resumed. |
| `builder-role`, `qa-role`, `reviewer-role`, `integrator-role` | The Builder, QA Engineer, Reviewer, and Integrator definitions. The Claude agent of each role loads its skill; in Codex the coordinator runs it as `$builder-role` and so on. Not invoked directly in Claude (use `/builder`, `/qa`, `/reviewer`, `/integrator`). |

### Workflow

| Skill | Description |
|---|---|
| `state-machine` | The `.gsd/` layout, the status and notes files, finding routes, and the stop protocol. Its `scripts/heavy-run.mjs` runs one heavy test job at a time on a machine: browser tests, local cloud or database suites, and the full test command wait for each other across worktrees and projects. Loaded by every role. |
| `gates` | The mechanical checks as a script: test and lint commands, skip markers and debug leftovers on added lines, AI attribution in commits, protected files, branch freshness. Console output is allowed in command-line scripts (a `#!` first line, or run directly by a root `package.json` script). The Builder, the coordinator and the Integrator run it. The test command runs under the `heavy-run.mjs` lock of `state-machine`. With Auto-merge on the test command is skipped. Compares the branch with the freshly fetched base when there is an `origin`. |
| `testing-standards` | What earns a test, what never does, how strong a test must be, how tests are pruned and judged, and which tests run locally and which are left to CI. |
| `review` | The code quality review the Reviewer applies. Also usable on demand. |
| `git-standards` | Commit message format and the no-AI-attribution rule. |
| `backlog-protocol`, `backlog-list`, `roadmap-generator` | The `backlog/` folder format, listing, and roadmap. Used when the Backlog option is on. |

### Per-project options

`/spec` asks about these once per project and records the answer under `## Workflow options` in `.gsd/project-context.md`. With an option off, no role reads the files it covers.

| Option | What it turns on |
|---|---|
| **Visual alignment** | For UI work, `/spec` runs a `lavish` review round with a proposed mockup for each surface that is not a small addition, and records the approved mockups in `.gsd/specs/<spec-slug>/` and in the spec's Visual decisions. The Reviewer's Plan Mode checks the spec's Visual decisions and small-addition exceptions against the definition in `lavish/spec-questions.md`. |
| **Backlog** | The `backlog/` folder, `roadmap-generator`, and the Notion mirror. `/spec` turns it on, because it writes tickets there. The coordinator accepts a ticket ID or `next`, and the Integrator closes the item when its PR opens. |
| **Auto-merge** | The coordinator merges each PR after the named CI checks pass. Written `- Auto-merge: on (checks: <name>; <name>) \| off`, off by default. It needs a CI check that runs the full test suite on PRs into the Base branch. The full suite is then left to those checks: the Architect plans, and the Builder and QA run, only the related tests, affected end-to-end tests included (only QA uses the full test command, when the test runner cannot select tests at all), and the gates run without the test command. After a fix that touched neither app code nor shared test setup or configuration, QA re-runs only the tests that fix can affect and keeps the runtime checks that already passed. |

### On demand

| Skill | Description |
|---|---|
| `impeccable` | Frontend design toolkit (`/impeccable <command>`). `/spec` selects it for UI work when the project has `PRODUCT.md` or `DESIGN.md` at its root, as design context only; otherwise you invoke it. |
| `copywriting`, `copy-editing` | Marketing and page copy. Selected by `/spec` when the work involves copy. |
| `lavish` | Turns plans, comparisons, and reports into reviewable HTML pages. |
| `back-prop` | Back-propagates reusable components from a deployed prototype into the canonical component library. |

> To add a skill, create `skills/<name>/SKILL.md` with a `name` and a `description` in its frontmatter, then run the install script again. `/spec` uses the description to decide relevance and records the skills it selects on the spec's `Skills:` line, so the Builder and QA Engineer load exactly those.

---

## Setup

This section is a runbook for a new machine (Windows or macOS). If you are an agent running it, work through the steps in order. A step marked **User** needs the person: stop, explain what is needed and why, and for a terminal command suggest they type `! <command>` so it runs in this session. Never guess an identity (name, email) or a secret (token).

### 1. Prerequisites

Check each tool first with its version command, and install only what is missing.

| Tool | Needed for | Windows (PowerShell) | macOS (Homebrew) | Check |
|---|---|---|---|---|
| Claude Code | Everything | `winget install Anthropic.ClaudeCode` | `brew install --cask claude-code` | `claude --version` |
| `git` | Everything | `winget install --id Git.Git -e --source winget` | `brew install git` | `git --version` |
| Node.js 22.13+ | The install script, the gates script, the coordinator's run record, and the optional Lavish and Notion pieces | `winget install OpenJS.NodeJS.LTS` | `brew install node` | `node --version` |
| GitHub CLI (`gh`) | The Integrator (opening PRs), the Reviewer (reading PRs), and tickets given as GitHub issues | `winget install GitHub.cli` | `brew install gh` | `gh --version` |
| Codex CLI | Running roles in Codex instead of Claude Code (optional, see **Claude or Codex per role**) | `npm install -g @openai/codex` | `npm install -g @openai/codex` | `codex --version` |
| Orca | Running each role in its own pane of the ticket's tab (see step 5) | [Download the installer](https://orca.dev/download) | `brew install --cask stablyai/orca/orca` | Open the app |

Homebrew itself is installed from [brew.sh](https://brew.sh). Open a new terminal after installing a tool so it is on the `PATH`.

### 2. User steps

These cannot be done by an agent. Each one is **User**.

1. **User:** sign in to Claude Code. Run `claude` and follow the browser prompts.
2. **User:** sign in to GitHub with `gh auth login`.
3. **User:** set the git identity. Ask which email to use, because work and personal machines differ.
   ```bash
   git config --global user.name "Your Name"
   git config --global user.email "you@example.com"
   ```
4. **User, only to run roles in Codex:** sign in to Codex with `codex login`.
5. **User, Windows only:** turn on Developer Mode (Settings, System, For developers) so symlinks can be created. Without it the install in step 4 fails.

### 3. Clone anywhere

```bash
git clone https://github.com/jgbattung/agents.git
cd agents
```

### 4. Install

The install script links each agent, skill, and command individually into the tool's folders, and links `AGENTS.md` as `~/.claude/CLAUDE.md`. It never overwrites anything: an existing path is reported and skipped. It does remove a link in those folders that points into this repository at something that no longer exists, such as a deleted skill (`--dry-run` reports it as `would remove-stale`).

A global install also merges `settings/claude.json` into `~/.claude/settings.json`. It adds each missing setting, creates the file if it does not exist, and never changes a value that is already there: a differing value is kept and reported as `differs`. A `settings.json` that is not valid JSON is left untouched and reported as skipped. The template includes `attribution` turned off, because the roles never add AI attribution to commits or PRs (Rule Zero of the `git-standards` skill) and the gates fail a branch that has any, so Claude Code's own default must not add it behind their back. To change a carried preference, edit `settings/claude.json`.

```bash
# See what it would do
node scripts/install.mjs --dry-run

# All projects (links into ~/.claude, merges the settings template)
node scripts/install.mjs

# One project only (links into <project>/.claude; settings are not touched)
node scripts/install.mjs --project /path/to/project

# Codex, all projects (skills into ~/.agents/skills, AGENTS.md as ~/.codex/AGENTS.md; no settings)
node scripts/install.mjs --provider codex

# Codex, one project only (skills into <project>/.agents/skills)
node scripts/install.mjs --provider codex --project /path/to/project
```

Run the script once per tool you use: the Claude install and the Codex install are separate. The Codex install links no agents or commands, because Codex has neither; it runs the roles as skills.

- If a target folder such as `~/.claude/skills` is itself a symlink to somewhere else, the script refuses to link into it and says so. Remove that link first, or use a project install.
- On Windows, an `EPERM` error on `symlink` means Developer Mode is off. Go back to the **User** step in step 2.
- After pulling new agents or skills, run the script again. Existing links are left alone.

`AGENTS.md` is the global instructions file. It carries the provider-neutral name; the script links it to the name each tool expects.

### 5. Orca

1. Install Orca (step 1).
2. **User:** sign in to Orca.
3. Open a Claude Code terminal in Orca once. Orca then writes its own hooks, status line, theme, the `ctrl+alt+g` shortcut, and its skills (`orca-cli`, `orca-computer-use`, `orchestration`). None of these are in this repository.
4. Add your repositories in Orca again. Whether signing in restores them is not confirmed, so expect to re-add them.

For sharing `.gsd/` between workspaces, see **Runtimes > Orca** below.

### 6. Optional

- **Impeccable design hooks:** in a project where you use `/impeccable`, run `impeccable hooks on`. It writes the hooks itself.
- **Notion backlog mirror:** only for allowlisted personal projects. Follow `skills/backlog-protocol/scripts/notion-sync/README.md`. Run `npm install` in that folder once per machine. On macOS, set `NOTION_TOKEN` in your shell profile (for example `export NOTION_TOKEN=...` in `~/.zshrc`) instead of a Windows user variable. A failed sync never blocks anything.

### 7. Verify

1. `node scripts/install.mjs --dry-run` reports `0 would link` and every setting `already-set`. A setting reported as `differs` is not an error: the existing value was kept, so tell the user which one.
2. After a Codex install, `node scripts/install.mjs --provider codex --dry-run` reports `0 would link`.
3. `gh auth status` shows you are logged in.
4. Start a new Claude Code session in any project and type `/`. You should see `/spec`, `/architect`, `/coordinator`, `/builder`, `/qa`, `/integrator`, and `/reviewer`. If they are missing, read what the dry run reports.
5. Inside Orca, the Orca status line shows in a Claude Code terminal.

### 8. What does not carry over

Out of scope for this repository, so expect to rebuild or skip them:

- Claude Code memory (`~/.claude/projects/*/memory/`).
- In-progress `.gsd/` state in your projects.
- The permission allowlist. It is rebuilt as you approve commands.
- Orca's local repository and workspace list (see step 5).

---

## Verify

When the spec has acceptance criteria tagged `proof: runtime`, QA's run after the build starts the app with the `dev` command from `## Commands` in `.gsd/project-context.md` (with `url`, the local address; `/spec` asks for both during project setup, `none` for a project with no app). It exercises each runtime criterion through Playwright, or through Orca's browser inside Orca, guided by `FEATURE_MAP.md` at the repository root when the project has one (a map of its routes and screens). For each criterion it saves a screenshot and the console errors to `.gsd/<slug>/evidence/` (never committed) and records pass or fail under `## Verification` in `notes.md`. For a mockup criterion, QA captures every approved state, built and mockup, at 1440x900 and 390x844, records `captured` instead of pass or fail, and recaptures after a fix; the Reviewer judges the match. With Auto-merge on, a re-check after a fix that touched neither app code nor shared test setup or configuration repeats only the criteria that are missing, failed, out of date or named by a finding. The PR lists the results; GitHub has no way to attach the images, so the evidence stays local. A failed criterion is a defect routed to the Architect. An app that cannot start, or a missing `dev` command, is routed to you as an environment problem, and the ticket is parked.

## The Loop

Bare `/coordinator`, on a branch with no unfinished feature, runs tickets one at a time in the current workspace. `/coordinator loop` does the same, and on a branch with an unfinished feature that is not parked it runs that feature first:

- **Selection:** a ticket waiting at the merge step first, then unfinished features, then `ready` tickets that have a `spec:`, in the last two cases only when every ticket in `depends:` is merged. P0 first, lowest ID next. Each ticket runs to `done`, then the next is picked. `/coordinator <ID>` still runs a single ticket.
- **Dependencies:** a ticket waits until every dependency's PR is merged into the Base branch, and each ticket's branch starts from the fetched Base branch. A ticket that was replaced counts as merged when all its replacements are.
- **Merging (Auto-merge on):** the coordinator waits for every named check on the PR's head, updates the PR from the base when it is behind, and merges with a merge commit. A failed check is re-run once; a failure or a conflict goes to the Architect, and anything it cannot settle comes to you. It never uses `--admin`, never force-pushes, and does not merge on a branch with a merge queue.
- **Parking:** a ticket that ends on a stop or an open finding for you is parked, the workspace is marked with a notification naming the ticket and the stop, and the loop moves on. Tickets that depend on a ticket whose PR is not merged wait. A Builder that stops sets its unfinished work aside in a named stash, so the loop can switch branches, and restores it when the stop is answered.
- **Batched stops:** when nothing is runnable, the coordinator shows every open stop, one at a time, each labeled with its ticket ID. Each answer resumes that ticket on its own branch, and the loop continues.
- **Finish:** when nothing is runnable and nothing is parked, it reports the PRs opened in this run, saying whether each was merged, and runs the ledger. Before that, it lists each waiting ticket with the dependency it waits on and that PR's URL or the reason.

With Auto-merge off, an unattended run stops at the first unmerged dependency: merge that PR and run `/coordinator` again. After the spec is approved, your actions are answering the batched stops and, where the coordinator does not merge, merging PRs.

---

## Quick Start

1. Complete **Setup**.
2. In your project, start the spec. The first run in a project also asks for the team's conventions, the test and lint commands, and the workflow options.
   ```
   /spec <idea, PRD path, GitHub issue, bug, backlog ID(s), or epic name>
   ```
3. Answer the interview rounds, then approve the spec. `/spec` writes the epic spec to `.gsd/specs/` and the tickets to `backlog/`.
4. Run the pipeline for every ready ticket (inside Orca, `/spec` opens the coordinator for you, to its right). Use `/coordinator <ticket ID>` to run one ticket:
   ```
   /coordinator
   ```
5. Answer the stops as they come. For a risk tier 3 ticket, and with Auto-merge on for a tier 1 or 2 ticket with manual steps before the merge, the last one is the PR draft; otherwise the PR opens by itself. With Auto-merge off, you merge each PR; with it on, the coordinator merges them, except those you chose "Ship only" for and those kept for you because of their manual steps.

To review someone else's PR, check out their branch and run `/reviewer <PR number> <acceptance criteria>`.

---

## Runtimes

| Runtime | Status | How roles run |
|---|---|---|
| **Claude Code** | Built | `/spec` in its own session. Every other role as a subagent of the coordinator's session. |
| **Codex CLI** | Built | Each role in its own Orca pane. Outside Orca, `/spec`, the Architect, and single roles run by hand (`$spec`, `$architect`, `$builder-role`, and so on). Outside Orca, the `/spec` review runs by hand in a fresh session (`$reviewer-role Plan Mode.`). The coordinated pipeline needs Orca. |
| **Orca ADE** | Built | Each role in its own pane of the ticket's tab, with one worktree per ticket. Each pane runs Claude Code or Codex. |

The roles, the state files, and the scripts are the same in all of them. Only the coordinator's runtime section differs.

### Claude or Codex per role

Each role can run in Claude Code or in Codex. The Reviewer defaults to Codex, and every other role to Claude. The defaults live in the `coordinator` skill's model table. They apply to roles the coordinator starts: `/reviewer` run by hand still uses Claude.

- **Project default:** a `## Role runtimes` section in `.gsd/project-context.md`, one line per role (`architect`, `coordinator`, `builder`, `qa`, `reviewer`, `integrator`), each `claude` or `codex`. You maintain it.
  ```markdown
  ## Role runtimes
  - builder: codex
  ```
- **For one feature:** tell the coordinator, for example "use Codex for QA". It records the choice on the `runtimes:` line of the feature's `status.md`, which overrides the project default, and uses it the next time that role starts.
- **Model and effort:** a Codex role runs on the model and effort equivalent to its Claude one. The table is in the `coordinator` skill, and a model is changed there only.
- **Orca required:** the coordinator starts a Codex role in an Orca pane. A role you run by hand in Codex uses that session's model.

### Orca

**Share `.gsd/` between workspaces.** Every workspace of a repository must see the same `.gsd/`, so that `project-context.md` is shared and each feature folder survives its workspace. This is set up automatically: the first time a role (`/spec`, the Architect, or the Reviewer in peer mode) runs in a repository, it runs `skills/state-machine/scripts/gsd-setup.mjs`. The script creates and git-excludes `.gsd/` in the primary checkout, creates an untracked `orca.yaml` there when none exists, and, inside a linked workspace, links the workspace's `.gsd` to the primary one. To set it up by hand, `orca.yaml` at the root of the primary checkout is:

```yaml
worktree:
  sharedDirectories:
    - .gsd
    - backlog   # only when the Backlog workflow option is on
```

**Share `backlog/` too.** When the project's Backlog workflow option is `on`, the script does the same for `backlog/`: it creates and git-excludes `backlog/` and `backlog/archive/` in the primary checkout, lists `backlog` in the `orca.yaml` it writes, and links each linked workspace's `backlog` to the primary one. Roles never create `backlog/` themselves. With the option off or absent, nothing about `backlog/` is done.

An existing `orca.yaml` is never edited, with one exception: when it is exactly the `.gsd`-only file an older version of the script wrote and the Backlog option is on, the script upgrades it to also list `backlog`. For a hand-written `orca.yaml` that does not list `.gsd`, the script warns and prints the lines to add. If it does not list `backlog` (option on), the primary warns, and a linked workspace refuses to link `backlog`: it exits with an error and the lines to add, because Orca only unlinks listed directories when a workspace is removed.

Known limits:

- If a team later commits its own `orca.yaml`, `git pull` silently replaces the ignored local copy. The next script run warns if `.gsd` is no longer listed.
- `git clean -x` in the primary checkout deletes `.gsd/`.
- Workspaces created before `.gsd/` existed in the primary are fixed by the script's link step the first time a role runs in them.

Each new workspace then gets `.gsd` as a link to the primary checkout's folder (a junction on Windows). Removing a workspace leaves the primary folder intact.

**A run cut off by a restart resumes by itself.** When Orca or Windows restarts in the middle of a run, a new coordinator continues it in its original scope, one ticket or the loop, unless the feature waits for you or its last sign of life was more than 5 minutes before the restart. One Orca automation named `Resume coordinator: <workspace folder name>` checks every 10 minutes, and costs no model usage when it does not resume. It is removed when the run finishes or you tell the coordinator to stop. Known limit: a pane you close less than 5 minutes before a restart looks cut off and is resumed.

**Run a ticket.** Create a workspace for the feature in Orca, open a Claude Code terminal in it, and run `/spec <request>`. After you approve the spec, `/spec` opens the coordinator loop in a new pane to its right, which runs the tickets one at a time in that workspace. The coordinator opens each role in a pane to its right and closes that pane when the role finishes, so the tab reads `/spec` | Coordinator | current role. While a role works, the coordinator tells you about every 9 minutes which role is running and for how long. Each pane's Claude session is named after its role (Coordinator, Builder, QA, Reviewer, Integrator, Architect), which becomes its terminal title. Starting with `/coordinator <ticket>` for a ticket without a spec tells you to run `/spec` instead. A stop marks the workspace unread with a comment, which fires a system notification.

**The Orca UI and the three gates.**
- **Spec approval** happens in the `/spec` pane.
- **Before ship approval (risk tier 3),** review the branch's diff in Orca and annotate the lines you want changed. A change you ask for there is unplanned work: send the annotations to the Architect, not to the Builder, so it is planned like any other fix. The coordinator also opens the PR draft (`.gsd/<slug>/pr.md`) as a tab in the workspace, where you can read it rendered or edit it before you answer, and opens `.gsd/<slug>/explainer.html` in your default browser. Then answer the ship-approval stop.
- **After the build,** use Design Mode in Orca's browser to point at UI elements you want adjusted. Those adjustments are unplanned work too, and go to the Architect the same way.

---

## REVIEW.md

A project can add a `REVIEW.md` at its repository root to steer the Reviewer in self mode. The Reviewer reads it when it exists and follows it. Useful contents:

- what a failure means in this repository (what must never ship);
- paths to skip, such as generated code;
- a cap on nitpicks;
- the evidence a finding needs: a `file:line` and a failing check where one exists.

On its third self review of a feature, the Reviewer hands every still-open blocker or important finding to you instead of routing it, so a review loop has a ceiling.

---

## Ledger

`skills/state-machine/scripts/ledger.mjs` turns a project's `.gsd/` histories into numbers: per feature, the review rounds, stops by type, findings by source, severity and `catchable-by` (the cheapest check that would have caught each Reviewer finding), findings sent to the user, and bugs that escaped from it (backlog items with `escaped-from:`). A finding counts as sent to the user once per feature when it has `route: user`, was `accepted by user`, or was shown by the coordinator (its `asked user F<n>` History line), even if it was rerouted later. Run it from the project root:

```bash
node skills/state-machine/scripts/ledger.mjs [--gsd .gsd] [--backlog backlog] [--json]
```

Use it to see which stop types and how many review rounds each feature needed, and which findings a lint rule, type, test, or gates check would have caught earlier (`catchable-by`).

---

## Tests

The scripts have tests. The role and skill files are verified by running a ticket through the pipeline.

```bash
node --test "scripts/*.test.mjs" "skills/*/scripts/*.test.mjs"
```

GitHub Actions runs this command on every pull request into `main`, as the check `Tests` (`.github/workflows/tests.yml`).
