#!/usr/bin/env node
// Waits for a role's Orca pane and prints one outcome.
//
//   node wait-role.mjs --terminal <handle> [--status <path> --history-count <n>] [--beat]
//   node wait-role.mjs --count --status <path>
//
// The first form prints {"outcome","terminal","elapsedSeconds","paneState"} within
// 9 minutes. The outcome is gone, needs-user, finished, idle or working. Without
// --status the feature has no status.md yet (planning a new ticket). The second
// form prints the number of History lines, the baseline of a later wait.
// --beat, for the coordinator's own run only, records a sign of life (run-watch.mjs)
// once when the script starts, and after every reading in which Orca listed the pane
// as live and that does not find needs-user or gone. The latter is dated when that
// list was asked for.
// Exit code: 0 for every outcome, 2 on a usage error.

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { beat as recordBeat, runOrca, workspaceRoot } from './run-watch.mjs';

const IDLE_MS = 5 * 60_000;
const PLANNING_MS = 30_000;
const ORCA_WAIT_MS = 15_000;
const WAIT_GRACE_MS = 5_000;
const PAUSE_MS = 5_000;
const LAST_READING_MS = 520_000;
const LIMIT_MS = 540_000;
const CALL_MS = 10_000;
// A sign of life is saved at the end of a reading but dated at its start, so just before the next
// save the saved one is as old as two readings and the pause between them: 26 + 5 + 26 = 57 seconds.
const READING_MS = 26_000;

const GATE_RECORD = /^-\s+\S+\s+integrator:\s*gates passed at [0-9a-f]{7,64}:/i;
const PANE_GONE_CODES = new Set(['terminal_exited', 'terminal_handle_stale']);

