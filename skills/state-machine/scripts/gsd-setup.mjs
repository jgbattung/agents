#!/usr/bin/env node
// Idempotent setup of the .gsd state folder for the repository being worked on.
//
// Run from anywhere inside the repository (no arguments):
//   node gsd-setup.mjs
//
// It makes sure the primary checkout has a git-excluded .gsd/ folder and an
// orca.yaml listing .gsd as a shared directory (created only when absent, never
// edited), and, when run from a linked worktree, links the worktree's .gsd to
// the primary one the way Orca does.
//
// Exit code: 0 on success (warnings allowed), 1 when setup could not be done.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ORCA_YAML = 'worktree:\n  sharedDirectories:\n    - .gsd\n';
const actions = [];

function fail(message) {
  console.error(`gsd-setup: ${message}`);
  process.exit(1);
}

function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function isIgnored(primary, relPath) {
  try {
    execFileSync('git', ['-C', primary, 'check-ignore', '-q', relPath], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function samePath(a, b) {
  const norm = (p) => {
    let r;
    try { r = fs.realpathSync(p); } catch { r = path.resolve(p); }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

function appendExclude(excludeFile, line) {
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  let existing = '';
  try { existing = fs.readFileSync(excludeFile, 'utf8'); } catch { /* created below */ }
  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(excludeFile, `${prefix}${line}\n`);
  actions.push(`excluded ${line}`);
}

// 1. Find the repository.
let toplevel;
let commonDir;
try {
  toplevel = path.resolve(git(['rev-parse', '--show-toplevel']));
  commonDir = path.resolve(process.cwd(), git(['rev-parse', '--git-common-dir']));
} catch {
  fail('not inside a git repository');
}

// 2. Find the primary checkout.
let primary = null;
let primaryBare = false;
try {
  const first = git(['worktree', 'list', '--porcelain']).split(/\r?\n\r?\n/)[0].split(/\r?\n/);
  primaryBare = first.includes('bare');
  const line = first.find((l) => l.startsWith('worktree '));
  if (line) primary = path.resolve(line.slice('worktree '.length));
} catch {
  fail('could not list the repository worktrees');
}
if (primaryBare) fail('this is a bare repository, which has no primary checkout to share .gsd from');
if (!primary) fail('could not find the primary checkout');
const isPrimary = samePath(toplevel, primary);

// 3. Primary .gsd/.
const primaryGsd = path.join(primary, '.gsd');
if (!fs.existsSync(primaryGsd)) {
  fs.mkdirSync(primaryGsd, { recursive: true });
  actions.push('created .gsd/');
}

// 4. Exclusions (shared by every worktree).
const excludeFile = path.join(commonDir, 'info', 'exclude');
if (!isIgnored(primary, '.gsd')) appendExclude(excludeFile, '.gsd/');

// 5. orca.yaml.
const orcaPath = path.join(primary, 'orca.yaml');
if (!fs.existsSync(orcaPath)) {
  fs.writeFileSync(orcaPath, ORCA_YAML);
  actions.push('created orca.yaml');
} else if (!listsGsd(fs.readFileSync(orcaPath, 'utf8'))) {
  console.error(
    `gsd-setup: warning: ${orcaPath} does not list .gsd as a shared directory, so new Orca workspaces will not share it. It was not modified. Add these lines:\n` +
      '  worktree:\n    sharedDirectories:\n      - .gsd',
  );
}
if (git(['-C', primary, 'ls-files', '--others', '--exclude-standard', '--', 'orca.yaml'])) {
  appendExclude(excludeFile, 'orca.yaml');
}

// Line-based check: a `worktree:` key whose `sharedDirectories:` list holds .gsd.
function listsGsd(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  const indent = (l) => l.length - l.trimStart().length;
  const w = lines.findIndex((l) => /^worktree\s*:\s*(#.*)?$/.test(l));
  if (w < 0) return false;
  let s = -1;
  for (let i = w + 1; i < lines.length && indent(lines[i]) > 0; i++) {
    if (/^\s+sharedDirectories\s*:\s*(#.*)?$/.test(lines[i])) { s = i; break; }
  }
  if (s < 0) return false;
  const sIndent = indent(lines[s]);
  for (let i = s + 1; i < lines.length; i++) {
    const l = lines[i];
    const isItem = /^\s*-\s/.test(l);
    if (indent(l) < sIndent || (indent(l) === sIndent && !isItem)) break;
    const m = l.match(/^\s*-\s+["']?([^"'#]*?)["']?\s*(#.*)?$/);
    if (m && ['.gsd', './.gsd', '.gsd/'].includes(m[1])) return true;
  }
  return false;
}

// 6. Worktree link.
if (!isPrimary) {
  const link = path.join(toplevel, '.gsd');
  let stat = null;
  try { stat = fs.lstatSync(link); } catch { /* missing */ }
  if (!stat) {
    fs.symlinkSync(primaryGsd, link, 'junction');
    actions.push('linked .gsd');
  } else if (stat.isSymbolicLink()) {
    if (!samePath(link, primaryGsd)) {
      let pointsTo = '(unreadable)';
      try { pointsTo = fs.readlinkSync(link); } catch { /* keep default */ }
      fail(`${link} is a link to ${pointsTo}, not to ${primaryGsd}. Remove it by hand, then re-run this script.`);
    }
  } else if (stat.isDirectory() && fs.readdirSync(link).length === 0) {
    fs.rmdirSync(link);
    fs.symlinkSync(primaryGsd, link, 'junction');
    actions.push('linked .gsd');
  } else {
    fail(
      `this worktree has its own .gsd at ${link} that is not shared. Move its contents into ${primaryGsd} by hand, delete it, then re-run this script.`,
    );
  }
  // A trailing-slash pattern skips a symlink on macOS and Linux, so exclude the link itself.
  if (!isIgnored(toplevel, '.gsd')) appendExclude(excludeFile, '.gsd');
}

// 7. Output.
if (actions.length === 0) process.stdout.write('gsd-setup: already set up\n');
else for (const a of actions) process.stdout.write(`gsd-setup: ${a}\n`);
