#!/usr/bin/env node
// Mechanical quality gates for a feature branch.
//
// Run from the repository root of the project being checked:
//   node gates.mjs --base <branch> [--test "<cmd>"] [--lint "<cmd>"]
//                  [--protected <path,path>] [--notes <notes.md>] [--json]
//
// Exit code: 0 when no check failed (warnings allowed), 1 when any check
// failed, 2 on a usage error.
//
// Patterns that this file itself would match are assembled from parts, so the
// script can be run against a branch that contains it.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LockUnavailableError, runHeavy } from '../../state-machine/scripts/heavy-run.mjs';

const OUTPUT_TAIL_LINES = 40;

// Skip markers only count in test files, and only on test-framework identifiers
// (`it`, `describe`, ...); `.skip(` on any other object is a normal method call.
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?|e2e)\/|\.(test|spec)\.[^./]+$|(^|\/)test_[^/]+\.py$|_test\.(py|go)$/;
const SKIP_MARKER = new RegExp(
  [
    '(?<![\\w$.])(?:it|test|describe|context|suite|specify)(?:\\.\\w+)*\\.(?:sk' + 'ip|on' + 'ly|to' + 'do)\\b',
    '\\bthis\\.sk' + 'ip\\s*\\(',
    '\\bx(?:it|describe|test)\\s*\\(',
    'pytest\\.sk' + 'ip',
    '@pytest\\.mark\\.sk' + 'ip',
    '@unittest\\.sk' + 'ip',
  ].join('|'),
);

// Debug leftovers are not checked in prose and data files, where the words are ordinary text.
const PROSE_FILE = /\.(md|mdx|txt|rst|xml|html|json|ya?ml|csv|lock)$/i;
const DEBUG_LEFTOVERS = [
  { label: 'console output', pattern: new RegExp('\\bconsole\\.' + 'log\\s*\\('), allowedInScripts: true },
  { label: 'debugger statement', pattern: new RegExp('^\\s*debug' + 'ger\\s*;?\\s*$') },
  { label: 'unresolved marker', pattern: new RegExp('\\b(?:TO' + 'DO|FIX' + 'ME)\\b') },
];

