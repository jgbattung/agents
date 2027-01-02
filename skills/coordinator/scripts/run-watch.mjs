#!/usr/bin/env node
// Records a coordinator run, so that one cut off by an Orca restart is resumed.
// Run from inside the workspace, or give check the workspace.
//
//   node run-watch.mjs start --tool claude|codex --scope ticket|loop
//        [--ticket <ID>] [--branch <b> --status <path>] [--agent-args="<args>"]
//   node run-watch.mjs beat
//   node run-watch.mjs beat -- <command> [args]
//   node run-watch.mjs check [--workspace <path>]
//   node run-watch.mjs stop
//
// start records the run as it now stands and creates or updates the workspace's
// Orca automation, which runs check. Call it again to update the run. Write
// --agent-args with the `=`: its value starts with a dash. beat records a sign of
// life; with a command it does so around it and every 30 seconds while it runs,
// until the recorded Orca process is gone, and passes its output and exit code
// through. check prints `resume` (exit 0) or `do not resume: <reason>` (exit 1).
// The automation passes it --workspace, because Orca runs its precheck in the
// repository's primary checkout. stop ends the run and removes the automation.
// Exit code: 1 when start or stop fails, 2 on a usage error.

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const BEAT_MS = 30_000;
const DEAD_BEFORE_RESTART_MS = 5 * 60_000;
// The outside calls of a check add up to 45 seconds, below the precheck's 60.
const GIT_MS = 5_000;
const ORCA_MS = 10_000;
const PROCESS_MS = 15_000;
// How long a start or stop waits for another one of the same workspace.
const LOCK_MS = 60_000;
// The forms of a finding's route and status in state-machine Section 8.
const ROUTE = /^(direct|architect|qa|user|none)$/;
const STATUS = /^(open|accepted by user|(planned|carried|resolved) \(.+\))$/;

const SCRIPT = fileURLToPath(import.meta.url);

function output(command, args, timeoutMs, env) {
  const run = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, env, windowsHide: true });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`${command} failed: ${run.stderr.trim()}`);
  return run.stdout.trim();
}

