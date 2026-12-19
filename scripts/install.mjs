#!/usr/bin/env node
// Links this repository's agents, skills, and commands into a provider's
// configuration folders, one item at a time. Providers: claude (agents, skills,
// commands, CLAUDE.md, settings) and codex (skills and AGENTS.md only).
//
// Items are linked individually (never whole directories) so that files other
// tools install into those folders do not end up inside this repository.
// Nothing is ever overwritten: an existing path is reported and skipped.
//
// A global install also merges settings/claude.json into the provider's
// settings.json, key by key: missing settings are added, existing values are
// never changed (a differing value is kept and reported).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function exists(p) {
  // lstat, not stat: a broken symlink still occupies the path.
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function markdownFiles(dir) {
  if (!exists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort();
}

function skillFolders(dir) {
  if (!exists(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && exists(path.join(dir, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
}

/**
 * Hides the links from git in a project-scope install, through
 * .git/info/exclude, so they never show up as untracked files (which would
 * fail the "working tree is clean" check before shipping) and are never
 * committed. Returns the lines added.
 */
export function excludeFromGit(projectRoot, linkedPaths) {
  const gitDir = path.join(projectRoot, '.git');
  // A worktree has a .git file, not a directory; its excludes live elsewhere.
  if (!exists(gitDir) || !fs.lstatSync(gitDir).isDirectory()) return [];
  const excludeFile = path.join(gitDir, 'info', 'exclude');
  const current = exists(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
  const present = new Set(current.split('\n'));
  const lines = linkedPaths
    .map((p) => `/${path.relative(projectRoot, p).split(path.sep).join('/')}`)
    .filter((line) => !present.has(line));
  if (lines.length === 0) return [];
  fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  fs.writeFileSync(excludeFile, `${current}${separator}${lines.join('\n')}\n`);
  return lines;
}

/**
 * Lists every link the install would create, without touching the disk.
 * `root` is the home folder (global) or the project folder (project). Claude
 * links into `<root>/.claude` (or `targetRoot`, when given); Codex links the
 * skills into `<root>/.agents/skills` and, globally, AGENTS.md as
 * `<root>/.codex/AGENTS.md`. `base` is the folder a link's own parents are
 * checked from: it is never checked or created itself.
 */
export function planLinks({ repo = REPO_ROOT, provider = 'claude', scope, root, targetRoot }) {
  const links = [];
  if (provider === 'codex') {
    for (const name of skillFolders(path.join(repo, 'skills'))) {
      links.push({
        src: path.join(repo, 'skills', name),
        dest: path.join(root, '.agents', 'skills', name),
        base: root,
        type: 'dir',
      });
    }
    if (scope === 'global') {
      links.push({ src: path.join(repo, 'AGENTS.md'), dest: path.join(root, '.codex', 'AGENTS.md'), base: root, type: 'file' });
    }
    return links;
  }
  const base = targetRoot ?? path.join(root, '.claude');
  for (const name of markdownFiles(path.join(repo, 'agents'))) {
    links.push({ src: path.join(repo, 'agents', name), dest: path.join(base, 'agents', name), base, type: 'file' });
  }
  for (const name of skillFolders(path.join(repo, 'skills'))) {
    links.push({ src: path.join(repo, 'skills', name), dest: path.join(base, 'skills', name), base, type: 'dir' });
  }
  for (const name of markdownFiles(path.join(repo, 'commands'))) {
    links.push({ src: path.join(repo, 'commands', name), dest: path.join(base, 'commands', name), base, type: 'file' });
  }
  if (scope === 'global') {
    links.push({ src: path.join(repo, 'AGENTS.md'), dest: path.join(base, 'CLAUDE.md'), base, type: 'file' });
  }
  return links;
}

/** The first folder between `base` (exclusive) and the link's parent (inclusive) that is a symlink. */
function symlinkedParent(base, parent) {
  const folders = [];
  for (let p = parent; p !== base && path.dirname(p) !== p; p = path.dirname(p)) folders.unshift(p);
  return folders.find(isSymlink);
}

/**
 * Creates the links. Returns one result per link:
 * { src, dest, action: 'linked' | 'would-link' | 'already-linked' | 'skipped', reason? }
 */
export function install({ repo = REPO_ROOT, provider = 'claude', root, targetRoot, scope, dryRun = false }) {
  const results = [];
  for (const link of planLinks({ repo, provider, scope, root, targetRoot })) {
    const parent = path.dirname(link.dest);

    // A parent that is itself a symlink points somewhere else (often another
    // repository). Linking into it would write files there, so refuse.
    const linkedParent = symlinkedParent(link.base, parent);
    if (linkedParent) {
      results.push({
        ...link,
        action: 'skipped',
        reason: `${linkedParent} is a symlink to ${fs.readlinkSync(linkedParent)}; remove that link first`,
      });
      continue;
    }

    if (exists(link.dest)) {
      const same = isSymlink(link.dest) && path.resolve(parent, fs.readlinkSync(link.dest)) === link.src;
      results.push(same ? { ...link, action: 'already-linked' } : { ...link, action: 'skipped', reason: 'path already exists' });
      continue;
    }

    if (dryRun) {
      results.push({ ...link, action: 'would-link' });
      continue;
    }

    fs.mkdirSync(parent, { recursive: true });
    fs.symlinkSync(link.src, link.dest, link.type);
    results.push({ ...link, action: 'linked' });
  }
  return results;
}

/** True when `target` is `repo` or a path inside it (case-insensitive on Windows). */
function isInside(repo, target) {
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(repo), norm(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Finds, in each folder the install links into, a link that points into this
 * repository at a path that no longer exists (for example a deleted skill).
 * Live links and links to other locations are never touched. Returns one result
 * per link: { dest, action: 'removed-stale' | 'would remove-stale' }.
 */
export function removeStaleLinks({ repo = REPO_ROOT, provider = 'claude', root, targetRoot, scope, dryRun = false }) {
  const folders = new Map(planLinks({ repo, provider, scope, root, targetRoot }).map((l) => [path.dirname(l.dest), l.base]));
  const results = [];
  for (const [folder, base] of [...folders].sort()) {
    if (!exists(folder) || symlinkedParent(base, folder)) continue;
    for (const entry of fs.readdirSync(folder)) {
      const dest = path.join(folder, entry);
      if (!isSymlink(dest)) continue;
      const target = path.resolve(folder, fs.readlinkSync(dest).replace(/^\\\\\?\\/, ''));
      if (!isInside(repo, target) || fs.existsSync(target)) continue;
      if (!dryRun) fs.rmSync(dest, { force: true });
      results.push({ dest, action: dryRun ? 'would remove-stale' : 'removed-stale' });
    }
  }
  return results;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepEqual(a, b) {
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => k in b && deepEqual(a[k], b[k]));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  return a === b;
}

/**
 * Merges the settings template into settings.json without overwriting anything.
 * Returns one result per template setting:
 * { key, action: 'set' | 'would-set' | 'already-set' | 'differs' | 'skipped', reason? }
 */
export function mergeSettings({ templatePath, settingsPath, dryRun = false }) {
  const template = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
  let existing = {};
  if (exists(settingsPath)) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
      return [{ key: '(file)', action: 'skipped', reason: 'not valid JSON; left unchanged' }];
    }
    if (!isPlainObject(parsed)) {
      return [{ key: '(file)', action: 'skipped', reason: 'not a JSON object; left unchanged' }];
    }
    existing = parsed;
  }

  const results = [];
  let added = false;
  const walk = (tpl, target, prefix) => {
    for (const [name, value] of Object.entries(tpl)) {
      const key = prefix ? `${prefix}.${name}` : name;
      if (!(name in target)) {
        if (!dryRun) target[name] = value;
        added = true;
        results.push({ key, action: dryRun ? 'would-set' : 'set' });
      } else if (isPlainObject(value) && isPlainObject(target[name])) {
        walk(value, target[name], key);
      } else if (deepEqual(target[name], value)) {
        results.push({ key, action: 'already-set' });
      } else {
        results.push({ key, action: 'differs', reason: `kept ${JSON.stringify(target[name])}` });
      }
    }
  };
  walk(template, existing, '');

  if (added && !dryRun) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify(existing, null, 2)}\n`);
  }
  return results;
}

function main() {
  const { values } = parseArgs({
    options: {
      provider: { type: 'string', default: 'claude' },
      scope: { type: 'string', default: 'global' },
      project: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(
      'Usage: node scripts/install.mjs [--provider claude | codex] [--scope global | --project <path>] [--dry-run]\n',
    );
    return 0;
  }
  const provider = values.provider;
  if (provider !== 'claude' && provider !== 'codex') {
    process.stderr.write(`Unsupported provider "${provider}". Supported: claude, codex\n`);
    return 2;
  }
  if (!values.project && values.scope !== 'global') {
    process.stderr.write('Use --scope global, or --project <path> for a project-scope install.\n');
    return 2;
  }

  const scope = values.project ? 'project' : 'global';
  const root = values.project ? path.resolve(values.project) : os.homedir();

  const results = install({ provider, root, scope, dryRun: values['dry-run'] });
  const stale = removeStaleLinks({ provider, root, scope, dryRun: values['dry-run'] });
  if (scope === 'project' && !values['dry-run']) {
    const ours = results.filter((r) => r.action === 'linked' || r.action === 'already-linked').map((r) => r.dest);
    const excluded = excludeFromGit(root, ours);
    if (excluded.length > 0) process.stdout.write(`${excluded.length} path(s) added to .git/info/exclude\n`);
  }
  for (const r of results) {
    const note = r.reason ? ` (${r.reason})` : '';
    process.stdout.write(`${r.action.padEnd(14)} ${r.dest}${note}\n`);
  }
  for (const r of stale) process.stdout.write(`${r.action.padEnd(14)} ${r.dest}\n`);
  const count = (action) => results.filter((r) => r.action === action).length;
  process.stdout.write(
    `\n${count('linked')} linked, ${count('would-link')} would link, ` +
      `${count('already-linked')} already linked, ${count('skipped')} skipped, ` +
      `${stale.length} stale ${values['dry-run'] ? 'would be removed' : 'removed'}\n`,
  );

  if (scope === 'global' && provider === 'claude') {
    const settings = mergeSettings({
      templatePath: path.join(REPO_ROOT, 'settings', 'claude.json'),
      settingsPath: path.join(root, '.claude', 'settings.json'),
      dryRun: values['dry-run'],
    });
    process.stdout.write('\n');
    for (const r of settings) {
      const note = r.reason ? ` (${r.reason})` : '';
      process.stdout.write(`${r.action.padEnd(14)} settings.json ${r.key}${note}\n`);
    }
    const n = (action) => settings.filter((r) => r.action === action).length;
    process.stdout.write(
      `\n${n('set')} set, ${n('would-set')} would set, ${n('already-set')} already set, ` +
        `${n('differs')} differ, ${n('skipped')} skipped (settings)\n`,
    );
  }
  return 0;
}

// Compare real paths: when the script is reached through a symlink (an installed
// skill folder), argv[1] is the link while import.meta.url is the target.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
