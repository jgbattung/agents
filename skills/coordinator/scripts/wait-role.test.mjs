import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countHistory, waitForRole } from './wait-role.mjs';

const PANE = 'term_11111111-1111-1111-1111-111111111111';
const OTHER_PANE = 'term_22222222-2222-2222-2222-222222222222';
const STATUS_PATH = '.gsd/demo/status.md';
const NINE_MINUTES = 540;

const STARTED = '- 2027-01-02 architect: planning started on feature/demo';
const DONE = '- 2027-01-02 builder: all tasks built; stop none';
const GATE_RECORD = `- 2027-01-02 integrator: gates passed at ${'0a1b2c3d'.repeat(5)}: all checks passed`;

function status({ stage = 'build', stop = 'none', tick = ' ', history }) {
  return `# Status: demo\n\nstage: ${stage}\nstop: ${stop}\n\n## Tasks\n- [${tick}] 1.1 Task\n\n## History\n${history.join('\n')}\n`;
}

const BEFORE = status({ history: [STARTED] });
const AFTER = status({ stage: 'qa', tick: 'x', history: [STARTED, DONE] });

// A later role's baseline: the completion line of an earlier role is already in it.
const EARLIER = [STARTED, DONE];
const LATER_BASELINE = status({ history: EARLIER });

const ok = (result) => ({ id: 'id', ok: true, result });
const failed = (code) => ({ id: 'id', ok: false, error: { code, message: code } });

// The agent rows Orca shows for a pane in each state (recorded on Orca 1.4.315).
const AGENT_ROWS = {
  idle: [{ state: 'done', mainAgent: { state: 'done' }, agentWait: null }],
  working: [{ state: 'working', mainAgent: { state: 'working' }, agentWait: null }],
  background: [{ state: 'working', mainAgent: { state: 'done' }, agentWait: null }],
  waiting: [{ state: 'waiting', mainAgent: { state: 'waiting' }, agentWait: { source: 'hook', since: 1 } }],
};

/**
 * Waits on a simulated pane. Only Orca calls and sleeps move the clock.
 * - pane(t): the pane's state at second t: a key of AGENT_ROWS, `no-agent`, `closed` (not listed),
 *   `exited` (left from before an Orca restart), or an error code that `terminal wait` returns.
 * - statusText(t): the text of status.md at second t. Left out: planning, no status file.
 * - cost: the seconds each Orca command takes. A wait on a busy pane takes this on top of its own
 *   --timeout-ms. A call that needs more than its process limit is killed there and throws.
 * - fault(command, t): an envelope to return instead, or an Error to throw.
 * - beat(): what a sign of life does besides being noted in `beats`, the seconds it is dated at, and
 *   in `savedAt`, the seconds at which it is given.
 */
async function wait({ pane, statusText, baseline = BEFORE, cost = {}, fault = () => undefined, beat = () => {} }) {
  const start = 1_700_000_000_000;
  let clock = start;
  const seconds = () => (clock - start) / 1000;
  const calls = [];
  const beats = [];
  const savedAt = [];

  const orcaLimit = (args) => Number(args[args.indexOf('--timeout-ms') + 1]);

  const answer = (command, args) => {
    const state = pane(seconds());
    if (command === 'terminal list') {
      const terminals = [{ handle: OTHER_PANE, verdict: 'live', connected: true }];
      if (state !== 'closed') {
        terminals.push({ handle: PANE, verdict: state === 'exited' ? 'exited' : 'live', connected: state !== 'exited' });
      }
      return { takes: 0, envelope: ok({ terminals, truncated: false }) };
    }
    if (command === 'worktree ps') {
      const agents = [
        // Another role's pane and a row without an address, both waiting on a question.
        { address: OTHER_PANE, ...AGENT_ROWS.waiting[0] },
        { ...AGENT_ROWS.waiting[0] },
        ...(AGENT_ROWS[state] ?? []).map((row) => ({ address: PANE, ...row })),
      ];
      return { takes: 0, envelope: ok({ worktrees: [{ agents }], truncated: false }) };
    }
    assert.equal(command, 'terminal wait', `unexpected Orca command: ${command}`);
    if (state === 'working') {
      return { takes: orcaLimit(args), envelope: failed('timeout') };
    }
    if (state.startsWith('terminal_')) return { takes: 0, envelope: failed(state) };
    return { takes: 0, envelope: ok({ wait: { handle: PANE, condition: 'tui-idle', satisfied: true } }) };
  };

  const orca = (args, timeoutMs) => {
    const command = args.slice(0, 2).join(' ');
    const call = { command, timeoutMs, at: seconds() };
    if (command === 'terminal wait') call.orcaLimit = orcaLimit(args);
    calls.push(call);
    const replaced = fault(command, seconds());
    const { takes, envelope } = answer(command, args);
    const needed = takes + (cost[command] ?? 0) * 1000;
    clock += Math.min(needed, timeoutMs);
    if (needed > timeoutMs) throw new Error(`${command} was killed`);
    if (replaced instanceof Error) throw replaced;
    return replaced ?? envelope;
  };

  const result = await waitForRole({
    terminal: PANE,
    statusPath: statusText && STATUS_PATH,
    historyCount: statusText && countHistory(baseline),
    orca,
    readStatus: (file) => {
      assert.equal(file, STATUS_PATH);
      return statusText(seconds());
    },
    beat: (at) => {
      beats.push((at - start) / 1000);
      savedAt.push(seconds());
      return beat();
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      assert.ok(seconds() < 3600, 'the wait never ends');
    },
  });
  return { result, calls, beats, savedAt, seconds: seconds() };
}

