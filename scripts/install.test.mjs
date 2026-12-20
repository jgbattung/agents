import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { excludeFromGit, install, mergeSettings } from './install.mjs';

function tempDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'install-test-')));
}

// A minimal repository with one agent, one skill, one command, and AGENTS.md.
function fakeRepo() {
  const repo = tempDir();
  fs.mkdirSync(path.join(repo, 'agents'));
  fs.mkdirSync(path.join(repo, 'skills', 'alpha'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'skills', 'not-a-skill'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'commands'));
  fs.writeFileSync(path.join(repo, 'agents', 'builder.md'), 'agent');
  fs.writeFileSync(path.join(repo, 'skills', 'alpha', 'SKILL.md'), 'skill');
  fs.writeFileSync(path.join(repo, 'commands', 'builder.md'), 'command');
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'instructions');
  return repo;
}

test('links each agent, skill, and command individually into the target', () => {
  const repo = fakeRepo();
  const targetRoot = path.join(tempDir(), '.claude');

  install({ repo, targetRoot, scope: 'project' });

  // The containing folders are real directories, so other tools can add
  // their own files there without writing into the repository.
  for (const folder of ['agents', 'skills', 'commands']) {
    assert.equal(fs.lstatSync(path.join(targetRoot, folder)).isSymbolicLink(), false);
  }
  assert.equal(fs.readlinkSync(path.join(targetRoot, 'agents', 'builder.md')), path.join(repo, 'agents', 'builder.md'));
  assert.equal(fs.readlinkSync(path.join(targetRoot, 'skills', 'alpha')), path.join(repo, 'skills', 'alpha'));
  assert.equal(fs.readlinkSync(path.join(targetRoot, 'commands', 'builder.md')), path.join(repo, 'commands', 'builder.md'));
  assert.equal(fs.readFileSync(path.join(targetRoot, 'skills', 'alpha', 'SKILL.md'), 'utf8'), 'skill');
  // A folder without SKILL.md is not a skill, and project scope links no global instructions file.
  assert.deepEqual(fs.readdirSync(path.join(targetRoot, 'skills')), ['alpha']);
  assert.equal(fs.existsSync(path.join(targetRoot, 'CLAUDE.md')), false);
});

test('global scope links AGENTS.md as the instructions file', () => {
  const repo = fakeRepo();
  const targetRoot = path.join(tempDir(), '.claude');

  install({ repo, targetRoot, scope: 'global' });

  assert.equal(fs.readlinkSync(path.join(targetRoot, 'CLAUDE.md')), path.join(repo, 'AGENTS.md'));
});

test('never overwrites an existing path and reports it as skipped', () => {
  const repo = fakeRepo();
  const targetRoot = path.join(tempDir(), '.claude');
  fs.mkdirSync(path.join(targetRoot, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(targetRoot, 'agents', 'builder.md'), 'mine');
  fs.writeFileSync(path.join(targetRoot, 'CLAUDE.md'), 'my instructions');

  const results = install({ repo, targetRoot, scope: 'global' });

  assert.equal(fs.readFileSync(path.join(targetRoot, 'agents', 'builder.md'), 'utf8'), 'mine');
  assert.equal(fs.readFileSync(path.join(targetRoot, 'CLAUDE.md'), 'utf8'), 'my instructions');
  const skipped = results.filter((r) => r.action === 'skipped').map((r) => path.relative(targetRoot, r.dest));
  assert.deepEqual(skipped.sort(), ['CLAUDE.md', path.join('agents', 'builder.md')]);
});

test('refuses to link into a folder that is itself a symlink to somewhere else', () => {
  const repo = fakeRepo();
  const targetRoot = path.join(tempDir(), '.claude');
  const elsewhere = tempDir();
  fs.mkdirSync(targetRoot, { recursive: true });
  fs.symlinkSync(elsewhere, path.join(targetRoot, 'skills'), 'dir');

  const results = install({ repo, targetRoot, scope: 'project' });

  assert.deepEqual(fs.readdirSync(elsewhere), []);
  const skill = results.find((r) => r.dest.endsWith(path.join('skills', 'alpha')));
  assert.equal(skill.action, 'skipped');
});

test('a dry run changes nothing', () => {
  const repo = fakeRepo();
  const parent = tempDir();
  const targetRoot = path.join(parent, '.claude');

  const results = install({ repo, targetRoot, scope: 'global', dryRun: true });

  assert.deepEqual(fs.readdirSync(parent), []);
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.action === 'would-link'));
});

test('running twice reports existing links instead of failing', () => {
  const repo = fakeRepo();
  const targetRoot = path.join(tempDir(), '.claude');

  install({ repo, targetRoot, scope: 'project' });
  const second = install({ repo, targetRoot, scope: 'project' });

  assert.ok(second.every((r) => r.action === 'already-linked'));
});