/** The lines starting with `- ` in the `## History` section. */
function historyLines(statusText) {
  const section = statusText.match(/^## History\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m);
  return section ? section[1].split(/\r?\n/).filter((line) => line.startsWith('- ')) : [];
}

export function countHistory(statusText) {
  return historyLines(statusText).length;
}

/** Whether a History line after the first `historyCount` is not the Integrator's gate record. */
export function hasCompletionLine(statusText, historyCount) {
  return historyLines(statusText).slice(historyCount).some((line) => !GATE_RECORD.test(line));
}

const readFile = (file) => fs.readFileSync(file, 'utf8');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitForRole({
  terminal,
  statusPath,
  historyCount,
  orca = runOrca,
  readStatus = readFile,
  beat = () => {},
  now = Date.now,
  sleep = pause,
}) {
  const start = now();
  const elapsed = () => now() - start;
  let paneState = 'unknown';
  let idleSince = null;
  let planningSince = null;
  let confirmedAt = null;

  const done = (outcome) => ({ outcome, terminal, elapsedSeconds: Math.round(elapsed() / 1000), paneState });

  // The envelope of one Orca call, or null when no time is left for it or it gave none.
  const call = async (args, timeoutMs) => {
    if (timeoutMs <= 0) return null;
    try {
      return await orca(args, timeoutMs);
    } catch {
      return null;
    }
  };
  const list = (args) => call([...args, '--limit', '10000'], Math.min(CALL_MS, LIMIT_MS - elapsed()));

  // One reading: sets paneState, and returns an outcome when the pane itself decides it.
  const read = async () => {
    paneState = 'unknown';
    confirmedAt = null;

    // `terminal list` comes before every `terminal wait`: waiting on a pane left from before an
    // Orca restart starts its old session again.
    // A sign of life is dated before this call, not after the reading: an old Orca can answer and
    // then restart, and a time after the new Orca's start blocks the resume.
    const listedAt = now();
    const terminals = await list(['terminal', 'list']);
    if (!terminals?.ok) return null;
    const pane = terminals.result.terminals.find((entry) => entry.handle === terminal);
    if (!pane && terminals.result.truncated) return null;
    if (!pane || pane.verdict === 'exited') {
      paneState = 'gone';
      return 'gone';
    }
    if (pane?.verdict === 'live') confirmedAt = listedAt;

    const worktrees = await list(['worktree', 'ps', '--agent-wait']);
    if (!worktrees?.ok) return null;
    const rows = worktrees.result.worktrees
      .flatMap((worktree) => worktree.agents ?? [])
      .filter((row) => row.address === terminal);
    if (rows.some((row) => row.state === 'waiting' || row.agentWait != null)) {
      paneState = 'waiting';
      return 'needs-user';
    }
    if (!rows.length && worktrees.result.truncated) return null;

    // Orca's process gets the grace on top of its own wait, so it can report a busy pane.
    const waitMs = Math.min(
      ORCA_WAIT_MS,
      LIMIT_MS - elapsed() - WAIT_GRACE_MS,
      listedAt + READING_MS - now() - WAIT_GRACE_MS,
    );
    if (waitMs < 1000) return null;
    const waited = await call(
      ['terminal', 'wait', '--terminal', terminal, '--for', 'tui-idle', '--timeout-ms', String(waitMs)],
      waitMs + WAIT_GRACE_MS,
    );
    if (waited?.ok && waited.result.wait?.satisfied) {
      if (!rows.length) paneState = 'no-agent';
      else paneState = rows.some((row) => row.state === 'working') ? 'background' : 'idle';
    } else if (waited?.error?.code === 'timeout') {
      paneState = 'working';
    } else if (PANE_GONE_CODES.has(waited?.error?.code)) {
      paneState = 'gone';
      return 'gone';
    }
    return null;
  };

  const completed = () => {
    try {
      return hasCompletionLine(readStatus(statusPath), historyCount);
    } catch {
      return false;
    }
  };

  while (elapsed() < LAST_READING_MS) {
    const outcome = await read();
    if (outcome) return done(outcome);
    // After every other reading that saw the pane live, the last one too: the coordinator goes on
    // or waits again.
    try {
      if (confirmedAt !== null) await beat(confirmedAt);
    } catch {
      // A missed sign of life never affects the wait.
    }

    const idle = ['idle', 'background', 'no-agent'].includes(paneState);
    idleSince = idle ? (idleSince ?? now()) : null;
    // A background command does not count here: no History line proves that the run ended.
    planningSince = idle && paneState !== 'background' ? (planningSince ?? now()) : null;

    if (idle) {
      if (statusPath !== undefined) {
        if (completed()) return done('finished');
      } else if (planningSince !== null && now() - planningSince >= PLANNING_MS) {
        return done('finished');
      }
      if (now() - idleSince >= IDLE_MS) return done('idle');
    }

    if (elapsed() + PAUSE_MS >= LAST_READING_MS) break;
    await sleep(PAUSE_MS);
  }
  return done('working');
}

function usageError(message) {
  process.stderr.write(`${message}\n`);
  return 2;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        terminal: { type: 'string' },
        status: { type: 'string' },
        'history-count': { type: 'string' },
        count: { type: 'boolean', default: false },
        beat: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    return usageError(error.message);
  }
  const { terminal, status, count } = values;
  const historyCount = values['history-count'];

  if (count) {
    if (values.beat) return usageError('--beat does not go with --count.');
    if (status === undefined) return usageError('--count needs --status <path>.');
  } else {
    if (!terminal) return usageError('Missing --terminal <handle>.');
    if ((status === undefined) !== (historyCount === undefined)) {
      return usageError('--status and --history-count go together.');
    }
    if (historyCount !== undefined && !/^\d+$/.test(historyCount)) {
      return usageError('--history-count must be a whole number of 0 or more.');
    }
  }
  // A mistyped path must not look like planning a new ticket.
  if (status !== undefined && !fs.statSync(status, { throwIfNoEntry: false })?.isFile()) {
    return usageError(`No status file at ${status}.`);
  }

  if (count) {
    process.stdout.write(`${countHistory(readFile(status))}\n`);
    return 0;
  }
  const workspace = values.beat ? workspaceRoot() : null;
  // The coordinator has just started this wait, so its run is active. This covers its turn since
  // the last wait.
  if (workspace !== null) recordBeat({ workspace });
  const result = await waitForRole({
    beat: workspace === null ? undefined : (at) => recordBeat({ workspace, now: () => at }),
    terminal,
    statusPath: status,
    historyCount: historyCount === undefined ? undefined : Number(historyCount),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

// Compare real paths: when the script is reached through a symlink (an installed
// skill folder), argv[1] is the link while import.meta.url is the target.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