function assertOutcome({ result }, outcome, paneState) {
  assert.deepEqual(
    { outcome: result.outcome, paneState: result.paneState, terminal: result.terminal },
    { outcome, paneState, terminal: PANE },
  );
}

function assertElapsed({ result, seconds }, min, max) {
  assert.ok(Math.abs(result.elapsedSeconds - seconds) <= 1, `reported ${result.elapsedSeconds}s, took ${seconds}s`);
  assert.ok(seconds >= min && seconds <= max, `took ${seconds}s, expected ${min} to ${max}`);
}

test('a closed or exited pane is gone, also with a new completion line, and is never waited on', async () => {
  for (const state of ['closed', 'exited']) {
    const run = await wait({ pane: () => state, statusText: () => AFTER });

    assertOutcome(run, 'gone', 'gone');
    assert.deepEqual(run.calls.filter((call) => !['terminal list', 'worktree ps'].includes(call.command)), []);
  }
});

test('a pane that closes while Orca waits on it is gone', async () => {
  for (const code of ['terminal_exited', 'terminal_handle_stale']) {
    assertOutcome(await wait({ pane: () => code, statusText: () => AFTER }), 'gone', 'gone');
  }
});

test('an agent waiting on a question in its own pane needs the user, also with a new completion line', async () => {
  assertOutcome(await wait({ pane: () => 'waiting', statusText: () => AFTER }), 'needs-user', 'waiting');
});

test('a new completion line finishes the wait once the pane is idle, not while the agent still works', async () => {
  for (const state of ['idle', 'background', 'no-agent']) {
    const run = await wait({ pane: (t) => (t < 60 ? 'working' : state), statusText: () => AFTER });

    assertOutcome(run, 'finished', state);
    assertElapsed(run, 60, 80);
  }
});

test('a pane idle for 5 minutes in a row without a completion line is idle', async () => {
  for (const state of ['idle', 'background']) {
    const run = await wait({ pane: () => state, statusText: () => BEFORE });

    assertOutcome(run, 'idle', state);
    assertElapsed(run, 300, 310);
  }

  const interrupted = await wait({ pane: (t) => (t >= 100 && t < 120 ? 'working' : 'idle'), statusText: () => BEFORE });

  assertOutcome(interrupted, 'idle', 'idle');
  assertElapsed(interrupted, 420, 430);
});

test('a busy pane is working at the time limit, also when Orca reports it only after its own wait has ended', async () => {
  const run = await wait({ pane: () => 'working', statusText: () => AFTER, cost: { 'terminal wait': 4 } });

  assertOutcome(run, 'working', 'working');
  assertElapsed(run, 510, NINE_MINUTES);
});

