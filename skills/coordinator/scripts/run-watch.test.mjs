import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { beat, checkRun, parseCommand, runWithBeats, startRun, stopRun } from './run-watch.mjs';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const ORCA_START = Date.parse('2027-01-02T06:00:00Z');
const BRANCH = 'feature/demo';
const STATUS = '.gsd/demo/status.md';
const TICKET_RUN = { tool: 'claude', scope: 'ticket', ticket: 'AG-013', branch: BRANCH, status: STATUS };
const LOOP_RUN = { ...TICKET_RUN, scope: 'loop' };

const BEFORE_RESTART = { pid: 100, runtimeId: 'runtime-before' };
const AFTER_RESTART = { pid: 200, runtimeId: 'runtime-after' };

const IDLE = { state: 'done', agentWait: null, hasLivePty: true };
const WORKING = { state: 'working', agentWait: null, hasLivePty: true };

const ok = (result) => ({ id: 'id', ok: true, result });
const failed = (code) => ({ id: 'id', ok: false, error: { code, message: code } });

const statusText = ({ stage = 'build', stop = 'none' } = {}) =>
  `# Status: demo\n\nstage: ${stage}\nstop: ${stop}\n\n## Tasks\n\n## History\n`;
const finding = (route, status) =>
  `### F1 - Title\n- source: qa\n- severity: blocker\n- route: ${route}\n- status: ${status}\n- detail: text\n`;
const notesText = (...findings) => `# Notes: demo\n\n## Findings\n\n${findings.join('\n')}\n## Test Ledger\n`;

/**
 * An Orca with its automations and agents in memory (answers recorded on Orca 1.4.315).
 * Set `app` to restart it, `faults[command]` to an envelope or an Error to make a command fail,
 * `onAgents` to do something while a check reads the agent list, and `onCreate` before an automation is created.
 */
function fakeOrca(workspace) {
  const orcaPath = workspace.replaceAll('\\', '/');
  const fake = {
    app: BEFORE_RESTART,
    automations: [],
    agents: [IDLE],
    listed: true,
    truncated: false,
    faults: {},
    onAgents: () => {},
    onCreate: () => {},
    workspaceId: `repo::${orcaPath}`,
    call,
  };
  let nextId = 1;

  const option = (args, name) => {
    const joined = args.find((arg) => arg.startsWith(`--${name}=`));
    if (joined !== undefined) return joined.slice(name.length + 3);
    return args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined;
  };
  const apply = (automation, args) => {
    const fields = {
      name: 'name', prompt: 'prompt', provider: 'provider', precheck: 'precheck', 'extra-agent-args': 'extraAgentArgs',
    };
    for (const [name, field] of Object.entries(fields)) {
      if (option(args, name) !== undefined) automation[field] = option(args, name);
    }
    return ok({ automation });
  };
  const byId = (args) => fake.automations.find(({ id }) => id === (option(args, 'id') ?? args[2]));

  async function call(args) {
    const command = args[0] === 'status' ? 'status' : args.slice(0, 2).join(' ');
    const fault = fake.faults[command];
    if (fault instanceof Error) throw fault;
    if (fault) return fault;

    if (command === 'status') {
      return ok({ app: { running: true, pid: fake.app.pid }, runtime: { state: 'ready', runtimeId: fake.app.runtimeId } });
    }
    if (command === 'worktree ps') {
      const worktrees = [{ path: '/elsewhere/other', worktreeId: 'repo::/elsewhere/other', agents: [WORKING] }];
      if (fake.listed) worktrees.push({ path: orcaPath, worktreeId: fake.workspaceId, agents: fake.agents });
      const answer = ok({ worktrees, truncated: fake.truncated });
      await fake.onAgents();
      return answer;
    }
    if (command === 'automations list') return ok({ automations: structuredClone(fake.automations) });
    if (command === 'automations create') {
      await fake.onCreate();
      const workspaceId = option(args, 'workspace') === `path:${workspace}` ? fake.workspaceId : 'unknown workspace';
      const automation = { id: `automation-${nextId++}`, workspaceId, extraAgentArgs: '' };
      fake.automations.push(automation);
      return apply(automation, args);
    }
    const automation = byId(args);
    if (!automation) return failed('runtime_error');
    if (command === 'automations edit') return apply(automation, args);
    assert.equal(command, 'automations remove', `unexpected Orca command: ${command}`);
    fake.automations.splice(fake.automations.indexOf(automation), 1);
    return ok({ removed: true });
  }
  return fake;
}

