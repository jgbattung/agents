#!/usr/bin/env node
// Runs a command while holding a machine-wide lock, so that two heavy test jobs
// never run at the same time, whichever worktree or project they come from.
//
//   node heavy-run.mjs -- "<command line>"
//
// The command line is one argument, run by the system shell in the current folder.
// The lock is a listening socket on a port of 127.0.0.1: the operating system
// frees it when its holder dies. The holder answers every connection with who it
// is, and a call made from inside its command runs at once. HEAVY_RUN_PORT
// replaces the port, for tests; 0 means any free port.
// Exit code: that of the command, 1 when it ended without one, 2 on a usage
// error, 75 when the lock could not be taken and the command did not run. A
// command may use 2 or 75 itself, so the message on stderr decides.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 27491;
const RETRY_MS = 1_000;
const READ_MS = 5_000;
const REPLY_LIMIT = 64 * 1024;
// Per stream of a captured output.
const CAPTURE_LIMIT = 1024 * 1024;
const UNIDENTIFIED_MS = 2 * 60_000;
// With one more reading, still below a minute between two waiting lines.
const REPORT_MS = 30_000;

export class LockUnavailableError extends Error {
  name = 'LockUnavailableError';
}

/** The server that holds the lock, or null when the port cannot be listened on. */
function hold(port, answer) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.unref();
      socket.end(answer);
    });
    server.on('error', () => resolve(null));
    server.listen(port, HOST, () => resolve(server));
  });
}

function parseHolder(text) {
  try {
    const holder = JSON.parse(text);
    const strings = ['id', 'folder', 'startedAt'].every((field) => typeof holder[field] === 'string');
    return holder.heavyRun === 1 && Number.isInteger(holder.pid) && strings ? holder : null;
  } catch {
    return null;
  }
}

/** Who holds the port, or null when it does not identify itself. */
function readHolder(port) {
  return new Promise((resolve) => {
    const chunks = [];
    let length = 0;
    const socket = net.connect(port, HOST);
    const timer = setTimeout(() => socket.destroy(), READ_MS);
    socket.on('data', (chunk) => {
      chunks.push(chunk);
      length += chunk.length;
      if (length > REPLY_LIMIT) socket.destroy();
    });
    // Only a reply that its sender ended identifies a holder: a reading cut off by
    // the timer, the limit or an error closes without this event.
    socket.on('end', () => resolve(parseHolder(Buffer.concat(chunks).toString('utf8'))));
    socket.on('error', () => {});
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

/** Reads the stream to its end; the returned function gives its last `limit` bytes. */
function keepEnd(stream, limit) {
  const chunks = [];
  let length = 0;
  stream?.on('data', (chunk) => {
    chunks.push(chunk);
    length += chunk.length;
    while (chunks.length && length - chunks[0].length >= limit) length -= chunks.shift().length;
  });
  return () => Buffer.concat(chunks).subarray(Math.max(0, length - limit));
}

function execute(command, { cwd, capture, captureLimit, env, log }) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, env, shell: true, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    const stdout = keepEnd(child.stdout, captureLimit);
    const stderr = keepEnd(child.stderr, captureLimit);
    const end = (exitCode) => resolve({ exitCode, output: Buffer.concat([stdout(), stderr()]).toString('utf8') });
    child.on('error', (error) => {
      log(`heavy-run: the command could not be started: ${error.message}`);
      end(1);
    });
    child.on('close', (code) => end(code ?? 1));
  });
}

function waitingLine(port, holder) {
  if (!holder) return `heavy-run: waiting, ${HOST}:${port} is held by something that does not identify itself`;
  return `heavy-run: waiting for process ${holder.pid} in ${holder.folder}, started ${holder.startedAt}`;
}

/**
 * Runs the command under the lock and resolves to { exitCode, output }. With
 * capture, output is stdout followed by stderr, of each only its last
 * captureLimit bytes; without it, both pass through.
 * Rejects with LockUnavailableError, without running the command, when what
 * holds the port has not identified itself for 2 minutes.
 */
export async function runHeavy({
  command,
  cwd = process.cwd(),
  port = Number(process.env.HEAVY_RUN_PORT || DEFAULT_PORT),
  capture = false,
  captureLimit = CAPTURE_LIMIT,
  log = (line) => process.stderr.write(`${line}\n`),
  now = Date.now,
  sleep = delay,
}) {
  const id = randomUUID();
  let unidentifiedSince = null;
  let reportedAt = null;
  for (;;) {
    const startedAt = new Date(now()).toISOString();
    const server = await hold(port, JSON.stringify({ heavyRun: 1, id, pid: process.pid, folder: cwd, startedAt }));
    if (server) {
      try {
        return await execute(command, { cwd, capture, captureLimit, log, env: { ...process.env, HEAVY_RUN_HOLDER: id } });
      } finally {
        server.close();
      }
    }

    const holder = await readHolder(port);
    // A call from inside the holder's command: waiting would be waiting for itself.
    if (holder && holder.id === process.env.HEAVY_RUN_HOLDER) {
      return execute(command, { cwd, capture, captureLimit, log, env: process.env });
    }
    if (holder) unidentifiedSince = null;
    else {
      unidentifiedSince ??= now();
      if (now() - unidentifiedSince >= UNIDENTIFIED_MS) {
        throw new LockUnavailableError(
          `${HOST}:${port} is held by something that does not identify itself, so the command did not run.`,
        );
      }
    }
    if (reportedAt === null || now() - reportedAt >= REPORT_MS) {
      log(waitingLine(port, holder));
      reportedAt = now();
    }
    await sleep(RETRY_MS);
  }
}

async function main() {
  const [separator, command, ...rest] = process.argv.slice(2);
  if (separator !== '--' || !command || rest.length) {
    process.stderr.write('heavy-run: usage: node heavy-run.mjs -- "<command line>"\n');
    return 2;
  }
  try {
    return (await runHeavy({ command })).exitCode;
  } catch (error) {
    if (!(error instanceof LockUnavailableError)) throw error;
    process.stderr.write(`heavy-run: ${error.message}\n`);
    return 75;
  }
}

// Compare real paths: when the script is reached through a symlink (an installed
// skill folder), argv[1] is the link while import.meta.url is the target. With
// `node -e`, argv[1] is no file at all.
const SCRIPT = fileURLToPath(import.meta.url);
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT)) {
  process.exitCode = await main();
}
