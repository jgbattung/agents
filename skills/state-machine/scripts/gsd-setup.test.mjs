import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gsd-setup.mjs');

// An empty file, not os.devNull: Git for Windows cannot read `\\.\nul` as a config file.
// HOME and XDG_CONFIG_HOME point at an empty folder so the user's global
// excludes file cannot decide whether .gsd is ignored.
const ISOLATED_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-setup-home-')));
const EMPTY_CONFIG = path.join(ISOLATED_HOME, 'empty');
fs.writeFileSync(EMPTY_CONFIG, '');

const GIT_ENV = {
  ...process.env,
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  XDG_CONFIG_HOME: ISOLATED_HOME,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
  GIT_CONFIG_SYSTEM: EMPTY_CONFIG,
};

const EXPECTED_ORCA_YAML = 'worktree:\n  sharedDirectories:\n    - .gsd\n';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
}

// A repository with one commit on `main`, as the primary checkout.
function repo(baseFiles = { 'README.md': '# app\n' }) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-setup-test-')));
  git(cwd, 'init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(baseFiles)) fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'chore: base');
  return cwd;
}

// A linked worktree of `primary`, on a new branch, outside the primary checkout.
function worktree(primary, branch = 'feature') {
  const wt = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-setup-wt-'))), 'wt');
  git(primary, 'worktree', 'add', '-q', '-b', branch, wt);
  return wt;
}

function setup(cwd) {
  const result = spawnSync(process.execPath, [SCRIPT], { cwd, env: GIT_ENV, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function excludeLines(primary) {
  return fs.readFileSync(path.join(primary, '.git', 'info', 'exclude'), 'utf8').split(/\r?\n/);
}

test('from the primary checkout, creates .gsd/ and an orca.yaml listing .gsd, both hidden from git status', () => {
  const primary = repo();

  const result = setup(primary);

  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.statSync(path.join(primary, '.gsd')).isDirectory());
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), EXPECTED_ORCA_YAML);
  assert.equal(git(primary, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('from a linked worktree, sets up the primary checkout and links the worktree .gsd to it', () => {
  const primary = repo();
  const wt = worktree(primary);

  const result = setup(wt);

  assert.equal(result.status, 0, result.stderr);
  const primaryGsd = path.join(primary, '.gsd');
  assert.ok(fs.statSync(primaryGsd).isDirectory());
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), EXPECTED_ORCA_YAML);
  assert.equal(fs.existsSync(path.join(wt, 'orca.yaml')), false);
  assert.ok(fs.lstatSync(path.join(wt, '.gsd')).isSymbolicLink());
  assert.equal(fs.realpathSync(path.join(wt, '.gsd')), fs.realpathSync(primaryGsd));
  fs.writeFileSync(path.join(wt, '.gsd', 'status.md'), 'stage: qa\n');
  assert.equal(fs.readFileSync(path.join(primaryGsd, 'status.md'), 'utf8'), 'stage: qa\n');
  // The exclusions live in the shared git dir, so both checkouts are clean.
  assert.equal(git(primary, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('leaves an existing orca.yaml that does not list .gsd byte-for-byte unchanged, warns with the lines to add, and exits 0', () => {
  const existing = 'scripts:\r\n  setup: npm install\r\nworktree:\r\n  sharedDirectories:\r\n    - node_modules\r\n';
  const primary = repo({ 'orca.yaml': existing });

  const result = setup(primary);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), existing);
  assert.match(result.stderr, /does not list \.gsd/);
  assert.match(result.stderr, /worktree:\n\s+sharedDirectories:\n\s+- \.gsd/);
  // A tracked orca.yaml gets no exclude line.
  assert.equal(excludeLines(primary).includes('orca.yaml'), false);
});

test('refuses to replace a worktree .gsd that is a real directory with content, and exits non-zero', () => {
  const primary = repo();
  const wt = worktree(primary);
  const ownGsd = path.join(wt, '.gsd');
  fs.mkdirSync(ownGsd);
  fs.writeFileSync(path.join(ownGsd, 'notes.md'), '# my notes\n');

  const result = setup(wt);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /has its own \.gsd/);
  assert.equal(fs.lstatSync(ownGsd).isSymbolicLink(), false);
  assert.ok(fs.lstatSync(ownGsd).isDirectory());
  assert.equal(fs.readFileSync(path.join(ownGsd, 'notes.md'), 'utf8'), '# my notes\n');
});

test('a second run in the primary and in a worktree changes nothing', () => {
  const primary = repo();
  const wt = worktree(primary);
  assert.equal(setup(primary).status, 0);
  assert.equal(setup(wt).status, 0);
  const orcaBefore = fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8');

  const again = [setup(primary), setup(wt)];

  for (const result of again) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'gsd-setup: already set up');
  }
  const lines = excludeLines(primary);
  assert.equal(lines.filter((l) => l === '.gsd/').length, 1);
  assert.equal(lines.filter((l) => l === 'orca.yaml').length, 1);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), orcaBefore);
  assert.ok(fs.lstatSync(path.join(wt, '.gsd')).isSymbolicLink());
  assert.equal(fs.realpathSync(path.join(wt, '.gsd')), fs.realpathSync(path.join(primary, '.gsd')));
});

// Regression F1: a `.gsd/` pattern matches only directories, and git treats a
// directory symlink (macOS and Linux) as a file. Type 'dir' makes one on Windows too.
test('from a linked worktree whose .gsd is a directory symlink, hides the link from git status without duplicating the exclude line', () => {
  const primary = repo();
  assert.equal(setup(primary).status, 0);
  const wt = worktree(primary);
  fs.symlinkSync(path.join(primary, '.gsd'), path.join(wt, '.gsd'), 'dir');

  const first = setup(wt);

  assert.equal(first.status, 0, first.stderr);
  assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=all'), '');
  const second = setup(wt);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), 'gsd-setup: already set up');
  assert.equal(excludeLines(primary).filter((l) => l === '.gsd').length, 1);
});