export function runOrca(args, timeoutMs) {
  const run = spawnSync('orca', [...args, '--json'], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (run.error) throw run.error;
  // A failed command prints its envelope on stdout too, with exit 1.
  return JSON.parse(run.stdout);
}

function processStartedAt(pid) {
  if (!Number.isInteger(pid)) throw new Error(`Not a process ID: ${pid}`);
  const time =
    process.platform === 'win32'
      ? output(
          'powershell.exe',
          ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`],
          PROCESS_MS,
        )
      : output('ps', ['-o', 'lstart=', '-p', String(pid)], PROCESS_MS, { ...process.env, LC_ALL: 'C' });
  return Date.parse(time);
}

const gitBranch = (workspace) => output('git', ['-C', workspace, 'branch', '--show-current'], GIT_MS);

/** The result of one Orca call. Throws when it failed. */
async function ask(orca, args) {
  const envelope = await orca(args, ORCA_MS);
  if (!envelope?.ok) {
    throw new Error(`orca ${args.slice(0, 2).join(' ')}: ${envelope?.error?.message ?? 'no answer'}`);
  }
  return envelope.result;
}

/** The identity of an Orca instance. Throws unless both parts are valid, so a missing one never differs. */
function orcaIdentity({ pid, runtimeId } = {}) {
  if (!Number.isInteger(pid) || pid <= 0 || typeof runtimeId !== 'string' || !runtimeId) {
    throw new Error('No valid Orca process ID and runtime ID.');
  }
  return { pid, runtimeId };
}

async function runningOrca(orca) {
  const result = await ask(orca, ['status']);
  return orcaIdentity({ pid: result.app.pid, runtimeId: result.runtime.runtimeId });
}

function samePath(a, b) {
  const key = (value) => {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return key(a) === key(b);
}

/** The workspace of the current directory. Outside a repository no run is recorded there. */
export function workspaceRoot() {
  try {
    return path.resolve(output('git', ['rev-parse', '--show-toplevel'], GIT_MS));
  } catch {
    return process.cwd();
  }
}

const runsDir = (workspace) => path.join(workspace, '.gsd', 'runs');
const runFile = (workspace, extension) => path.join(runsDir(workspace), `${path.basename(workspace)}.${extension}`);
const automationName = (workspace) => `Resume coordinator: ${path.basename(workspace)}`;

/** Whether the record file holds the run of another workspace with the same folder name. */
function recordedElsewhere(workspace) {
  try {
    const record = JSON.parse(fs.readFileSync(runFile(workspace, 'json'), 'utf8'));
    return !samePath(record.workspace, workspace);
  } catch {
    return false;
  }
}

/** The text and content of the record of this workspace's run. Throws when there is none. */
function readRecord(workspace) {
  const text = fs.readFileSync(runFile(workspace, 'json'), 'utf8');
  const record = JSON.parse(text);
  if (!samePath(record.workspace, workspace)) throw new Error('The record is of another workspace.');
  return { text, record };
}

/** Writes a file so that a reader never sees half of it. */
function writeWhole(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, text);
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

const writeBeat = (workspace, now) => writeWhole(runFile(workspace, 'beat'), new Date(now()).toISOString());

export function beat({ workspace, now = Date.now }) {
  try {
    readRecord(workspace);
    writeBeat(workspace, now);
    return true;
  } catch {
    // No run, or it cannot be written: a missed sign of life can only lose a resume.
    return false;
  }
}

/** Whether a process runs. 0 and negative numbers address process groups, so they are not one. */
function processRuns(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export async function runWithBeats({ workspace, command, args, everyMs = BEAT_MS, now = Date.now }) {
  // The command can outlive its Orca, and with it the coordinator. A sign of life dated after the
  // new Orca's start would block the resume, so none is given once the recorded process is gone.
  // When it did not run at the start, the run itself survived a restart.
  let orcaPid;
  try {
    orcaPid = readRecord(workspace).record.orca?.pid;
  } catch {
    // No run recorded: beat gives nothing either.
  }
  const ranAtStart = processRuns(orcaPid);
  let orcaGone = false;
  const sign = () => {
    orcaGone ||= ranAtStart && !processRuns(orcaPid);
    if (!orcaGone) beat({ workspace, now });
  };
  // The first one always: the coordinator has just started the command.
  beat({ workspace, now });
  const timer = setInterval(sign, everyMs);
  const exitCode = await new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: true });
    child.on('error', (error) => {
      process.stderr.write(`${error.message}\n`);
      resolve(127);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
  clearInterval(timer);
  sign();
  return exitCode;
}

/** Runs one start or stop of a workspace at a time. */
async function withRunLock(workspace, action) {
  // A database, not a lock file: the operating system releases its lock when the
  // process dies, so a crash leaves no stale lock.
  const { DatabaseSync } = await import('node:sqlite');
  fs.mkdirSync(runsDir(workspace), { recursive: true });
  const database = new DatabaseSync(runFile(workspace, 'lock'));
  try {
    const giveUpAt = Date.now() + LOCK_MS;
    for (;;) {
      try {
        database.exec('BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if (error.errcode !== 5) throw error; // 5: busy
        if (Date.now() >= giveUpAt) throw new Error('Another start or stop is still running for this workspace.');
        await delay(100);
      }
    }
    return await action();
  } finally {
    database.close();
  }
}

/** The IDs of this workspace's resume automations. */
async function ownAutomations(orca, workspace) {
  const { automations } = await ask(orca, ['automations', 'list']);
  return automations
    .filter(({ name, workspaceId }) => {
      const at = workspaceId?.indexOf('::') ?? -1;
      return name === automationName(workspace) && at >= 0 && samePath(workspaceId.slice(at + 2), workspace);
    })
    .map(({ id }) => id);
}

const removeAutomation = (orca, id) => ask(orca, ['automations', 'remove', id]);

function prompt(tool, scope, ticket) {
  const command = tool === 'codex' ? '$coordinator' : '/coordinator';
  if (scope === 'loop') return `${command} loop`;
  return ticket ? `${command} ${ticket}` : command;
}

export async function startRun({
  workspace,
  tool,
  scope,
  ticket = null,
  branch = null,
  status = null,
  agentArgs = '',
  orca = runOrca,
  now = Date.now,
}) {
  await withRunLock(workspace, async () => {
    if (recordedElsewhere(workspace)) {
      throw new Error(`${runFile(workspace, 'json')} records a run of another workspace.`);
    }
    // Deleted first and written last: a failure loses a resume, never resumes with the old scope.
    fs.rmSync(runFile(workspace, 'json'), { force: true });
    const running = await runningOrca(orca);

    const [id, ...copies] = await ownAutomations(orca, workspace);
    const settings = [
      '--name', automationName(workspace),
      '--workspace', `path:${workspace}`,
      '--fresh-session',
      '--provider', tool,
      '--enabled',
      '--precheck', `"${process.execPath}" "${SCRIPT}" check --workspace "${workspace}"`,
      '--prompt', prompt(tool, scope, ticket),
    ];
    let automationId = id;
    if (id === undefined) {
      const extra = agentArgs ? [`--extra-agent-args=${agentArgs}`] : [];
      const created = await ask(orca, ['automations', 'create', '--trigger', '*/10 * * * *', ...settings, ...extra]);
      automationId = created.automation.id;
    } else {
      await ask(orca, ['automations', 'edit', id, ...settings, `--extra-agent-args=${agentArgs}`]);
      for (const copy of copies) await removeAutomation(orca, copy);
    }

    writeBeat(workspace, now);
    const record = { workspace, tool, scope, ticket, branch, status, orca: running, automationId };
    writeWhole(runFile(workspace, 'json'), `${JSON.stringify(record, null, 2)}\n`);
  });
}

const readBeat = (workspace) => fs.readFileSync(runFile(workspace, 'beat'), 'utf8');

/** Why the feature of the recorded run is not to be continued, or null. */
async function featureReason(workspace, recordedStatus) {
  const statusFile = path.resolve(workspace, recordedStatus);
  const status = fs.readFileSync(statusFile, 'utf8');
  const line = (name) => status.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'm'))?.[1].trim();
  if (!line('stage') || line('stage') === 'done') return 'the feature has no unfinished stage';
  if (line('stop') !== 'none') return 'the feature has an open stop';

  // Imported on use: loading it under `node -e` with arguments fails in its own command line guard.
  const { findingBlocks } = await import('../../state-machine/scripts/ledger.mjs');
  let notes = null;
  try {
    notes = fs.readFileSync(path.join(path.dirname(statusFile), 'notes.md'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  // Only what is known to be complete counts: a half written finding can be one for the user.
  const unreadable = 'the notes cannot be read in full';
  if (notes !== null && !/^## Findings\s*$[\s\S]*?^## /m.test(notes)) return unreadable;
  const findings = findingBlocks(notes ?? '').map((block) => {
    const field = (name) => block.match(new RegExp(`^-\\s*${name}:[ \\t]*(.*)$`, 'im'))?.[1].trim().toLowerCase();
    return { route: field('route') ?? '', status: field('status') ?? '' };
  });
  if (!findings.every(({ route, status }) => ROUTE.test(route) && STATUS.test(status))) return unreadable;
  const waitsForUser = findings.some(({ route, status }) => route === 'user' && status === 'open');
  return waitsForUser ? 'a finding waits for the user' : null;
}

/** Why an agent in the workspace speaks against a resume, or null. */
async function agentReason(orca, workspace) {
  const result = await ask(orca, ['worktree', 'ps', '--agent-wait', '--limit', '10000']);
  if (result.truncated) return 'the agent list is cut';
  const worktree = result.worktrees.find((entry) => samePath(entry.path, workspace));
  if (!worktree) return 'Orca does not list this workspace';
  const busy = worktree.agents.some((row) => row.hasLivePty && (row.state !== 'done' || row.agentWait != null));
  return busy ? 'an agent is working or waiting' : null;
}

export async function checkRun({
  workspace,
  orca = runOrca,
  orcaStartedAt = processStartedAt,
  currentBranch = () => gitBranch(workspace),
}) {
  const no = (reason) => ({ resume: false, reason });
  try {
    const { text, record } = readRecord(workspace);
    if (!record.branch || !record.status) return no('the record names no feature yet');

    const recorded = orcaIdentity(record.orca);
    const running = await runningOrca(orca);
    if (running.pid === recorded.pid && running.runtimeId === recorded.runtimeId) {
      return no('Orca did not restart');
    }
    const lastBeat = readBeat(workspace);
    const deadFor = (await orcaStartedAt(running.pid)) - Date.parse(lastBeat);
    // Written so that a time that cannot be read (NaN) refuses too.
    if (!(deadFor >= 0 && deadFor <= DEAD_BEFORE_RESTART_MS)) {
      return no('the last sign of life is not within 5 minutes before Orca started');
    }
    const agents = await agentReason(orca, workspace);
    if (agents) return no(agents);
    // Read after the agent list: an agent it shows as done has already written its stop or finding.
    if ((await currentBranch()) !== record.branch) return no('another branch is checked out');
    const feature = await featureReason(workspace, record.status);
    if (feature) return no(feature);

    // Claim this restart. Only one process can create the file.
    const claim = `claim-${running.pid}-${encodeURIComponent(running.runtimeId)}`;
    fs.writeFileSync(runFile(workspace, claim), '', { flag: 'wx' });
    if (readRecord(workspace).text !== text || readBeat(workspace) !== lastBeat) {
      return no('the run changed during the check');
    }
    return { resume: true, reason: 'the run was cut off by an Orca restart' };
  } catch (error) {
    return no(error.message);
  }
}

export async function stopRun({ workspace, orca = runOrca }) {
  await withRunLock(workspace, async () => {
    // The files go first, so nothing can resume even when the automation cannot be removed.
    if (!recordedElsewhere(workspace)) {
      fs.rmSync(runFile(workspace, 'json'), { force: true });
      fs.rmSync(runFile(workspace, 'beat'), { force: true });
      const claims = `${path.basename(workspace)}.claim-`;
      const names = fs.existsSync(runsDir(workspace)) ? fs.readdirSync(runsDir(workspace)) : [];
      for (const name of names.filter((entry) => entry.startsWith(claims))) {
        fs.rmSync(path.join(runsDir(workspace), name), { force: true });
      }
    }
    for (const id of await ownAutomations(orca, workspace)) await removeAutomation(orca, id);
  });
}

/** The command and options of a command line. Throws on a usage error. */
export function parseCommand(argv) {
  const [command, ...rest] = argv;
  if (command === 'beat' && rest[0] === '--') {
    const [run, ...args] = rest.slice(1);
    if (run === undefined) throw new Error('beat -- needs a command.');
    return { command, run, args };
  }
  if (command === 'check') {
    const { values } = parseArgs({ args: rest, options: { workspace: { type: 'string' } } });
    return { command, ...values };
  }
  if (['beat', 'stop'].includes(command)) {
    if (rest.length) throw new Error(`${command} takes no arguments.`);
    return { command };
  }
  if (command !== 'start') throw new Error('Use start, beat, check or stop.');

  const { values } = parseArgs({
    args: rest,
    options: {
      tool: { type: 'string' },
      scope: { type: 'string' },
      ticket: { type: 'string' },
      branch: { type: 'string' },
      status: { type: 'string' },
      'agent-args': { type: 'string' },
    },
  });
  const { 'agent-args': agentArgs, ...options } = values;
  if (!['claude', 'codex'].includes(options.tool)) throw new Error('--tool must be claude or codex.');
  if (!['ticket', 'loop'].includes(options.scope)) throw new Error('--scope must be ticket or loop.');
  if ((options.branch === undefined) !== (options.status === undefined)) {
    throw new Error('--branch and --status go together.');
  }
  return { command, ...options, ...(agentArgs === undefined ? {} : { agentArgs }) };
}

async function main() {
  let parsed;
  try {
    parsed = parseCommand(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const { command, run, args, ...options } = parsed;
  const workspace = options.workspace === undefined ? workspaceRoot() : path.resolve(options.workspace);

  if (command === 'check') {
    const { resume, reason } = await checkRun({ workspace });
    process.stdout.write(resume ? 'resume\n' : `do not resume: ${reason}\n`);
    return resume ? 0 : 1;
  }
  if (command === 'beat') {
    if (run !== undefined) return runWithBeats({ workspace, command: run, args });
    beat({ workspace });
    return 0;
  }
  try {
    if (command === 'start') await startRun({ workspace, ...options });
    else await stopRun({ workspace });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
  return 0;
}

// Compare real paths: when the script is reached through a symlink (an installed
// skill folder), argv[1] is the link while import.meta.url is the target. With
// `node -e`, argv[1] is no file at all.
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT)) {
  process.exitCode = await main();
}
