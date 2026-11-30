#!/usr/bin/env node
// Links this repository's agents, skills, and commands into a provider's
// configuration folder, one item at a time.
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

/** Lists every link the install would create, without touching the disk. */
export function planLinks({ repo = REPO_ROOT, targetRoot, scope }) {
  const links = [];
  for (const name of markdownFiles(path.join(repo, 'agents'))) {
    links.push({ src: path.join(repo, 'agents', name), dest: path.join(targetRoot, 'agents', name), type: 'file' });
  }
  for (const name of skillFolders(path.join(repo, 'skills'))) {
    links.push({ src: path.join(repo, 'skills', name), dest: path.join(targetRoot, 'skills', name), type: 'dir' });
  }
  for (const name of markdownFiles(path.join(repo, 'commands'))) {
    links.push({ src: path.join(repo, 'commands', name), dest: path.join(targetRoot, 'commands', name), type: 'file' });
  }
  if (scope === 'global') {
    links.push({ src: path.join(repo, 'AGENTS.md'), dest: path.join(targetRoot, 'CLAUDE.md'), type: 'file' });
  }
  return links;
}

/**
 * Creates the links. Returns one result per link:
 * { src, dest, action: 'linked' | 'would-link' | 'already-linked' | 'skipped', reason? }
 */
export function install({ repo = REPO_ROOT, targetRoot, scope, dryRun = false }) {
  const results = [];
  for (const link of planLinks({ repo, targetRoot, scope })) {
    const parent = path.dirname(link.dest);

    // A parent that is itself a symlink points somewhere else (often another
    // repository). Linking into it would write files there, so refuse.
    if (parent !== targetRoot && isSymlink(parent)) {
      results.push({
        ...link,
        action: 'skipped',
        reason: `${parent} is a symlink to ${fs.readlinkSync(parent)}; remove that link first`,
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
      'Usage: node scripts/install.mjs [--provider claude] [--scope global | --project <path>] [--dry-run]\n',
    );
    return 0;
  }
  if (values.provider !== 'claude') {
    process.stderr.write(`Unsupported provider "${values.provider}". Supported: claude\n`);
    return 2;
  }
  if (!values.project && values.scope !== 'global') {
    process.stderr.write('Use --scope global, or --project <path> for a project-scope install.\n');
    return 2;
  }

  const scope = values.project ? 'project' : 'global';
  const targetRoot = values.project
    ? path.join(path.resolve(values.project), '.claude')
    : path.join(os.homedir(), '.claude');

  const results = install({ targetRoot, scope, dryRun: values['dry-run'] });
  if (scope === 'project' && !values['dry-run']) {
    const ours = results.filter((r) => r.action === 'linked' || r.action === 'already-linked').map((r) => r.dest);
    const excluded = excludeFromGit(path.resolve(values.project), ours);
    if (excluded.length > 0) process.stdout.write(`${excluded.length} path(s) added to .git/info/exclude\n`);
  }
  for (const r of results) {
    const note = r.reason ? ` (${r.reason})` : '';
    process.stdout.write(`${r.action.padEnd(14)} ${r.dest}${note}\n`);
  }
  const count = (action) => results.filter((r) => r.action === action).length;
  process.stdout.write(
    `\n${count('linked')} linked, ${count('would-link')} would link, ` +
      `${count('already-linked')} already linked, ${count('skipped')} skipped\n`,
  );

  if (scope === 'global') {
    const settings = mergeSettings({
      templatePath: path.join(REPO_ROOT, 'settings', 'claude.json'),
      settingsPath: path.join(targetRoot, 'settings.json'),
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