// How `package.json` scripts are read to find the files they run directly. Any doubt
// leaves a file flagged: a false positive is visible and a `#!` line settles it, while
// a wrong exemption hides a real leftover. Comments and escaped characters are
// recognized, so that text the shell does not run is never read as a command. A word is
// matched as a whole, so a `#` inside it, also after an escaped character, starts no comment.
// A redirection and its destination are not words of the command.
const SHELL_TOKEN =
  /(?<skipped>#[^\n]*|\\\n)|(?<unread>\(|\d*<<|&>)|(?<redirect>\d*(?:[<>]&|>[>|]|<>|[<>]))|(?:"(?:\\[^]|[^"\\])*"|'[^']*'|\\[^]|[^\s;|&()<>"'\\])+|&&|\|\||[;|&\r\n]|[^\S\r\n]+|./g;
const WORD_PART = /"((?:\\[^]|[^"\\])*)"|'([^']*)'|\\([^])|[$`*?[{~]/g;
// Stands for text that only the shell knows (a variable, a file pattern). No path contains it.
const UNKNOWN = '\0';
const COMMAND_SEPARATOR = /^(?:&&|\|\||[;|&\r\n])$/;
// Syntax inside a word whose text can hold commands or spaces: a substitution, `${A:-b c}`, `$'a'`.
// Escaped and single-quoted text is literal, and `$'` is ordinary text inside double quotes.
const UNREAD_WORD =
  /^(?:\\[^]|'[^']*'|"(?:\\[^]|[^"\\])*"|[^\\'"])*?(?:\$'|(?:"(?:\\[^]|[^"\\])*?)?(?:`|\$\(|\$\{(?!\w+\})))/;
// A command name that leaves the folder of the next commands alone. Shell syntax (`!`, `{`)
// and unknown text do not match, nor do the words that can run another command in the same shell.
const PLAIN_COMMAND = /^[\w./@:+-]+$/;
const SHELL_COMMANDS = new Set(
  '. source cd pushd popd eval command builtin exec exit trap alias time if while until for case select function'.split(' '),
);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
const NPX_OPTIONS = new Set(['-y', '--yes', '--no-install']);
const RUNNERS = new Set(['node', 'tsx', 'ts-node']);
const NO_TARGET_OPTIONS = new Set(
  '-e --eval -p --print -c --check --test --run --build-sea --cwd --dir'.split(' '),
);
const VALUE_OPTIONS = new Set(
  (
    '-r --require --import --loader --experimental-loader -C --conditions --env-file --env-file-if-exists ' +
    '--title --disable-warning --unhandled-rejections --watch-path --tsconfig -P --project -O --compiler-options'
  ).split(' '),
);
const FLAG_OPTIONS = new Set(
  (
    '--watch --inspect --inspect-brk --enable-source-maps --no-warnings --trace-warnings --trace-deprecation ' +
    '--no-deprecation --expose-gc --preserve-symlinks --experimental-strip-types --experimental-transform-types ' +
    '--no-cache -T --transpile-only --esm --files --swc'
  ).split(' '),
);

// Rule Zero of the git-standards skill.
const ATTRIBUTION = [
  /co-authored-by:.*\b(claude|anthropic|copilot|openai|chatgpt|gpt|gemini|cursor|codex|ai)\b/i,
  /generated (with|by) .*(claude|copilot|chatgpt|gpt|gemini|cursor|codex|\bai\b)/i,
  /claude-session/i,
  /claude\.ai\/code\/session_/i,
  /\bai-assisted\b/i,
  /written by ai\b/i,
];

const PROTECTED_DEFAULTS = [
  /^\.github\/workflows\//,
  /(^|\/)Dockerfile[^/]*$/,
  /(^|\/)docker-compose[^/]*\.ya?ml$/,
  /(^|\/)(package|package-lock)\.json$/,
  /(^|\/)(yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/,
  /(^|\/)(pyproject\.toml|poetry\.lock|Pipfile|Pipfile\.lock|requirements[^/]*\.txt)$/,
  /(^|\/)(Cargo\.(toml|lock)|go\.(mod|sum)|Gemfile|Gemfile\.lock)$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vite|webpack|rollup|babel|eslint|prettier)\.config\.[^/]+$/,
  /(^|\/)\.(eslintrc|prettierrc|babelrc)[^/]*$/,
];

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** A file's content at HEAD, or an empty string when it cannot be read. */
function readAtHead(file, cwd) {
  try {
    return execFileSync('git', ['show', `HEAD:${file}`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

/** Part of a word as the shell passes it on: quotes and escapes resolved, expansions as UNKNOWN. */
function shellText(text) {
  return text.replace(WORD_PART, (part, double, single, escaped) => {
    if (double !== undefined) {
      return double.replace(/\\([$`"\\\n])|[$`]/g, (_, char) => char?.replace('\n', '') ?? UNKNOWN);
    }
    return single ?? escaped?.replace('\n', '') ?? UNKNOWN;
  });
}

/**
 * The commands of a script line, each as its words as the shell passes them on. Reading stops at
 * syntax this does not parse (a substitution, a subshell, a here-document).
 */
function splitCommands(script) {
  const commands = [[]];
  let word = null;
  let redirected = false;
  const endWord = () => {
    if (word === null) return;
    if (!redirected) commands.at(-1).push(word);
    word = null;
    redirected = false;
  };
  for (const { 0: token, groups } of script.matchAll(SHELL_TOKEN)) {
    if (groups.skipped) continue;
    if (groups.unread) break;
    if (groups.redirect) {
      endWord();
      redirected = true;
    } else if (COMMAND_SEPARATOR.test(token)) {
      endWord();
      commands.push([]);
    } else if (/^\s+$/.test(token)) {
      endWord();
    } else {
      word = (word ?? '') + shellText(token);
      if (UNREAD_WORD.test(token)) break;
    }
  }
  endWord();
  return commands;
}

/** The runner of a command and the word naming the file it runs, or null. */
function runnerTarget(words) {
  let i = 0;
  for (;;) {
    if (ASSIGNMENT.test(words[i] ?? '') || words[i] === 'cross-env') i += 1;
    else if (words[i] === 'npx') {
      i += 1;
      while (NPX_OPTIONS.has(words[i])) i += 1;
      if (words[i] === '--') i += 1;
    } else break;
  }
  const runner = words[i];
  if (!RUNNERS.has(runner)) return null;
  i += 1;
  if (runner === 'tsx' && words[i] === 'watch') i += 1;
  for (; words[i]?.startsWith('-') && words[i] !== '--'; i += 1) {
    const option = words[i];
    if (NO_TARGET_OPTIONS.has(option.split('=')[0])) return null;
    if (VALUE_OPTIONS.has(option)) i += 1;
    else if (!FLAG_OPTIONS.has(option) && !/^--[^=]+=/.test(option)) return null;
  }
  // The word after the end-of-options delimiter names the file, whatever it looks like.
  if (words[i] === '--') i += 1;
  const word = words[i];
  // `node inspect` starts the debugger, also after the delimiter.
  if (word === undefined || (runner === 'node' && word === 'inspect')) return null;
  // An unknown part can be empty, or several words, and so change which word is the target.
  const command = words.findIndex((part) => !ASSIGNMENT.test(part));
  if (words.slice(command, i + 1).some((part) => part.includes(UNKNOWN))) return null;
  return { runner, target: path.posix.normalize(word) };
}

/** The one file at HEAD that the runner runs for this target, or null. */
function resolveTarget({ runner, target }, files) {
  const extension = path.posix.extname(target);
  if (runner === 'node') {
    if (files.has(target)) return target;
    return !extension && files.has(`${target}.js`) ? `${target}.js` : null;
  }
  // Which sibling tsx or ts-node picks depends on the TypeScript configuration.
  if (!extension) {
    const found = ['', '.js', '.jsx', '.ts', '.tsx', '.json', '.node']
      .map((suffix) => `${target}${suffix}`)
      .filter((file) => files.has(file));
    return found.length === 1 ? found[0] : null;
  }
  if (runner === 'tsx' && /^\.(js|jsx|mjs|cjs)$/.test(extension)) {
    const stem = target.slice(0, -extension.length);
    if (['.ts', '.tsx', '.mts', '.cts'].some((suffix) => files.has(`${stem}${suffix}`))) return null;
  }
  return files.has(target) ? target : null;
}

/** The repository paths that the `scripts` of this `package.json` text run directly. */
function directRunTargets(packageJson, files) {
  let scripts;
  try {
    ({ scripts } = JSON.parse(packageJson));
  } catch {
    return new Set();
  }
  const targets = new Set();
  for (const script of Object.values(scripts ?? {})) {
    if (typeof script !== 'string') continue;
    for (const words of splitCommands(script)) {
      // After any other command, paths may not be relative to the root.
      const name = words.find((word) => !ASSIGNMENT.test(word));
      if (name !== undefined && (!PLAIN_COMMAND.test(name) || SHELL_COMMANDS.has(name))) break;
      const run = runnerTarget(words);
      const file = run && resolveTarget(run, files);
      if (file) targets.add(file);
    }
  }
  return targets;
}

/** Returns a test for whether a file at HEAD is a command-line script. */
function commandLineScripts(cwd) {
  const files = new Set(git(['ls-tree', '-r', '-z', '--name-only', 'HEAD'], cwd).split('\0'));
  const targets = directRunTargets(readAtHead('package.json', cwd), files);
  const known = new Map();
  return (file) => {
    if (!known.has(file)) known.set(file, targets.has(file) || readAtHead(file, cwd).startsWith('#!'));
    return known.get(file);
  };
}

function refExists(ref, cwd) {
  try {
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

/**
 * The ref the branch is compared with: origin/<base> when it exists, else the
 * local base, which goes stale when PRs merge on the remote. The fetch is best
 * effort (offline is fine) and names its destination, because a fetch by branch
 * name can leave origin/<base> stale.
 */
function resolveBaseRef(base, cwd) {
  try {
    execFileSync('git', ['fetch', '--quiet', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], {
      cwd,
      stdio: 'ignore',
    });
  } catch {
    /* offline, no access or no origin: use what is already here */
  }
  return refExists(`origin/${base}`, cwd) ? `origin/${base}` : base;
}

const C_ESCAPES = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

// The repository path of a `+++ ` header. Git ends a path that contains a space with a
// tab, and writes an unusual one (non-ASCII, a quote) in quotes with C-style escapes.
function headerPath(header) {
  let name = header.replace(/\t$/, '');
  if (name.startsWith('"')) {
    const parts = name.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|[^\\]+/g);
    name = Buffer.concat(
      Array.from(parts, ([plain, octal, escaped]) => {
        if (octal) return Buffer.from([parseInt(octal, 8)]);
        return Buffer.from(escaped ? (C_ESCAPES[escaped] ?? escaped) : plain);
      }),
    ).toString('utf8');
  }
  return name.replace(/^b\//, '');
}

/** Lines the branch added, as { file, line, text }, from a zero-context diff. */
export function parseAddedLines(diff) {
  const added = [];
  let file = null;
  let line = 0;
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++ ')) {
      file = raw === '+++ /dev/null' ? null : headerPath(raw.slice(4));
    } else if (raw.startsWith('@@')) {
      const match = /\+(\d+)/.exec(raw);
      line = match ? Number(match[1]) : 0;
    } else if (raw.startsWith('+') && file) {
      added.push({ file, line, text: raw.slice(1) });
      line += 1;
    }
  }
  return added;
}

const outputTail = (output) => output.trimEnd().split('\n').slice(-OUTPUT_TAIL_LINES).join('\n');

function runCommand(command, cwd) {
  const result = spawnSync(command, { cwd, shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, tail: outputTail(`${result.stdout || ''}${result.stderr || ''}`) };
}

/**
 * Runs every gate and returns { passed, failures, warnings }. The test command
 * runs under the heavy test lock; `lock` hands port, log, now, sleep and
 * captureLimit to runHeavy, for tests.
 */
export async function runGates({ cwd = process.cwd(), base, test, lint, protectedPaths = [], lock = {} }) {
  const failures = [];
  const warnings = [];

  if (test && test !== 'none') {
    try {
      const { exitCode, output } = await runHeavy({ ...lock, command: test, cwd, capture: true });
      if (exitCode !== 0) {
        failures.push({
          check: 'test',
          title: 'Test command failed',
          severity: 'blocker',
          route: 'architect',
          where: 'n/a',
          detail: `\`${test}\` exited non-zero. Last output:\n${outputTail(output)}`,
        });
      }
    } catch (error) {
      if (!(error instanceof LockUnavailableError)) throw error;
      failures.push({
        check: 'test-lock',
        title: 'Test command did not run: the heavy test lock could not be taken',
        severity: 'blocker',
        route: 'user',
        where: 'n/a',
        detail: `${error.message} This is no test result. Free the port, then answer "Try again".`,
      });
    }
  }

  if (lint && lint !== 'none') {
    const result = runCommand(lint, cwd);
    if (!result.ok) {
      failures.push({
        check: 'lint',
        title: 'Lint command failed',
        severity: 'important',
        route: 'direct',
        where: 'n/a',
        detail: `\`${lint}\` exited non-zero. Last output:\n${result.tail}`,
      });
    }
  }

  // Compare from the merge base, so only what this branch added counts, even when the base has moved ahead.
  // Plumbing and fixed options, so the user's Git configuration does not change the result.
  const mergeBase = git(['merge-base', base, 'HEAD'], cwd).trim();
  const diff = git(['-c', 'core.quotePath=true', 'diff-tree', '-p', '--unified=0', '--find-renames', '-l1000',
    '--diff-algorithm=myers', '--indent-heuristic', '--no-ext-diff', '--no-textconv', mergeBase, 'HEAD'], cwd);
  const added = parseAddedLines(diff);
  const isCommandLineScript = commandLineScripts(cwd);
  for (const { file, line, text } of added) {
    if (TEST_FILE.test(file) && SKIP_MARKER.test(text)) {
      failures.push({
        check: 'skip-marker',
        title: `Skip marker introduced in ${file}`,
        severity: 'important',
        route: 'qa',
        where: `${file}:${line}`,
        file,
        text: text.trim(),
        detail: `This branch added a skipped, focused, or pending test: \`${text.trim()}\``,
      });
    }
    if (!PROSE_FILE.test(file)) {
      for (const { label, pattern, allowedInScripts } of DEBUG_LEFTOVERS) {
        if (pattern.test(text) && !(allowedInScripts && isCommandLineScript(file))) {
          failures.push({
            check: 'debug-leftover',
            title: `Debug leftover (${label}) in ${file}`,
            severity: 'blocker',
            route: 'direct',
            where: `${file}:${line}`,
            file,
            text: text.trim(),
            detail: `This branch added: \`${text.trim()}\``,
          });
        }
      }
    }
  }

  const commits = git(['log', `${base}..HEAD`, '--format=%H%x1f%B%x1e'], cwd)
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of commits) {
    const [hash, message = ''] = entry.split('\x1f');
    const offending = message.split('\n').find((messageLine) => ATTRIBUTION.some((p) => p.test(messageLine)));
    if (offending) {
      failures.push({
        check: 'ai-attribution',
        title: `AI attribution in commit ${hash.slice(0, 7)}`,
        severity: 'blocker',
        route: 'user',
        where: `commit ${hash}`,
        detail: `Commit message line: \`${offending.trim()}\`. The history must be rewritten by the user.`,
      });
    }
  }

  const changed = git(['diff', '--name-only', `${base}...HEAD`], cwd).split('\n').filter(Boolean);
  const extra = protectedPaths.map((p) => p.replace(/\/+$/, ''));
  for (const file of changed) {
    const isProtected =
      PROTECTED_DEFAULTS.some((p) => p.test(file)) || extra.some((p) => file === p || file.startsWith(`${p}/`));
    if (isProtected) {
      warnings.push({ check: 'protected-file', where: file, detail: `Sensitive file changed: ${file}` });
    }
  }

  const behind = Number(git(['rev-list', '--count', `HEAD..${base}`], cwd).trim());
  if (behind > 0) {
    warnings.push({
      check: 'branch-freshness',
      where: base,
      detail: `${base} is ${behind} commit(s) ahead of this branch. A rebase may be needed.`,
    });
  }

  return { passed: failures.length === 0, failures, warnings };
}

function formatFinding(number, failure) {
  return [
    `### F${number} - ${failure.title}`,
    '- source: gates',
    `- severity: ${failure.severity}`,
    `- route: ${failure.route}`,
    `- where: ${failure.where}`,
    `- proof: gate check ${failure.check}`,
    '- status: open',
    `- detail: ${failure.detail.replace(/\n/g, '\n  ')}`,
  ].join('\n');
}

/**
 * Appends failures to the `## Findings` section of the notes file, after
 * classifying each against the findings already there. Location-keyed checks
 * (skip-marker, debug-leftover: file + added-line text; ai-attribution: commit)
 * are matched whatever the finding's status:
 *   accepted by user             -> honored: nothing is written
 *   open or planned              -> already recorded: nothing is written
 *   resolved (fixed or answered) -> escalated: written once with route user
 * test, test-lock and lint failures only match open or planned findings.
 * Returns { written, honored }: the finding numbers written, and the honored
 * failures as { failure, number, title }.
 */
export function appendFindings(notesPath, failures) {
  let text = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : '';
  if (!/^## Findings\s*$/m.test(text)) {
    text = `${text.trimEnd()}${text.trim() ? '\n\n' : ''}## Findings\n`;
  }

  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^## Findings\s*$/.test(l));
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end === -1) end = lines.length;

  const entries = lines
    .slice(start, end)
    .join('\n')
    .split(/^(?=### F\d+ - )/m)
    .map((block) => {
      const head = /^### F(\d+) - (.*)$/m.exec(block);
      if (!head) return null;
      return {
        number: Number(head[1]),
        title: head[2].trim(),
        status: (/^- status: (.*)$/m.exec(block) || [])[1]?.trim() ?? '',
        where: (/^- where: (.*)$/m.exec(block) || [])[1]?.trim() ?? '',
        block,
      };
    })
    .filter(Boolean);

  const locationKeyed = new Set(['skip-marker', 'debug-leftover', 'ai-attribution']);
  const matches = (entry, failure) => {
    if (!entry.block.includes(`- proof: gate check ${failure.check}\n`)) return false;
    if (failure.check === 'skip-marker' || failure.check === 'debug-leftover') {
      return entry.where.replace(/:\d+$/, '') === failure.file && entry.block.includes('`' + failure.text + '`');
    }
    return entry.where === failure.where;
  };
  const isLive = (entry) => entry.status === 'open' || /^planned\b/.test(entry.status);

  let next = Math.max(0, ...[...text.matchAll(/^### F(\d+) - /gm)].map((m) => Number(m[1]))) + 1;
  const written = [];
  const honored = [];
  const blocks = [];
  for (const failure of failures) {
    const found = entries.filter((entry) => matches(entry, failure));
    if (locationKeyed.has(failure.check)) {
      const accepted = found.find((entry) => entry.status === 'accepted by user');
      if (accepted) {
        honored.push({ failure, number: accepted.number, title: accepted.title });
        continue;
      }
    }
    if (found.some(isLive)) continue;
    if (locationKeyed.has(failure.check)) {
      const resolved = found.filter((entry) => /^resolved\b/.test(entry.status)).pop();
      if (resolved) {
        failure.route = 'user';
        failure.detail = `Repeats F${resolved.number} (${resolved.status}). ${failure.detail}`;
      }
    }
    blocks.push(formatFinding(next, failure));
    written.push(next);
    next += 1;
  }
  if (blocks.length === 0) return { written, honored };

  const section = lines.slice(start, end).join('\n').trimEnd();
  const rest = lines.slice(end).join('\n');
  const updated = [
    lines.slice(0, start).join('\n'),
    `${section}\n\n${blocks.join('\n\n')}\n`,
    rest ? `\n${rest}` : '',
  ].join(start > 0 ? '\n' : '');
  fs.writeFileSync(notesPath, updated.endsWith('\n') ? updated : `${updated}\n`);
  return { written, honored };
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        base: { type: 'string' },
        test: { type: 'string' },
        lint: { type: 'string' },
        protected: { type: 'string' },
        notes: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  if (!values.base) {
    process.stderr.write('Missing --base <branch>.\n');
    return 2;
  }
  const cwd = process.cwd();
  const base = resolveBaseRef(values.base, cwd);
  if (!refExists(base, cwd)) {
    process.stderr.write(`Base branch "${values.base}" does not exist in this repository.\n`);
    return 2;
  }

  const gateResult = await runGates({
    cwd,
    base,
    test: values.test,
    lint: values.lint,
    protectedPaths: values.protected ? values.protected.split(',').map((p) => p.trim()).filter(Boolean) : [],
  });
  const { written: findings, honored } = values.notes
    ? appendFindings(path.resolve(values.notes), gateResult.failures)
    : { written: [], honored: [] };
  const honoredFailures = new Set(honored.map((h) => h.failure));
  const failures = gateResult.failures.filter((f) => !honoredFailures.has(f));
  const warnings = [
    ...gateResult.warnings,
    ...honored.map(({ failure, number, title }) => ({
      check: failure.check,
      where: failure.where,
      detail: `Accepted by user (F${number}): ${title}`,
    })),
  ];
  const result = { passed: failures.length === 0, failures, warnings };

  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ...result, findings }, null, 2)}\n`);
  } else {
    const out = [`Gates: ${result.passed ? 'PASSED' : 'FAILED'}`];
    for (const f of result.failures) out.push(`  FAIL  [${f.check}] ${f.where} - ${f.title} (route: ${f.route})`);
    for (const w of result.warnings) out.push(`  WARN  [${w.check}] ${w.detail}`);
    if (values.notes) out.push(`  ${findings.length} finding(s) written to ${values.notes}`);
    process.stdout.write(`${out.join('\n')}\n`);
  }
  return result.passed ? 0 : 1;
}

// Compare real paths: when the script is reached through a symlink (an installed
// skill folder), argv[1] is the link while import.meta.url is the target.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await main();
}