/** A temporary workspace with a feature folder and a fake Orca. No run is recorded yet. */
function workspaceWithFeature(t) {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'run-watch-')));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const write = (file, text) => fs.writeFileSync(path.join(workspace, file), text);
  fs.mkdirSync(path.join(workspace, '.gsd', 'demo'), { recursive: true });
  write(STATUS, statusText());
  write('.gsd/demo/notes.md', notesText());

  const orca = fakeOrca(workspace);
  const runs = path.join(workspace, '.gsd', 'runs');
  const runFile = (extension) => path.join(runs, `${path.basename(workspace)}.${extension}`);
  return {
    workspace,
    write,
    orca,
    recordFile: runFile('json'),
    beatFile: runFile('beat'),
    start: (run, at = ORCA_START - MINUTE) => startRun({ workspace, ...run, orca: orca.call, now: () => at }),
    beat: (at) => beat({ workspace, now: () => at }),
    check: (given = {}) =>
      checkRun({
        workspace,
        orca: orca.call,
        orcaStartedAt: async (pid) => {
          assert.equal(pid, orca.app.pid);
          return ORCA_START;
        },
        currentBranch: () => BRANCH,
        ...given,
      }),
    stop: () => stopRun({ workspace, orca: orca.call }),
    /** The name and text of every run file. */
    runFiles: () =>
      fs.existsSync(runs)
        ? Object.fromEntries(fs.readdirSync(runs).map((name) => [name, fs.readFileSync(path.join(runs, name), 'utf8')]))
        : {},
  };
}

/** A run whose last sign of life was at `at`, cut off by an Orca restart at ORCA_START. */
async function cutOffRun(t, { run = TICKET_RUN, at = ORCA_START - MINUTE } = {}) {
  const env = workspaceWithFeature(t);
  await env.start(run, at);
  env.orca.app = AFTER_RESTART;
  return env;
}