// Regression F5: the orca.yaml exclusion ran only when the script created the file,
// so one made by hand (as the old README described) stayed untracked and unignored.
test('from the primary checkout, hides an existing untracked orca.yaml from git status without modifying it', () => {
  const primary = repo();
  const handMade = 'worktree:\n  sharedDirectories:\n    - .gsd\n    - node_modules\n';
  fs.writeFileSync(path.join(primary, 'orca.yaml'), handMade);

  const first = setup(primary);

  assert.equal(first.status, 0, first.stderr);
  assert.equal(git(primary, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), handMade);
  const second = setup(primary);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), 'gsd-setup: already set up');
  assert.equal(excludeLines(primary).filter((l) => l === 'orca.yaml').length, 1);
});

const ORCA_YAML_WITH_BACKLOG = `${EXPECTED_ORCA_YAML}    - backlog\n`;

// The primary's project-context.md with the Backlog workflow option set to `value`.
function backlogOption(primary, value) {
  fs.mkdirSync(path.join(primary, '.gsd'), { recursive: true });
  fs.writeFileSync(
    path.join(primary, '.gsd', 'project-context.md'),
    `# Project Context\n\n## Workflow options\n- Visual alignment (Lavish): off\n- Backlog (PM, backlog folder, roadmap, Notion): ${value}\n`,
  );
}

test('with the Backlog option on, from a linked worktree, links the worktree backlog to a new primary backlog/archive and keeps both checkouts clean', () => {
  const primary = repo();
  backlogOption(primary, 'on');
  const wt = worktree(primary);

  const result = setup(wt);

  assert.equal(result.status, 0, result.stderr);
  const primaryBacklog = path.join(primary, 'backlog');
  assert.ok(fs.statSync(path.join(primaryBacklog, 'archive')).isDirectory());
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), ORCA_YAML_WITH_BACKLOG);
  assert.ok(fs.lstatSync(path.join(wt, 'backlog')).isSymbolicLink());
  fs.writeFileSync(path.join(wt, 'backlog', 'LG-001.md'), '# item\n');
  assert.equal(fs.readFileSync(path.join(primaryBacklog, 'LG-001.md'), 'utf8'), '# item\n');
  assert.equal(git(primary, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('with the Backlog option off, creates no backlog anywhere and writes the .gsd-only orca.yaml', () => {
  const primary = repo();
  backlogOption(primary, 'off');
  const wt = worktree(primary);

  const result = setup(wt);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(primary, 'backlog')), false);
  assert.equal(fs.existsSync(path.join(wt, 'backlog')), false);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), EXPECTED_ORCA_YAML);
});

test('a backlog note outside Workflow options does not turn the Backlog option on', () => {
  const primary = repo();
  backlogOption(primary, 'off');
  fs.appendFileSync(path.join(primary, '.gsd', 'project-context.md'), '\n## Notes\n- Backlog cleanup: on hold\n');

  const result = setup(primary);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(primary, 'backlog')), false);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), EXPECTED_ORCA_YAML);
});

test('with the Backlog option on, upgrades an orca.yaml that is its own old .gsd-only output to list backlog', () => {
  const primary = repo();
  assert.equal(setup(primary).status, 0);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), EXPECTED_ORCA_YAML);
  backlogOption(primary, 'on');

  const result = setup(primary);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), ORCA_YAML_WITH_BACKLOG);
});

test('with the Backlog option on, leaves a hand-written orca.yaml without backlog byte-for-byte unchanged and warns with the lines to add', () => {
  const handMade = 'worktree:\n  sharedDirectories:\n    - .gsd\n    - node_modules\n';
  const primary = repo({ 'orca.yaml': handMade });
  backlogOption(primary, 'on');

  const result = setup(primary);

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), handMade);
  assert.match(result.stderr, /does not list backlog/);
  assert.match(result.stderr, /worktree:\n\s+sharedDirectories:\n\s+- backlog/);
});

test('with the Backlog option on and a hand-written orca.yaml without backlog, a linked worktree exits 1 without linking backlog and prints the lines to add', () => {
  const handMade = 'worktree:\n  sharedDirectories:\n    - .gsd\n    - node_modules\n';
  const primary = repo({ 'orca.yaml': handMade });
  backlogOption(primary, 'on');
  const wt = worktree(primary);

  const result = setup(wt);

  assert.equal(result.status, 1);
  assert.equal(fs.existsSync(path.join(wt, 'backlog')), false);
  assert.match(result.stderr, /does not list backlog/);
  assert.match(result.stderr, /worktree:\n\s+sharedDirectories:\n\s+- backlog/);
  assert.equal(fs.readFileSync(path.join(primary, 'orca.yaml'), 'utf8'), handMade);
});

// Regression: roles created a stray per-worktree backlog/ when it was missing.
test('with the Backlog option on, refuses to replace a worktree backlog that is a real directory with content, and exits 1', () => {
  const primary = repo();
  backlogOption(primary, 'on');
  const wt = worktree(primary);
  const ownBacklog = path.join(wt, 'backlog');
  fs.mkdirSync(ownBacklog);
  fs.writeFileSync(path.join(ownBacklog, 'LG-018.md'), '# stray\n');

  const result = setup(wt);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /has its own backlog/);
  assert.equal(fs.lstatSync(ownBacklog).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(ownBacklog, 'LG-018.md'), 'utf8'), '# stray\n');
});
