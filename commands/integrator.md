---
description: Spawn the Integrator subagent directly, outside the coordinator, to draft and ship the PR
argument-hint: [optional context]
---
Spawn the **Integrator** subagent via the Agent tool now. Do not run gates, draft the PR,
push, or open the PR inline yourself.

This command is for running the Integrator by hand. `/coordinator` runs the whole pipeline.

Rules:
- Never spawn with `isolation: "worktree"`. The Integrator pushes the feature branch from
  the current working directory.
- **No editorializing:** the spawn prompt contains only the feature slug, the branch, the
  state folder `.gsd/<slug>/`, and the user's request verbatim.
- For risk tier 1 or 2 the Integrator works in one run: it gates, drafts, pushes, and opens
  the PR with no stop. For tier 3, and with Auto-merge on for a tier 1 or 2 feature with manual
  steps before the merge, it works in two runs. Its first run writes `explainer.html`
  and ends on a ship-approval stop: show the PR draft verbatim and wait. Then start a fresh Integrator with
  `Resume. The user's answer to your ship-approval stop: "<the answer, verbatim>"`.
  Never approve on the user's behalf - when it stops, nothing is pushed until the user says so.
- When it reports back, relay the PR URL (or the manual fallback) and every warning.

The user's request: $ARGUMENTS