test('the wait returns within 9 minutes when Orca is slow or hangs', async () => {
  const costs = [];
  for (let slow = 0; slow < 10; slow += 0.5) {
    costs.push({ 'terminal list': slow, 'worktree ps': slow, 'terminal wait': 4 });
    costs.push({ 'terminal list': slow, 'worktree ps': slow, 'terminal wait': Infinity });
    costs.push({ 'terminal list': slow, 'worktree ps': Infinity });
  }
  costs.push({ 'terminal list': Infinity });

  for (const cost of costs) {
    const run = await wait({ pane: () => 'working', statusText: () => AFTER, cost });

    assert.equal(run.result.outcome, 'working');
    assertElapsed(run, 510, NINE_MINUTES);
    // A process limit of 0 means no limit, and a wait without time to answer is not made.
    assert.deepEqual(run.calls.filter((call) => !(call.timeoutMs > 0) || call.orcaLimit <= 0), []);
  }
});

test('with no status file, a pane that stays idle for 30 seconds is finished', async () => {
  for (const state of ['idle', 'no-agent']) {
    const run = await wait({ pane: () => state });

    assertOutcome(run, 'finished', state);
    assertElapsed(run, 30, 40);
  }
});

test('with no status file, work, a background command or a failed reading starts the 30 seconds again', async () => {
  const during = (t) => t >= 20 && t < 40;
  const interruptions = [
    { pane: (t) => (during(t) ? 'working' : 'idle') },
    { pane: (t) => (during(t) ? 'background' : 'idle') },
    { pane: () => 'idle', fault: (command, t) => (during(t) ? new Error('no output') : undefined) },
  ];
  for (const interruption of interruptions) {
    const run = await wait(interruption);

    assertOutcome(run, 'finished', 'idle');
    assertElapsed(run, 70, 80);
  }
});

test('any new History line but the gate record finishes the wait, whatever stage and stop say', async () => {
  const lines = [
    '- 2027-01-02 architect: plan written, ready for plan review; stop none',
    '- 2027-01-02 integrator: gates passed at 7bdd5ae, pushed and PR opened; stop none',
  ];
  for (const line of lines) {
    const after = status({ stage: 'plan-review', stop: 'none', history: [...EARLIER, GATE_RECORD, line] });
    const run = await wait({ pane: () => 'idle', statusText: () => after, baseline: LATER_BASELINE });

    assertOutcome(run, 'finished', 'idle');
  }
});

test('the gate record alone, or a changed stage, stop or task, does not finish the wait', async () => {
  const unfinished = [
    status({ stage: 'ship', history: [...EARLIER, GATE_RECORD] }),
    status({ stage: 'qa', stop: 'blocker', tick: 'x', history: EARLIER }),
  ];
  for (const after of unfinished) {
    const run = await wait({ pane: () => 'idle', statusText: () => after, baseline: LATER_BASELINE });

    assertOutcome(run, 'idle', 'idle');
  }
});

test('a failed Orca call never ends the wait: it goes on to the next outcome that holds', async () => {
  const faults = [
    ['terminal list', new Error('no output')],
    ['terminal list', failed('runtime_unavailable')],
    ['terminal list', ok({ terminals: [], truncated: true })],
    ['worktree ps', new Error('no output')],
    ['worktree ps', failed('runtime_unavailable')],
    ['worktree ps', ok({ worktrees: [], truncated: true })],
    ['terminal wait', new Error('no output')],
    ['terminal wait', failed('runtime_unavailable')],
  ];
  for (const [failing, reply] of faults) {
    const fault = (command, t) => (command === failing && t < 60 ? reply : undefined);

    const finished = await wait({ pane: () => 'idle', statusText: () => AFTER, fault });
    assertOutcome(finished, 'finished', 'idle');
    assertElapsed(finished, 60, 70);

    const gone = await wait({ pane: (t) => (t < 60 ? 'idle' : 'closed'), statusText: () => AFTER, fault });
    assertOutcome(gone, 'gone', 'gone');
    assertElapsed(gone, 60, 70);
  }
});