test('a project install hides its links from git without touching other excludes', () => {
  const repo = fakeRepo();
  const project = tempDir();
  fs.mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(project, '.git', 'info', 'exclude'), '.gsd/');
  const results = install({ repo, targetRoot: path.join(project, '.claude'), scope: 'project' });
  const linked = results.map((r) => r.dest);

  excludeFromGit(project, linked);
  const added = excludeFromGit(project, linked);

  // The second call adds nothing, and the existing line is kept.
  assert.deepEqual(added, []);
  assert.equal(
    fs.readFileSync(path.join(project, '.git', 'info', 'exclude'), 'utf8'),
    '.gsd/\n/.claude/agents/builder.md\n/.claude/skills/alpha\n/.claude/commands/builder.md\n',
  );
});

// The codex provider is driven through the command line, because the settings
// merge and the git exclude are decided there. HOME and USERPROFILE point at a
// temporary folder, so the real home folder is never touched.
const SCRIPT = fileURLToPath(new URL('./install.mjs', import.meta.url));
const REPO = path.resolve(path.dirname(SCRIPT), '..');
const REPO_SKILLS = fs
  .readdirSync(path.join(REPO, 'skills'))
  .filter((name) => fs.existsSync(path.join(REPO, 'skills', name, 'SKILL.md')))
  .sort();

function runInstall(home, args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('codex global install links every skill and AGENTS.md, and nothing else', () => {
  const home = tempDir();

  runInstall(home, ['--provider', 'codex']);

  // No .claude folder: no agents, no commands, no CLAUDE.md, no settings.json.
  assert.deepEqual(fs.readdirSync(home).sort(), ['.agents', '.codex']);
  assert.deepEqual(fs.readdirSync(path.join(home, '.agents')), ['skills']);
  assert.deepEqual(fs.readdirSync(path.join(home, '.agents', 'skills')).sort(), REPO_SKILLS);
  for (const name of REPO_SKILLS) {
    assert.equal(fs.readlinkSync(path.join(home, '.agents', 'skills', name)), path.join(REPO, 'skills', name));
  }
  assert.deepEqual(fs.readdirSync(path.join(home, '.codex')), ['AGENTS.md']);
  assert.equal(fs.readlinkSync(path.join(home, '.codex', 'AGENTS.md')), path.join(REPO, 'AGENTS.md'));
});

test('codex project install links the skills into the project and hides exactly those from git', () => {
  const home = tempDir();
  const project = tempDir();
  fs.mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(project, '.git', 'info', 'exclude'), '.gsd/\n');

  runInstall(home, ['--provider', 'codex', '--project', project]);

  assert.deepEqual(fs.readdirSync(home), []);
  assert.deepEqual(fs.readdirSync(project).sort(), ['.agents', '.git']);
  assert.deepEqual(fs.readdirSync(path.join(project, '.agents', 'skills')).sort(), REPO_SKILLS);
  for (const name of REPO_SKILLS) {
    assert.equal(fs.readlinkSync(path.join(project, '.agents', 'skills', name)), path.join(REPO, 'skills', name));
  }
  assert.equal(
    fs.readFileSync(path.join(project, '.git', 'info', 'exclude'), 'utf8'),
    `.gsd/\n${REPO_SKILLS.map((name) => `/.agents/skills/${name}`).join('\n')}\n`,
  );
});

// A project whose skills folder already holds a link to a skill deleted from the
// repository, and a link to a missing path outside the repository.
function projectWithStaleLink() {
  const project = tempDir();
  const skills = path.join(project, '.agents', 'skills');
  fs.mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
  fs.mkdirSync(skills, { recursive: true });
  fs.symlinkSync(path.join(REPO, 'skills', 'deleted-skill-fixture'), path.join(skills, 'deleted-skill-fixture'), 'dir');
  fs.symlinkSync(path.join(tempDir(), 'gone'), path.join(skills, 'other'), 'dir');
  return { project, skills, stale: path.join(skills, 'deleted-skill-fixture') };
}

const staleLines = (stdout) => stdout.split('\n').filter((line) => /remove(d)?-stale /.test(line));

test('install removes a link into the repository whose target no longer exists, and keeps live links and links elsewhere', () => {
  const { project, skills, stale } = projectWithStaleLink();

  const stdout = runInstall(tempDir(), ['--provider', 'codex', '--project', project]);

  assert.deepEqual(fs.readdirSync(skills).sort(), [...REPO_SKILLS, 'other'].sort());
  assert.deepEqual(staleLines(stdout), [`removed-stale  ${stale}`]);
  assert.match(stdout, /, 1 stale removed\n/);
});

test('an install dry run reports a stale link into the repository without removing it', () => {
  const { project, skills, stale } = projectWithStaleLink();

  const stdout = runInstall(tempDir(), ['--provider', 'codex', '--project', project, '--dry-run']);

  assert.deepEqual(fs.readdirSync(skills).sort(), ['deleted-skill-fixture', 'other']);
  assert.deepEqual(staleLines(stdout), [`would remove-stale ${stale}`]);
  assert.match(stdout, /, 1 stale would be removed\n/);
});