async function until(condition, message) {
  const deadline = Date.now() + 10 * SECOND;
  while (!condition()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test('a run cut off by an Orca restart is resumed, for one ticket and for the loop', async (t) => {
  for (const run of [TICKET_RUN, LOOP_RUN]) {
    const env = await cutOffRun(t, { run });

    assert.equal((await env.check()).resume, true, run.scope);
  }
});

test('nothing that is not a reason against it keeps a cut-off run from being resumed', async (t) => {
  const cases = {
    'a sign of life exactly 5 minutes before the start': { at: ORCA_START - 5 * MINUTE },
    'only the process ID is new': { change: ({ orca }) => (orca.app = { ...BEFORE_RESTART, pid: 200 }) },
    'only the runtime ID is new': { change: ({ orca }) => (orca.app = { ...BEFORE_RESTART, runtimeId: 'new' }) },
    'no notes file yet': { change: ({ workspace }) => fs.rmSync(path.join(workspace, '.gsd/demo/notes.md')) },
    'findings that do not wait for the user': {
      change: ({ write }) =>
        write(
          '.gsd/demo/notes.md',
          notesText(
            finding('user', 'accepted by user'),
            finding('architect', 'open'),
            finding('qa', 'planned (1.2)'),
            finding('direct', 'resolved (answered, no change)'),
            finding('architect', 'carried (1.2)'),
            finding('none', 'open'),
          ),
        ),
    },
    'the row of an agent that died in the restart': {
      change: ({ orca }) => (orca.agents = [{ state: 'working', agentWait: null }]),
    },
  };
  for (const [name, { at, change = () => {} }] of Object.entries(cases)) {
    const env = await cutOffRun(t, { at });
    change(env);

    assert.equal((await env.check()).resume, true, name);
  }
});

test('any one failed or unreadable condition means no resume, and uses nothing up', async (t) => {
  const unreadable = () => {
    throw new Error('cannot be read');
  };
  const cases = {
    'the run was ended, though its automation could not be removed': {
      change: async ({ orca, stop }) => {
        orca.faults['automations remove'] = failed('runtime_error');
        await Promise.resolve(stop()).catch(() => {});
      },
    },
    'the record is not JSON': { change: ({ recordFile }) => fs.writeFileSync(recordFile, '{') },
    'the record is of another workspace': {
      change: ({ recordFile }) => {
        const record = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
        fs.writeFileSync(recordFile, JSON.stringify({ ...record, workspace: path.resolve('/elsewhere/other') }));
      },
    },
    'the record has no feature yet': { run: { tool: 'claude', scope: 'loop' } },
    'Orca did not restart': { change: ({ orca }) => (orca.app = BEFORE_RESTART) },
    'Orca gives no answer': { change: ({ orca }) => (orca.faults.status = new Error('no output')) },
    'Orca answers with an error': { change: ({ orca }) => (orca.faults.status = failed('runtime_unavailable')) },
    'Orca gives no runtime ID': { change: ({ orca }) => (orca.app = { pid: 200 }) },
    'the last sign of life is too old': { at: ORCA_START - 5 * MINUTE - SECOND },
    'a sign of life came after the start': { at: ORCA_START + SECOND },
    'there is no sign of life': { change: ({ beatFile }) => fs.rmSync(beatFile) },
    'the sign of life is not a time': { change: ({ beatFile }) => fs.writeFileSync(beatFile, 'soon') },
    'the start time of Orca cannot be read': { given: { orcaStartedAt: unreadable } },
    'the start time of Orca is not a time': { given: { orcaStartedAt: () => NaN } },
    'another branch is checked out': { given: { currentBranch: () => 'feature/other' } },
    'the branch cannot be read': { given: { currentBranch: unreadable } },
    'the feature is done': { change: ({ write }) => write(STATUS, statusText({ stage: 'done' })) },
    'the feature has no stage': { change: ({ write }) => write(STATUS, statusText({ stage: '' })) },
    'the feature has an open stop': { change: ({ write }) => write(STATUS, statusText({ stop: 'blocker' })) },
    'the status file is gone': { change: ({ workspace }) => fs.rmSync(path.join(workspace, STATUS)) },
    'a finding waits for the user': {
      change: ({ write }) =>
        write('.gsd/demo/notes.md', notesText(finding('architect', 'resolved (abc1234)'), finding('user', 'open'))),
    },
    'the notes cannot be read': {
      change: ({ workspace }) => {
        fs.rmSync(path.join(workspace, '.gsd/demo/notes.md'));
        fs.mkdirSync(path.join(workspace, '.gsd/demo/notes.md'));
      },
    },
    'an agent works': { change: ({ orca }) => (orca.agents = [IDLE, WORKING]) },
    'an agent waits': { change: ({ orca }) => (orca.agents = [{ ...IDLE, state: 'waiting' }]) },
    'an agent asks a question': { change: ({ orca }) => (orca.agents = [{ ...IDLE, agentWait: { source: 'hook' } }]) },
    'the agent list is cut': { change: ({ orca }) => (orca.truncated = true) },
    'the agent list lacks this workspace': { change: ({ orca }) => (orca.listed = false) },
    'the agent list fails': { change: ({ orca }) => (orca.faults['worktree ps'] = failed('runtime_unavailable')) },
  };
  for (const [name, { run, at, change = () => {}, given }] of Object.entries(cases)) {
    const env = await cutOffRun(t, { run, at });
    assert.ok(fs.existsSync(env.recordFile), 'the run is recorded');
    await change(env);
    const before = env.runFiles();

    assert.equal((await env.check(given)).resume, false, name);
    assert.deepEqual(env.runFiles(), before, name);
  }
});

test('a stop, a finding for the user or another branch that appears during the agent list means no resume', async (t) => {
  let branch;
  const changes = {
    'a stop': ({ write }) => write(STATUS, statusText({ stop: 'blocker' })),
    'a finding for the user': ({ write }) => write('.gsd/demo/notes.md', notesText(finding('user', 'open'))),
    'another branch': () => (branch = 'feature/other'),
  };
  for (const [name, change] of Object.entries(changes)) {
    branch = BRANCH;
    const env = await cutOffRun(t);
    const before = env.runFiles();
    let changed = false;
    env.orca.onAgents = () => {
      change(env);
      changed = true;
    };

    assert.equal((await env.check({ currentBranch: () => branch })).resume, false, name);
    assert.ok(changed, `${name}: the agent list was read`);
    assert.deepEqual(env.runFiles(), before, name);
  }
});

test('a record without a valid Orca identity is not resumed, and uses nothing up', async (t) => {
  const { pid, runtimeId } = BEFORE_RESTART;
  const identities = {
    'no identity': undefined,
    'an empty identity': {},
    'no process ID': { runtimeId },
    'no runtime ID': { pid },
    'a process ID of 0': { pid: 0, runtimeId },
    'a negative process ID': { pid: -1, runtimeId },
    'a fractional process ID': { pid: 1.5, runtimeId },
    'a process ID as text': { pid: String(pid), runtimeId },
    'an empty runtime ID': { pid, runtimeId: '' },
    'a runtime ID that is not text': { pid, runtimeId: 7 },
  };
  for (const [name, orca] of Object.entries(identities)) {
    const env = await cutOffRun(t);
    const record = JSON.parse(fs.readFileSync(env.recordFile, 'utf8'));
    fs.writeFileSync(env.recordFile, JSON.stringify({ ...record, orca }));
    const before = env.runFiles();

    assert.equal((await env.check()).resume, false, name);
    assert.deepEqual(env.runFiles(), before, name);
  }
});

test('notes whose findings cannot be read in full mean no resume, until they are complete', async (t) => {
  const withoutLine = (name) => finding('user', 'open').replace(new RegExp(`^- ${name}:.*\\n`, 'm'), '');
  const notes = {
    'a finding for the user without a status': notesText(withoutLine('status')),
    'a finding for the user with a cut status': notesText(finding('user', 'op')),
    'a resolved finding with a cut status': notesText(finding('user', 'resolved (abc')),
    'a finding without a route': notesText(withoutLine('route')),
    'a finding with a cut route': notesText(finding('us', 'open')),
    'an incomplete finding before a complete one': notesText(withoutLine('status'), finding('qa', 'open')),
    'a file that ends before its findings': '# Notes: demo\n\n## Decisions\n- text\n',
    'a file that ends within its findings': `# Notes: demo\n\n## Findings\n\n${finding('architect', 'open')}`,
  };
  for (const [name, text] of Object.entries(notes)) {
    const env = await cutOffRun(t);
    env.write('.gsd/demo/notes.md', text);
    const before = env.runFiles();

    assert.equal((await env.check()).resume, false, name);
    assert.deepEqual(env.runFiles(), before, name);

    env.write('.gsd/demo/notes.md', notesText(finding('user', 'resolved (abc1234)')));
    assert.equal((await env.check()).resume, true, `${name}, then completed`);
  }
});

test('one Orca restart is resumed once, also after another sign of life, and the next restart once again', async (t) => {
  const env = await cutOffRun(t);

  assert.equal((await env.check()).resume, true);
  assert.equal((await env.check()).resume, false);
  // Inside the 5 minutes, so that only the used restart speaks against it.
  env.beat(ORCA_START - 30 * SECOND);
  assert.equal((await env.check()).resume, false);

  env.orca.app = { pid: 300, runtimeId: 'runtime-later' };
  assert.equal((await env.check()).resume, true);
  assert.equal((await env.check()).resume, false);
});

test('of two checks at the same moment exactly one resumes', async (t) => {
  const env = await cutOffRun(t);
  let release;
  const bothArrived = new Promise((resolve) => (release = resolve));
  let arrived = 0;
  env.orca.onAgents = () => {
    arrived += 1;
    if (arrived === 2) release();
    return bothArrived;
  };

  const answers = await Promise.all([env.check(), env.check()]);

  assert.deepEqual(answers.map(({ resume }) => resume).sort(), [false, true]);
  assert.equal((await env.check()).resume, false);
});

test('a restart that cannot be claimed is not resumed', async (t) => {
  const env = await cutOffRun(t);
  // Too long for a file name on every system.
  env.orca.app = { pid: 200, runtimeId: 'r'.repeat(300) };

  assert.equal((await env.check()).resume, false);
});

test('a run that is ended, updated or alive again while the check runs is not resumed', async (t) => {
  const changes = {
    ended: (env) => env.stop(),
    updated: async (env) => {
      env.orca.app = BEFORE_RESTART;
      await env.start(LOOP_RUN);
      env.orca.app = AFTER_RESTART;
    },
    alive: (env) => env.beat(ORCA_START - 30 * SECOND),
  };
  for (const [name, change] of Object.entries(changes)) {
    const env = await cutOffRun(t);
    env.orca.onAgents = () => change(env);

    assert.equal((await env.check()).resume, false, name);
  }
});

/** A command that writes the file `started`, then runs until the file `go` exists and exits with 7. */
function commandUntilGo(env) {
  const started = path.join(env.workspace, 'started');
  const go = path.join(env.workspace, 'go');
  const script = `
    const fs = require('node:fs');
    const [, started, go] = process.argv;
    fs.writeFileSync(started, '');
    setInterval(() => fs.existsSync(go) && process.exit(7), 10);
    setTimeout(() => process.exit(1), 30000);`;
  return { started, go, command: process.execPath, args: ['-e', script, started, go] };
}

test('a command under beats gives a sign of life at once, every 30 seconds and at its end, then none', async (t) => {
  const env = workspaceWithFeature(t);
  let clock = ORCA_START;
  await env.start(TICKET_RUN, clock);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const lastBeat = () => (fs.existsSync(env.beatFile) ? Date.parse(fs.readFileSync(env.beatFile, 'utf8')) : null);
  const { started, go, command, args } = commandUntilGo(env);

  clock += SECOND;
  const run = runWithBeats({
    workspace: env.workspace,
    command,
    args,
    now: () => clock,
  });
  await until(() => lastBeat() === clock, 'no sign of life at once');
  await until(() => fs.existsSync(started), 'the command did not start');
  for (let i = 0; i < 2; i += 1) {
    clock += 30 * SECOND;
    t.mock.timers.tick(30 * SECOND);
    await until(() => lastBeat() === clock, 'no sign of life after 30 seconds');
  }
  clock += SECOND;
  const end = clock;
  fs.writeFileSync(go, '');

  assert.equal(await run, 7);
  assert.equal(lastBeat(), end);
  clock += 2 * MINUTE;
  t.mock.timers.tick(2 * MINUTE);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lastBeat(), end);
});

test('a command that outlives its Orca gives no sign of life once that Orca is gone', async (t) => {
  const env = workspaceWithFeature(t);
  const orcaProcess = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  t.after(() => orcaProcess.kill());
  await once(orcaProcess, 'spawn');
  env.orca.app = { ...BEFORE_RESTART, pid: orcaProcess.pid };
  let clock = ORCA_START;
  await env.start(TICKET_RUN, clock);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const lastBeat = () => Date.parse(fs.readFileSync(env.beatFile, 'utf8'));
  const { started, go, command, args } = commandUntilGo(env);

  const run = runWithBeats({ workspace: env.workspace, command, args, now: () => clock });
  await until(() => fs.existsSync(started), 'the command did not start');
  clock += 30 * SECOND;
  t.mock.timers.tick(30 * SECOND);
  const lastWithOrca = clock;
  assert.equal(lastBeat(), lastWithOrca, 'no sign of life while Orca runs');

  const gone = once(orcaProcess, 'exit');
  orcaProcess.kill();
  await gone;
  clock += 30 * SECOND;
  t.mock.timers.tick(30 * SECOND);
  assert.equal(lastBeat(), lastWithOrca, 'a sign of life at the interval');

  clock += SECOND;
  fs.writeFileSync(go, '');
  assert.equal(await run, 7);
  assert.equal(lastBeat(), lastWithOrca, 'a sign of life at the end');
});

test('without a recorded run, beats create nothing and the command still runs', async (t) => {
  const env = workspaceWithFeature(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });

  assert.equal(env.beat(ORCA_START), false);
  const exitCode = await runWithBeats({
    workspace: env.workspace,
    command: process.execPath,
    args: ['-e', 'process.exit(3)'],
    now: () => ORCA_START,
  });
  assert.equal(exitCode, 3);
  assert.deepEqual(env.runFiles(), {});
});