test('the saved sign of life is never over a minute old in repeated waits on a busy pane, however slow Orca is', async () => {
  const costs = [];
  for (const list of [0, 5, 9, 10]) {
    for (const probe of [0, 4, Infinity]) costs.push({ 'terminal list': list, 'worktree ps': list, 'terminal wait': probe });
  }
  costs.push({ 'terminal list': 10, 'worktree ps': 0, 'terminal wait': 4 }, { 'terminal list': 0, 'worktree ps': 10, 'terminal wait': 4 });

  for (const cost of costs) {
    const name = JSON.stringify(Object.values(cost).map(String));
    // The second wait starts at the moment the first one returned.
    let saved = 0;
    let offset = 0;
    for (let i = 0; i < 2; i += 1) {
      const run = await wait({ pane: () => 'working', statusText: () => BEFORE, cost });
      assert.equal(run.result.outcome, 'working', name);
      assert.ok(run.beats.length > 0, `${name}: no sign of life`);
      // The saved one is oldest right before the next is saved, and at the end.
      run.savedAt.forEach((at, k) => {
        assert.ok(offset + at - saved <= 60, `${name}: ${offset + at - saved}s old at second ${offset + at}`);
        saved = offset + run.beats[k];
      });
      offset += run.seconds;
    }
    assert.ok(offset - saved <= 60, `${name}: ${offset - saved}s old at the end`);
  }
});

test('a wait that ends because the role finished or went idle gives a sign of life with its last reading', async () => {
  const ends = { finished: () => AFTER, idle: () => BEFORE };
  for (const [outcome, statusText] of Object.entries(ends)) {
    const run = await wait({ pane: () => 'idle', statusText });

    assertOutcome(run, outcome, 'idle');
    assert.equal(run.beats.at(-1), run.seconds);
  }
});

test('a wait gives no sign of life once the agent waits for the user or its pane is gone', async () => {
  const ends = { waiting: 'needs-user', closed: 'gone', exited: 'gone', terminal_exited: 'gone' };
  for (const [state, outcome] of Object.entries(ends)) {
    const run = await wait({ pane: (t) => (t < 60 ? 'working' : state), statusText: () => BEFORE });

    assert.equal(run.result.outcome, outcome);
    assert.ok(run.beats.length > 0, 'no sign of life while the agent worked');
    assert.deepEqual(run.beats.filter((t) => t >= 60), [], state);
  }
});

test('only a reading in which Orca lists the pane as live gives a sign of life', async () => {
  const unconfirmed = {
    'no output': new Error('no output'),
    'an error': failed('runtime_unavailable'),
    'a cut list': ok({ terminals: [], truncated: true }),
    'a pane Orca cannot verify': ok({ terminals: [{ handle: PANE, verdict: 'unverifiable' }], truncated: false }),
  };
  for (const [name, reply] of Object.entries(unconfirmed)) {
    const fault = (from, to) => (command, t) => (command === 'terminal list' && t >= from && t < to ? reply : undefined);

    // An old wait while Orca restarts: the list cannot be read, then the pane is gone.
    const gone = await wait({ pane: (t) => (t < 5 ? 'idle' : 'closed'), statusText: () => BEFORE, fault: fault(0, 5) });
    assert.equal(gone.result.outcome, 'gone', name);
    assert.deepEqual(gone.beats, [], name);

    const back = await wait({ pane: () => 'idle', statusText: () => BEFORE, fault: fault(60, 120) });
    const asked = back.calls.filter(({ command }) => command === 'terminal list').map(({ at }) => at);
    assert.ok(asked.some((t) => t >= 120), `${name}: the list was not read again`);
    assert.deepEqual(back.beats, asked.filter((t) => t < 60 || t >= 120), name);
  }
});

test('a sign of life is dated when the pane list was asked for, also when the rest of the reading fails', async () => {
  const run = await wait({
    pane: () => 'working',
    statusText: () => BEFORE,
    cost: { 'terminal list': 2, 'worktree ps': 8 },
    fault: (command) => (command === 'worktree ps' ? failed('runtime_unavailable') : undefined),
  });

  const asked = run.calls.filter(({ command }) => command === 'terminal list').map(({ at }) => at);
  assert.ok(asked.length > 1, 'the pane was read only once');
  assert.deepEqual(run.beats, asked);
});

test('a sign of life that fails does not change the outcome of the wait', async () => {
  const failures = [
    () => {
      throw new Error('disk full');
    },
    () => Promise.reject(new Error('disk full')),
  ];
  for (const beat of failures) {
    const run = await wait({ pane: (t) => (t < 60 ? 'working' : 'idle'), statusText: () => AFTER, beat });

    assert.ok(run.beats.length > 1, 'no sign of life was tried again');
    assertOutcome(run, 'finished', 'idle');
  }
});
