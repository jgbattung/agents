import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LockUnavailableError, runHeavy } from './heavy-run.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'heavy-run.mjs');
const STUCK_MS = 30_000;

// Runs until its input ends, so a test decides when the job is over. Exits 7.
const HOLD = `
import fs from 'node:fs';
process.stdout.write('first started\\n');
process.stdin.resume();
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.JOB_LOG, 'first ended\\n');
  process.exit(7);
});
`;
const SECOND = `
import fs from 'node:fs';
fs.appendFileSync(process.env.JOB_LOG, 'second ran\\n');
process.stdout.write('second output\\n');
process.stderr.write('second warning\\n');
process.exit(5);
`;

function folder(files) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-run-test-')));
  for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(cwd, file), content);
  return cwd;
}

// A port of its own per test, so no test waits for a real heavy job or for another test.
async function lockEnv() {
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return { ...process.env, HEAVY_RUN_PORT: String(port), JOB_LOG: path.join(folder({}), 'jobs.log') };
}

// Starts a locked command. Its input is ended after the test, which also ends a job left behind by a kill.
function start(t, command, { cwd, env }) {
  const child = spawn(process.execPath, [SCRIPT, '--', command], { cwd, env });
  const job = { child, stdout: '', stderr: '', closed: once(child, 'close') };
  child.stdin.on('error', () => {});
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8').on('data', (text) => {
      job[stream] += text;
    });
  }
  t.after(async () => {
    child.stdin.end();
    await job.closed;
  });
  return job;
}

// Resolves once the stream contains the text, or when the job closed without printing it.
function printed(job, stream, text) {
  return new Promise((resolve) => {
    const check = () => job[stream].includes(text) && resolve();
    job.child[stream].on('data', check);
    job.child.on('close', resolve);
    check();
  });
}

test('a second call names the holder, waits until it ended, and both pass on output and exit code', async (t) => {
  const env = await lockEnv();
  const firstFolder = folder({ 'hold.mjs': HOLD });
  const first = start(t, 'node hold.mjs', { cwd: firstFolder, env });
  await printed(first, 'stdout', 'first started\n');
  assert.equal(first.stdout, 'first started\n', first.stderr);

  // The ID of an earlier holder, as a process that outlived it still has: it gives no right to run.
  const second = start(t, 'node second.mjs', {
    cwd: folder({ 'second.mjs': SECOND }),
    env: { ...env, HEAVY_RUN_HOLDER: 'an-earlier-holder' },
  });
  await printed(second, 'stderr', '\n');
  const waiting = second.stderr;
  assert.match(waiting, /^heavy-run: /);
  assert.ok(waiting.includes(`process ${first.child.pid} `), waiting);
  assert.ok(waiting.includes(path.basename(firstFolder)), waiting);
  assert.equal(second.stdout, '');

  first.child.stdin.end();
  const [[firstCode], [secondCode]] = await Promise.all([first.closed, second.closed]);

  assert.equal(firstCode, 7);
  assert.equal(secondCode, 5);
  assert.equal(second.stdout, 'second output\n');
  assert.ok(second.stderr.includes('second warning\n'), second.stderr);
  assert.equal(fs.readFileSync(env.JOB_LOG, 'utf8'), 'first ended\nsecond ran\n');
});

test('a waiting call says so at least once a minute, for as long as the holder runs', async (t) => {
  const env = await lockEnv();
  const first = start(t, 'node hold.mjs', { cwd: folder({ 'hold.mjs': HOLD }), env });
  await printed(first, 'stdout', 'first started\n');
  assert.equal(first.stdout, 'first started\n', first.stderr);
  const endsAt = 10 * 60_000;
  let clock = 0;
  const reports = [];

  const { exitCode } = await runHeavy({
    command: 'node -e "process.exit(5)"',
    port: Number(env.HEAVY_RUN_PORT),
    capture: true,
    log: (line) => reports.push({ at: clock, line }),
    now: () => clock,
    sleep: async (ms) => {
      // Plus the longest that one reading of the holder may take.
      clock += ms + 5_000;
      if (clock < endsAt) return;
      first.child.stdin.end();
      await first.closed;
    },
  });

  assert.equal(exitCode, 5);
  assert.ok(clock >= endsAt, `ran after ${clock} ms, while the holder was still running`);
  const times = [0, ...reports.map(({ at }) => at), clock];
  const longestSilence = Math.max(...times.slice(1).map((at, index) => at - times[index]));
  assert.ok(longestSilence <= 60_000, `silent for ${longestSilence} ms`);
  for (const { line } of reports) assert.ok(line.includes(`process ${first.child.pid} `), line);
});

test('the command line of the holder is neither in its answer on the port nor in the line of a waiting call', async (t) => {
  const env = await lockEnv();
  const firstFolder = folder({ 'hold.mjs': HOLD });
  const first = start(t, 'node hold.mjs --token=made-up-secret', { cwd: firstFolder, env });
  await printed(first, 'stdout', 'first started\n');
  assert.equal(first.stdout, 'first started\n', first.stderr);

  const socket = net.connect(Number(env.HEAVY_RUN_PORT), '127.0.0.1');
  let answer = '';
  socket.setEncoding('utf8').on('data', (text) => {
    answer += text;
  });
  await once(socket, 'close');
  const second = start(t, 'node second.mjs', { cwd: folder({ 'second.mjs': SECOND }), env });
  await printed(second, 'stderr', '\n');
  const waiting = second.stderr;
  first.child.stdin.end();
  await second.closed;

  const { folder: heldIn, startedAt } = JSON.parse(answer);
  assert.equal(path.basename(heldIn), path.basename(firstFolder));
  assert.ok(!Number.isNaN(Date.parse(startedAt)), answer);
  assert.equal(waiting, `heavy-run: waiting for process ${first.child.pid} in ${heldIn}, started ${startedAt}\n`);
  for (const part of ['made-up-secret', 'hold.mjs']) {
    assert.ok(!answer.includes(part), answer);
    assert.ok(!second.stderr.includes(part), second.stderr);
  }
});

