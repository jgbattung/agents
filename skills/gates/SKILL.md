---
name: gates
description: Runs the mechanical quality gates on a feature branch - test and lint commands, skip markers and debug leftovers on added lines, AI attribution in commit messages, protected files, and branch freshness. Used by the Builder before it hands over, by the coordinator after the build, and by the Integrator before shipping.
user-invocable: false
---

# Gates

The gates are a script, not a judgment call. Run it, read its result, and do not re-check by hand what it already checked.

## When to Run

- By the Builder, before it hands over, as Step 6 of the `builder-role` skill says. That step defines the run and what may be fixed; it replaces no run below.
- After the build (and after QA, when QA ran), before the Reviewer.
- Again after any fix, before the Reviewer looks at the branch again.
- By the Integrator, immediately before drafting the PR.

## How to Run

Run from the root of the project being checked, on the feature branch:

```bash
node "${CLAUDE_SKILL_DIR}/scripts/gates.mjs" \
  --base <base-branch> \
  --test "<test command>" \
  --lint "<lint command>" \
  --protected <path,path> \
  --notes .gsd/<slug>/notes.md
```

If `${CLAUDE_SKILL_DIR}` is not substituted in your environment, the script is at `scripts/gates.mjs` inside this skill's folder.

Where the values come from:

| Flag | Source |
|---|---|
| `--base` | The **Base Branch** in `.gsd/<slug>/spec.md`, as a plain branch name. The script compares with `origin/<base>`, after a best-effort fetch, when that ref exists, else with the local base |
| `--test` | The `test` entry of `## Commands` in `.gsd/project-context.md`. Omit the flag when the entry is `none`, or when Auto-merge is on (`## Workflow options`, as `state-machine` defines it), because the named CI checks then run the full suite before the merge. Read the option from the file at every run, never from memory. The Builder's run always omits the flag. The script runs the command under the machine-wide lock of `state-machine` Section 10 by itself, so a run with `--test` may first wait for another heavy job: run it in the background when it may pass the shell call's time limit |
| `--lint` | The `lint` entry of `## Commands`. Omit the flag only when the entry is `none` |
| `--protected` | The **Protected files** entry of `## Conventions` in `.gsd/project-context.md`, comma-separated. Omit when there are none |
| `--notes` | Always pass it, except in the Builder's run, which always omits the flag. The script records its own findings, so no role has to restate them |

Add `--json` for a machine-readable result.

## What It Checks

| Check | Result | Finding route |
|---|---|---|
| `test` - the test command exits non-zero (not run with Auto-merge on) | Fails | architect |
| `test-lock` - the lock could not be taken, so the test command did not run | Fails | user |
| `lint` - the lint command exits non-zero | Fails | direct |
| `skip-marker` - a skipped, focused, or pending test on a line this branch added, in a test file | Fails | qa |
| `debug-leftover` - console output, a debugger statement, or an unresolved marker comment on a line this branch added, outside prose and data files. Console output in a command-line script is allowed | Fails | direct |
| `ai-attribution` - AI attribution in a commit message on the branch (Rule Zero of the `git-standards` skill) | Fails | user |
| `protected-file` - CI or deploy configuration, a dependency manifest or lockfile, build configuration, or a path given with `--protected` was changed | Warning | none |
| `branch-freshness` - the base branch has commits this branch does not | Warning | none |

"A line this branch added" means a `+` line of `git diff <base-ref>...HEAD`, where the base ref is `origin/<base>` or the local base as the `--base` row says. Anything that was already there is not the branch's doing and is not flagged.

A command-line script is a file whose first line starts with `#!`, or a file that a script in the `package.json` at the repository root runs directly with `node`, `tsx` or `ts-node`, both read at `HEAD`. A file such a script only imports, a file run with `--test`, and every other file are still flagged. Debugger statements and unresolved markers are flagged everywhere. A `#!` first line settles a script the gates do not recognize.

## Reading the Result

- The first line of output is always `Gates: PASSED` or `Gates: FAILED` (or a JSON object with `--json`). **No output means the script did not run.** Never record a pass you did not see printed.
- **Exit 0:** nothing failed. Warnings may still be listed.
- **Exit 1:** at least one check failed. Each failure is already written to `## Findings` in `notes.md` with its route. A failure that matches an earlier finding (same check and file and added line, or the same commit for `ai-attribution`; line numbers are ignored) is handled by that finding's status:
  - `accepted by user`: the failure is honored. It does not fail the gates, nothing is written, and it is listed as a warning naming the accepted finding.
  - `open` or `planned`: already recorded. Nothing new is written, and the failure still fails the gates.
  - only `resolved (...)`, fixed or answered: the failure still fails and is written once with `route: user`, naming the earlier finding. A re-run does not write it again.
  - no match: written as a new finding with its normal route.

  `test` and `lint` failures have no location, so they are never honored or escalated: each failing run without an open finding for that check writes a new one. The same holds for `test-lock`, which is no test result: its finding goes to the user, and the gates run again once they answered.
- **Exit 2:** the script was called wrongly (missing `--base`, or a base branch that exists neither on `origin` nor locally). Fix the call.

With Auto-merge on, a pass says nothing about the tests, and the `## History` line of the coordinator and the Integrator, pass or fail, says `full suite left to PR CI (<check names>)` with the check names from the option. The Builder's line makes no statement about the full suite. No line may claim that the tests or the full suite passed in that run. This holds also when the `test` entry is `none`. With Auto-merge off, the line carries no such statement, also when `--test` was omitted because the entry is `none`.

Warnings never block. A protected-file warning for a file the plan explicitly called for needs no action. Every other warning is listed in the PR description under "Sensitive Files Changed" or mentioned to the user.

The script does not fix anything, and the coordinator and the Integrator fix nothing on its behalf. Findings are resolved by the role their route names. The Builder fixes only what its Step 6 allows.