test('starting again updates the scope of the one automation and the record, and leaves others alone', async (t) => {
  const env = workspaceWithFeature(t);
  const name = `Resume coordinator: ${path.basename(env.workspace)}`;
  const others = [
    { id: 'other-name', name: 'Daily review', workspaceId: env.orca.workspaceId },
    { id: 'other-workspace', name, workspaceId: `repo::/elsewhere/${path.basename(env.workspace)}` },
  ];
  env.orca.automations.push(...structuredClone(others));
  const own = () => env.orca.automations.filter(({ id }) => !others.some((other) => other.id === id));

  const scopes = [
    [TICKET_RUN, '/coordinator AG-013'],
    [LOOP_RUN, '/coordinator loop'],
    [{ tool: 'claude', scope: 'ticket', branch: BRANCH, status: STATUS }, '/coordinator'],
    [{ ...LOOP_RUN, tool: 'codex' }, '$coordinator loop'],
  ];
  const ids = new Set();
  for (const [run, prompt] of scopes) {
    await env.start(run);

    assert.deepEqual(own().map((automation) => [automation.name, automation.prompt, automation.provider]), [
      [name, prompt, run.tool],
    ]);
    const [{ id, precheck, workspaceId }] = own();
    assert.equal(workspaceId, env.orca.workspaceId);
    const [, checked] = precheck.match(/^"[^"]+" "[^"]+run-watch\.mjs" check --workspace "([^"]+)"$/) ?? [];
    assert.equal(checked, env.workspace, precheck);
    ids.add(id);
    const record = JSON.parse(fs.readFileSync(env.recordFile, 'utf8'));
    assert.deepEqual(
      [record.scope, record.ticket, record.branch, record.status, record.orca, record.automationId],
      [run.scope, run.ticket ?? null, BRANCH, STATUS, BEFORE_RESTART, id],
    );
  }
  assert.equal(ids.size, 1);

  // Copies left by anything else are removed.
  env.orca.automations.push({ ...own()[0], id: 'copy' });
  await env.start(TICKET_RUN);
  assert.equal(own().length, 1);
  assert.deepEqual(env.orca.automations.filter(({ id }) => id.startsWith('other-')), others);
});