test('install leaves stale links alone in a target folder under a symlinked ancestor', () => {
  const home = tempDir();
  const project = tempDir();
  const elsewhere = tempDir();
  fs.mkdirSync(path.join(project, '.git', 'info'), { recursive: true });
  fs.mkdirSync(path.join(elsewhere, 'skills'));
  const staleTarget = path.join(REPO, 'skills', 'deleted-skill-fixture');
  fs.symlinkSync(staleTarget, path.join(elsewhere, 'skills', 'deleted-skill-fixture'), 'dir');
  fs.symlinkSync(elsewhere, path.join(project, '.agents'), 'dir');

  runInstall(home, ['--provider', 'codex', '--project', project]);

  assert.deepEqual(fs.readdirSync(path.join(elsewhere, 'skills')), ['deleted-skill-fixture']);
  assert.equal(fs.readlinkSync(path.join(elsewhere, 'skills', 'deleted-skill-fixture')), staleTarget);
});

// A small settings template with a nested object, standing in for settings/claude.json.
const TEMPLATE = {
  attribution: { commit: '', pr: '' },
  model: 'opus',
  modelSettings: { 'claude-opus-5': { effortLevel: 'medium' } },
};

function writeTemplate() {
  const templatePath = path.join(tempDir(), 'claude.json');
  fs.writeFileSync(templatePath, JSON.stringify(TEMPLATE));
  return templatePath;
}

test('settings merge creates settings.json with the template when it is absent', () => {
  const templatePath = writeTemplate();
  const settingsPath = path.join(tempDir(), '.claude', 'settings.json');

  const results = mergeSettings({ templatePath, settingsPath });

  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), TEMPLATE);
  assert.deepEqual(results, [
    { key: 'attribution', action: 'set' },
    { key: 'model', action: 'set' },
    { key: 'modelSettings', action: 'set' },
  ]);
});

test('settings merge adds missing settings and keeps every existing key and value', () => {
  const templatePath = writeTemplate();
  const settingsPath = path.join(tempDir(), 'settings.json');
  const hooks = { Stop: [{ hooks: [{ type: 'command', command: 'orca' }] }] };
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ hooks, attribution: { commit: '' }, modelSettings: { other: { effortLevel: 'low' } } }),
  );

  const results = mergeSettings({ templatePath, settingsPath });

  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), {
    hooks,
    attribution: { commit: '', pr: '' },
    modelSettings: { other: { effortLevel: 'low' }, 'claude-opus-5': { effortLevel: 'medium' } },
    model: 'opus',
  });
  assert.deepEqual(results, [
    { key: 'attribution.commit', action: 'already-set' },
    { key: 'attribution.pr', action: 'set' },
    { key: 'model', action: 'set' },
    { key: 'modelSettings.claude-opus-5', action: 'set' },
  ]);
});

test('settings merge keeps a differing existing value and reports it as differs', () => {
  const templatePath = writeTemplate();
  const settingsPath = path.join(tempDir(), 'settings.json');
  const existing = { ...TEMPLATE, model: 'sonnet', modelSettings: { 'claude-opus-5': { effortLevel: 'high' } } };
  fs.writeFileSync(settingsPath, JSON.stringify(existing));

  const results = mergeSettings({ templatePath, settingsPath });

  assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), existing);
  assert.deepEqual(
    results.filter((r) => r.action === 'differs'),
    [
      { key: 'model', action: 'differs', reason: 'kept "sonnet"' },
      { key: 'modelSettings.claude-opus-5.effortLevel', action: 'differs', reason: 'kept "high"' },
    ],
  );
});

test('settings merge leaves a settings.json that is not valid JSON byte-for-byte unchanged', () => {
  const templatePath = writeTemplate();
  const settingsPath = path.join(tempDir(), 'settings.json');
  fs.writeFileSync(settingsPath, '{ "model": "sonnet", // my note\n');

  const results = mergeSettings({ templatePath, settingsPath });

  assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{ "model": "sonnet", // my note\n');
  assert.deepEqual(results, [{ key: '(file)', action: 'skipped', reason: 'not valid JSON; left unchanged' }]);
});

test('a settings dry run writes nothing and reports what it would set', () => {
  const templatePath = writeTemplate();
  const home = tempDir();
  const absentPath = path.join(home, '.claude', 'settings.json');
  const existingPath = path.join(tempDir(), 'settings.json');
  const existingText = JSON.stringify({ model: 'opus' });
  fs.writeFileSync(existingPath, existingText);

  const absent = mergeSettings({ templatePath, settingsPath: absentPath, dryRun: true });
  const partial = mergeSettings({ templatePath, settingsPath: existingPath, dryRun: true });

  assert.deepEqual(fs.readdirSync(home), []);
  assert.equal(fs.readFileSync(existingPath, 'utf8'), existingText);
  assert.deepEqual(absent.map((r) => r.action), ['would-set', 'would-set', 'would-set']);
  assert.deepEqual(partial, [
    { key: 'attribution', action: 'would-set' },
    { key: 'model', action: 'already-set' },
    { key: 'modelSettings', action: 'would-set' },
  ]);
});