const OTHER_HOLDER = JSON.stringify({
  heavyRun: 1,
  id: 'other',
  pid: 4321,
  folder: 'elsewhere',
  startedAt: '2027-01-02T00:00:00.000Z',
});

// Calls runHeavy on a port held by a server that answers with `answer(clock)`, and checks that the
// call fails without running its command. The answer given at `unendedAt` is left without an end.
// Returns the simulated time at which it gave up.
async function gaveUpAt(t, answer, { unendedAt } = {}) {
  const cwd = folder({ 'mark.mjs': "import fs from 'node:fs';\nfs.writeFileSync('marker', '');\n" });
  let clock = 0;
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    // Read, so that the socket closes with the client.
    socket.resume();
    if (clock === unendedAt) socket.write(answer(clock));
    else socket.end(answer(clock));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();

  const call = runHeavy({
    command: 'node mark.mjs',
    cwd,
    port,
    capture: true,
    log: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      // Ends a call that never gives up.
      if (clock > 10 * 60_000) throw new Error('still waiting after 10 minutes');
    },
  });

  await assert.rejects(call, (error) => {
    assert.ok(error instanceof LockUnavailableError, String(error));
    assert.ok(error.message.includes(String(port)), error.message);
    assert.match(error.message, /does not identify itself/);
    assert.match(error.message, /did not run/);
    return true;
  });
  assert.equal(fs.existsSync(path.join(cwd, 'marker')), false, 'the command ran without the lock');
  return clock;
}

test('fails without running the command when the port is held for 2 minutes by something unidentified', async (t) => {
  // A real holder shows up in between, so the 2 minutes start again at 100 seconds.
  const clock = await gaveUpAt(t, (at) => (at >= 90_000 && at < 100_000 ? OTHER_HOLDER : 'not a heavy run'));

  assert.ok(clock >= 220_000 && clock <= 230_000, `gave up at ${clock} ms`);
});

test('an oversized answer identifies no holder, even when it starts with a valid one', async (t) => {
  // The second one is above 64 KiB only in bytes: each character of its folder takes 3.
  const multibyte = JSON.stringify({ ...JSON.parse(OTHER_HOLDER), folder: '\u754C'.repeat(23_000) });
  for (const answer of [OTHER_HOLDER + ' '.repeat(1024 * 1024), multibyte]) {
    const clock = await gaveUpAt(t, () => answer);

    assert.ok(clock >= 120_000 && clock <= 130_000, `gave up at ${clock} ms`);
  }
});

test('an answer that its sender did not end identifies no holder, even when it is a valid one so far', async (t) => {
  // Only one reading stalls: it lasts as long as the real time limit of a reading.
  const unendedAt = 60_000;
  const clock = await gaveUpAt(t, (at) => (at === unendedAt ? OTHER_HOLDER : 'not a heavy run'), { unendedAt });

  assert.ok(clock >= 120_000 && clock <= 130_000, `gave up at ${clock} ms`);
});

test('a captured output keeps only the end of each stream, and the exit code', async () => {
  const verbose = `
const lines = (name) => Array.from({ length: 20000 }, (_, index) => name + ' ' + index + '\\n').join('');
process.stdout.write(lines('out'));
process.stderr.write(lines('err'));
process.exitCode = 3;
`;

  const result = await runHeavy({
    command: 'node verbose.mjs',
    cwd: folder({ 'verbose.mjs': verbose }),
    port: 0,
    capture: true,
    captureLimit: 20,
  });

  assert.deepEqual(result, { exitCode: 3, output: 'out 19998\nout 19999\nerr 19998\nerr 19999\n' });
});

test('after the holder is killed, the next call runs with no cleanup', async (t) => {
  const env = await lockEnv();
  const killed = start(t, 'node hold.mjs', { cwd: folder({ 'hold.mjs': HOLD }), env });
  await printed(killed, 'stdout', 'first started\n');
  assert.equal(killed.stdout, 'first started\n', killed.stderr);

  const exited = once(killed.child, 'exit');
  killed.child.kill('SIGKILL');
  await exited;
  const next = spawnSync(process.execPath, [SCRIPT, '--', 'node second.mjs'], {
    cwd: folder({ 'second.mjs': SECOND }),
    env,
    encoding: 'utf8',
    timeout: STUCK_MS,
  });

  assert.equal(next.status, 5, next.stderr);
  assert.equal(next.stdout, 'second output\n');
});

test('a call made from inside a locked command runs at once', async () => {
  const env = await lockEnv();
  const outer = `
import { spawnSync } from 'node:child_process';
const inner = spawnSync(process.execPath, [${JSON.stringify(SCRIPT)}, '--', 'node second.mjs'], { stdio: 'inherit' });
process.exit(inner.status);
`;

  const result = spawnSync(process.execPath, [SCRIPT, '--', 'node outer.mjs'], {
    cwd: folder({ 'outer.mjs': outer, 'second.mjs': SECOND }),
    env,
    encoding: 'utf8',
    timeout: STUCK_MS,
  });

  assert.equal(result.status, 5, result.stderr);
  assert.equal(result.stdout, 'second output\n');
  assert.equal(result.stderr, 'second warning\n');
});