/** Runs `second` while a first start, for one ticket, is held just before it creates its automation. */
async function duringFirstCreate(env, second) {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  let held = false;
  env.orca.onCreate = () => {
    if (held) return undefined;
    held = true;
    return released;
  };
  const first = env.start(TICKET_RUN);
  await until(() => held, 'the first start creates no automation');
  const overlapping = second();
  // Turns enough for a second one that does not wait for the first to finish.
  for (let turn = 0; turn < 100; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([first, overlapping]);
}

test('two starts that overlap leave one automation, with the scope and ID of the record', async (t) => {
  const env = workspaceWithFeature(t);

  await duringFirstCreate(env, () => env.start(LOOP_RUN));

  const record = JSON.parse(fs.readFileSync(env.recordFile, 'utf8'));
  assert.equal(record.scope, 'loop');
  assert.deepEqual(env.orca.automations.map(({ id, prompt }) => [id, prompt]), [
    [record.automationId, '/coordinator loop'],
  ]);
});

test('a stop that overlaps a start leaves no automation and no record', async (t) => {
  const env = workspaceWithFeature(t);

  await duringFirstCreate(env, () => env.stop());

  assert.deepEqual(env.orca.automations, []);
  assert.equal(fs.existsSync(env.recordFile), false);
});

test('the check of the automation finds the run of its workspace from another folder', async (t) => {
  const env = workspaceWithFeature(t);
  // Without a feature the check answers from the record alone, before it asks Orca anything.
  await env.start({ tool: 'claude', scope: 'loop' });
  const [{ precheck }] = env.orca.automations;

  // Orca runs it through the system shell, in the primary checkout of the repository.
  const { status, stdout } = spawnSync(precheck, { shell: true, cwd: os.tmpdir(), encoding: 'utf8' });

  assert.deepEqual([status, stdout], [1, 'do not resume: the record names no feature yet\n']);
});

test('a start that fails leaves no record, also not the earlier one', async (t) => {
  for (const command of ['status', 'automations list', 'automations edit', 'automations create']) {
    for (const fault of [new Error('no output'), failed('runtime_error')]) {
      const env = workspaceWithFeature(t);
      await env.start(TICKET_RUN);
      assert.ok(fs.existsSync(env.recordFile), 'the first start is recorded');
      if (command === 'automations create') env.orca.automations = [];
      env.orca.faults[command] = fault;

      await assert.rejects(async () => env.start(LOOP_RUN), command);
      assert.equal(fs.existsSync(env.recordFile), false, command);
    }
  }
});

test('the arguments of a Codex coordinator reach the automation whole, on create and on edit', async (t) => {
  const env = workspaceWithFeature(t);
  const startWith = async (...argv) => {
    const parsed = parseCommand(['start', ...argv, '--branch', BRANCH, '--status', STATUS]);
    await env.start({ ...parsed, ...parsed.options });
    return env.orca.automations.map(({ provider, prompt, extraAgentArgs }) => [provider, prompt, extraAgentArgs]);
  };
  const codex = (effort) => `-m gpt-6.2-astra -c model_reasoning_effort=${effort}`;

  assert.deepEqual(
    await startWith('--tool', 'codex', '--scope', 'loop', `--agent-args=${codex('medium')}`),
    [['codex', '$coordinator loop', codex('medium')]],
  );
  assert.deepEqual(
    await startWith('--tool', 'codex', '--scope', 'ticket', '--ticket', 'AG-013', `--agent-args=${codex('high')}`),
    [['codex', '$coordinator AG-013', codex('high')]],
  );
  // A later Claude coordinator must not inherit them.
  assert.deepEqual(await startWith('--tool', 'claude', '--scope', 'loop'), [['claude', '/coordinator loop', '']]);
});
