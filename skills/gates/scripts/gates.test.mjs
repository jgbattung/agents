import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { appendFindings, runGates } from './gates.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gates.mjs');

// Fixture text is assembled from parts so the gates do not flag this file
// when they run against a branch that contains it.
const SKIPPED_TEST = "it.sk" + "ip('adds numbers', () => {});";
const CONSOLE_CALL = 'console.' + "log('debugging');";
const MARKER_COMMENT = '// TO' + 'DO: remove this';
const DEBUGGER_STATEMENT = 'debug' + 'ger;';
const ATTRIBUTION_TRAILER = 'Co-Authored-' + 'By: Claude <noreply@example.com>';

// An empty file, not os.devNull: Git for Windows cannot read `\\.\nul` as a config file.
const EMPTY_CONFIG = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gates-config-')), 'empty');
fs.writeFileSync(EMPTY_CONFIG, '');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
  GIT_CONFIG_SYSTEM: EMPTY_CONFIG,
  // Any free port: these runs never wait for a real heavy job on this machine.
  HEAVY_RUN_PORT: '0',
};

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' });
}

function write(cwd, file, content) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), content);
}

function commit(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
}

// A repository with one commit on `main` and a checked-out `feature` branch.
function repo(baseFiles = { 'src/app.js': 'export const one = 1;\n' }) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gates-test-')));
  git(cwd, 'init', '-q', '-b', 'main');
  for (const [file, content] of Object.entries(baseFiles)) write(cwd, file, content);
  commit(cwd, 'chore: base');
  git(cwd, 'checkout', '-q', '-b', 'feature');
  return cwd;
}

function gates(cwd, ...args) {
  const result = spawnSync(process.execPath, [SCRIPT, '--base', 'main', '--json', ...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  });
  return { status: result.status, ...JSON.parse(result.stdout) };
}

function checks(result) {
  return result.failures.map((f) => f.check);
}

test('runs its checks when called through a symlinked skill folder', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', `${CONSOLE_CALL}\n`);
  commit(cwd, 'feat: add output');
  // The installed layout: the skill folder is a symlink, and the script is called through it.
  const installed = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gates-link-'))), 'gates');
  fs.symlinkSync(path.dirname(path.dirname(SCRIPT)), installed, 'dir');

  const result = spawnSync(process.execPath, [path.join(installed, 'scripts', 'gates.mjs'), '--base', 'main'], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  });

  assert.equal(result.status, 1);
  assert.match(result.stdout, /^Gates: FAILED/);
});

test('passes with exit 0 when the commands succeed and the branch is clean', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', 'export const one = 1;\nexport const two = 2;\n');
  commit(cwd, 'feat: add two');

  const result = gates(cwd, '--test', 'exit 0', '--lint', 'exit 0');

  assert.equal(result.status, 0);
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
});

test('exits 1 and names the check when the test or lint command fails', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', 'export const one = 2;\n');
  commit(cwd, 'feat: change one');

  // Node, not `echo ...; exit 3`, so the command means the same in sh and cmd.exe.
  const failingTest = `node -e "process.stdout.write('1 failing'); process.exit(3)"`;
  const result = gates(cwd, '--test', failingTest, '--lint', 'exit 1');

  assert.equal(result.status, 1);
  assert.deepEqual(checks(result), ['test', 'lint']);
  assert.match(result.failures[0].detail, /1 failing/);
  assert.equal(result.failures[0].route, 'architect');
  assert.equal(result.failures[1].route, 'direct');
});

test('flags a skip marker and a debug leftover only on lines the branch added', () => {
  const cwd = repo({
    // Present before the branch: must not be flagged.
    'src/app.test.js': `${SKIPPED_TEST}\n`,
    'src/app.js': `${CONSOLE_CALL}\n`,
  });
  write(cwd, 'src/app.test.js', `${SKIPPED_TEST}\nit('works', () => {});\n${SKIPPED_TEST}\n`);
  write(cwd, 'src/app.js', `${CONSOLE_CALL}\nexport const two = 2;\n${CONSOLE_CALL}\n${MARKER_COMMENT}\n`);
  commit(cwd, 'feat: add two');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where} ${f.route}`).sort(),
    ['debug-leftover src/app.js:3 direct', 'debug-leftover src/app.js:4 direct', 'skip-marker src/app.test.js:3 qa'],
  );
});

test('does not treat a skip method in source code or debug words in prose as hits', () => {
  const cwd = repo();
  write(cwd, 'src/stream.js', 'reader.sk' + 'ip(4);\n');
  write(cwd, 'docs/guide.md', `Remove every ${CONSOLE_CALL} and ${MARKER_COMMENT}\n`);
  commit(cwd, 'feat: add stream');

  const result = gates(cwd);

  assert.equal(result.status, 0);
  assert.deepEqual(result.failures, []);
});

test('allows console output only in files that are run as command-line scripts', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        build: 'node --enable-source-maps scripts/build.mjs && vite build',
        seed: 'cross-env NODE_ENV=dev tsx watch ./scripts/seed.ts',
        sync: 'npx ts-node scripts/sync.ts',
        // Node runs run.js here: setup.js is only loaded, and run.ts is never tried.
        run: 'node -r ./scripts/setup.js scripts/run',
        // Which sibling tsx runs depends on the TypeScript configuration.
        pair: 'tsx scripts/pair',
        // The word after an unknown option may be its value.
        guess: 'node --unknown-option src/option.js scripts/guess.js',
        check: 'node --test scripts/check.test.mjs',
        lint: 'eslint scripts/lint.js',
        nested: 'cd sub && node scripts/nested.js',
      },
    }),
  });
  const output = `${CONSOLE_CALL}\n`;
  write(cwd, 'scripts/build.mjs', `import '../src/lib.js';\n${output}`);
  write(cwd, 'tools/shebang.mjs', `#!/usr/bin/env node\n${output}`);
  write(cwd, 'tools/late-shebang.mjs', `${output}#!/usr/bin/env node\n`);
  for (const file of [
    'scripts/seed.ts',
    'scripts/sync.ts',
    'scripts/run.js',
    'scripts/run.ts',
    'scripts/setup.js',
    'scripts/pair.js',
    'scripts/pair.ts',
    'scripts/guess.js',
    'scripts/check.test.mjs',
    'scripts/lint.js',
    'scripts/nested.js',
    'src/lib.js',
    'src/option.js',
  ]) {
    write(cwd, file, output);
  }
  commit(cwd, 'feat: add scripts');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover scripts/check.test.mjs:1',
      'debug-leftover scripts/guess.js:1',
      'debug-leftover scripts/lint.js:1',
      'debug-leftover scripts/nested.js:1',
      'debug-leftover scripts/pair.js:1',
      'debug-leftover scripts/pair.ts:1',
      'debug-leftover scripts/run.ts:1',
      'debug-leftover scripts/setup.js:1',
      'debug-leftover src/lib.js:1',
      'debug-leftover src/option.js:1',
      'debug-leftover tools/late-shebang.mjs:1',
    ],
  );
});

test('in a command-line script, allows console output but still flags debugger statements and unresolved markers', () => {
  const cwd = repo({ 'package.json': JSON.stringify({ scripts: { build: 'node scripts/build.mjs' } }) });
  const body = `${CONSOLE_CALL}\n${DEBUGGER_STATEMENT}\n${MARKER_COMMENT}\n`;
  write(cwd, 'scripts/build.mjs', body);
  write(cwd, 'tools/shebang.mjs', `#!/usr/bin/env node\n${body}`);
  commit(cwd, 'feat: add scripts');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.where} ${f.title}`),
    [
      'scripts/build.mjs:2 Debug leftover (debugger statement) in scripts/build.mjs',
      'scripts/build.mjs:3 Debug leftover (unresolved marker) in scripts/build.mjs',
      'tools/shebang.mjs:3 Debug leftover (debugger statement) in tools/shebang.mjs',
      'tools/shebang.mjs:4 Debug leftover (unresolved marker) in tools/shebang.mjs',
    ],
  );
});

test('judges a file by its real path when the name contains a space or a non-ASCII character', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: { build: 'node "scripts/build tools.js"', menu: "tsx 'scripts/café.ts'" },
    }),
  });
  const output = `${CONSOLE_CALL}\n`;
  for (const file of ['scripts/build tools.js', 'scripts/café.ts']) write(cwd, file, output);
  for (const file of ['tools/she bang.mjs', 'tools/ñ.mjs']) write(cwd, file, `#!/usr/bin/env node\n${output}`);
  for (const file of ['docs/my guide.md', 'docs/résumé.md']) write(cwd, file, output);
  for (const file of ['src/plain lib.js', 'src/né.js']) write(cwd, file, output);
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    ['debug-leftover src/né.js:1', 'debug-leftover src/plain lib.js:1'],
  );
});

test('reports the same failures at the same lines whatever the Git diff configuration is', () => {
  const cwd = repo({
    'package.json': JSON.stringify({ scripts: { build: 'node "build tools.js"' } }),
    'src/app.js': 'a\nb\nc\nd\ne\nf\n',
  });
  const output = `${CONSOLE_CALL}\n`;
  write(cwd, 'build tools.js', output);
  // Without a prefix in the diff, this path reads like the one above with Git's `b/`.
  write(cwd, 'b/build tools.js', output);
  // Two hunks, close enough for extra context to join them.
  write(cwd, 'src/app.js', `a\nX\nb\nc\n${output}d\ne\nf\n`);
  commit(cwd, 'feat: add files');
  // Selects the `upper` driver, which does nothing until its textconv is configured.
  write(cwd, '.git/info/attributes', '*.js diff=upper\n');

  for (const [key, value] of [
    ['diff.noprefix', 'true'],
    ['diff.dstPrefix', 'other/'],
    ['diff.interHunkContext', '5'],
    ['diff.external', 'echo'],
    ['diff.upper.textconv', 'tr a-z A-Z <'],
  ]) {
    git(cwd, 'config', key, value);
    const result = gates(cwd);
    git(cwd, 'config', '--unset', key);

    assert.equal(result.status, 1, key);
    assert.deepEqual(
      result.failures.map((f) => `${f.check} ${f.where}`).sort(),
      ['debug-leftover b/build tools.js:1', 'debug-leftover src/app.js:5'],
      key,
    );
  }
});

test('after a rename, flags only new leftovers whatever the Git rename settings are', () => {
  const output = `${CONSOLE_CALL}\n`;
  // Twelve lines that differ per file, so Git pairs each file only with its own new name.
  const body = (name) => Array.from({ length: 12 }, (_, i) => `export const ${name}${i} = '${name} ${i}';\n`).join('');
  const cwd = repo({
    'old/moved.js': body('moved') + output,
    'old/first.js': body('first') + output,
    'old/second.js': body('second') + output,
    'src/original.js': body('original') + output,
  });
  git(cwd, 'mv', 'old/moved.js', 'moved-away.js');
  // Two renames with an edit, so a rename limit of 1 is too low to pair them.
  git(cwd, 'mv', 'old/first.js', 'first-edited.js');
  git(cwd, 'mv', 'old/second.js', 'second-edited.js');
  for (const name of ['first', 'second']) write(cwd, `${name}-edited.js`, body(name) + output + output);
  // A copy is not a move. Git finds it as a copy only when the original changes too.
  write(cwd, 'src/copy.js', body('original') + output);
  write(cwd, 'src/original.js', `${body('original')}${output}export const more = 1;\n`);
  commit(cwd, 'refactor: move files');

  for (const [key, value] of [
    ['diff.renames', 'true'],
    ['diff.renames', 'false'],
    ['diff.renames', 'copies'],
    ['diff.renameLimit', '1'],
  ]) {
    git(cwd, 'config', key, value);
    const result = gates(cwd);
    git(cwd, 'config', '--unset', key);

    assert.equal(result.status, 1, `${key}=${value}`);
    assert.deepEqual(
      result.failures.map((f) => `${f.check} ${f.where}`).sort(),
      [
        'debug-leftover first-edited.js:14',
        'debug-leftover second-edited.js:14',
        'debug-leftover src/copy.js:13',
      ],
      `${key}=${value}`,
    );
  }
});

test('does not exempt a file named only in script text that the shell does not run', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        comment: 'node run/first.js # && node src/comment.js',
        // A comment ends with its line, and a quote in it opens nothing.
        nextLine: "eslint . # it's done\nnode run/next-line.js",
        quotedHash: 'eslint "#" && node run/quoted-hash.js',
        innerHash: 'eslint a#b && node run/inner-hash.js',
        quotedSeparator: 'eslint "; node src/quoted-separator.js "',
        escapedSeparator: 'eslint \\; node src/escaped-separator.js',
        escapedLineEnd: 'eslint \\\nnode src/escaped-line-end.js',
        // The quote after an escaped backslash opens a quoted part.
        escapedBackslash: 'eslint \\\\" ; node src/escaped-backslash.js "',
        quotedLineEnd: 'eslint "a\\\n; node src/quoted-line-end.js "',
      },
    }),
  });
  for (const file of [
    'run/first.js',
    'run/next-line.js',
    'run/quoted-hash.js',
    'run/inner-hash.js',
    'src/comment.js',
    'src/quoted-separator.js',
    'src/escaped-separator.js',
    'src/escaped-line-end.js',
    'src/escaped-backslash.js',
    'src/quoted-line-end.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover src/comment.js:1',
      'debug-leftover src/escaped-backslash.js:1',
      'debug-leftover src/escaped-line-end.js:1',
      'debug-leftover src/escaped-separator.js:1',
      'debug-leftover src/quoted-line-end.js:1',
      'debug-leftover src/quoted-separator.js:1',
    ],
  );
});

test('does not read a hash after an escaped character in the same word as a comment', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        escapedSpace: 'echo release\\ #1 && node run/escaped-space.js',
        escapedParenthesis: 'echo \\(#1 && node run/escaped-parenthesis.js',
        continuedWord: 'echo a\\\n#b && node run/continued-word.js',
        // The quote after the hash opens a quoted part, which the shell only prints.
        quotedText: 'echo release\\ #1 "\nnode src/quoted-text.js\n"',
        // White space after an escaped backslash ends the word, so this is a comment.
        comment: 'echo a\\\\ # && node src/comment.js',
      },
    }),
  });
  for (const file of [
    'run/escaped-space.js',
    'run/escaped-parenthesis.js',
    'run/continued-word.js',
    'src/quoted-text.js',
    'src/comment.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    ['debug-leftover src/comment.js:1', 'debug-leftover src/quoted-text.js:1'],
  );
});

test('reads a file path in a script as the shell passes it to the runner', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        escapedHash: 'node run/build\\#1.js',
        escapedSpace: 'node run/my\\ tool.js',
        // The shell drops this backslash and keeps the next one. Neither separates folders.
        escapedLetter: 'node src/x\\c.js',
        quotedBackslash: 'node "src/a\\b.js"',
        variable: 'node src/app$N.js',
        quotedVariable: 'node "src/$M.js"',
        literalDollar: "node 'run/$N.js'",
        escapedDollar: 'node "run/\\$M.js"',
        pattern: 'node src/[a].js',
        quotedPattern: 'node "run/[a].js"',
        escapedCommand: '\\cd sub && node src/after-cd.js',
      },
    }),
  });
  for (const file of [
    'run/build#1.js',
    'run/build/#1.js',
    'run/my tool.js',
    'run/$N.js',
    'run/$M.js',
    'run/[a].js',
    'src/x/c.js',
    'src/a/b.js',
    'src/ab.js',
    'src/app$N.js',
    'src/appN.js',
    'src/$M.js',
    'src/[a].js',
    'src/after-cd.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover run/build/#1.js:1',
      'debug-leftover src/$M.js:1',
      'debug-leftover src/[a].js:1',
      'debug-leftover src/a/b.js:1',
      'debug-leftover src/ab.js:1',
      'debug-leftover src/after-cd.js:1',
      'debug-leftover src/app$N.js:1',
      'debug-leftover src/appN.js:1',
      'debug-leftover src/x/c.js:1',
    ],
  );
});

test('does not exempt a file when unknown text or a directory change can make the shell run another one', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        unknownFolder: 'node "$OUT_DIR/../build.js"',
        literalFolder: 'node tools/bin/../literal.js',
        // Unknown text can be empty, or several words, so the next word may not be the file that runs.
        optionValue: 'node -r $HOOK src/option-value.js',
        joinedValue: 'node --title=$T src/joined-value.js',
        runnerArgument: 'cross-env A=$B node src/runner-argument.js',
        groupedChange: '{ cd sub && node src/grouped-change.js; }',
        negatedChange: '! cd sub; node src/negated-change.js',
        unknownCommand: '$GO sub; node src/unknown-command.js',
        // The shell never splits an assignment, and words after the file do not change it.
        assignment: 'A=$B node run/assignment.js',
        scriptArgument: 'node run/script-argument.js --port $PORT',
      },
    }),
  });
  for (const file of [
    'build.js',
    'tools/build.js',
    'literal.js',
    'tools/literal.js',
    'src/option-value.js',
    'src/joined-value.js',
    'src/runner-argument.js',
    'src/grouped-change.js',
    'src/negated-change.js',
    'src/unknown-command.js',
    'run/assignment.js',
    'run/script-argument.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover build.js:1',
      'debug-leftover literal.js:1',
      'debug-leftover src/grouped-change.js:1',
      'debug-leftover src/joined-value.js:1',
      'debug-leftover src/negated-change.js:1',
      'debug-leftover src/option-value.js:1',
      'debug-leftover src/runner-argument.js:1',
      'debug-leftover src/unknown-command.js:1',
      'debug-leftover tools/build.js:1',
    ],
  );
});

test('does not exempt a file after shell syntax that can change the directory or inside syntax it does not parse', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        // With GO=cd, each of these can change the directory before the file runs.
        negation: '! "$GO" skills || node build.js',
        condition: 'if $GO sub; then echo a; fi; node src/condition.js',
        commandWord: 'command $GO sub; node src/command-word.js',
        evaluated: 'eval "$GO sub"; node src/evaluated.js',
        pushed: 'pushd sub; node src/pushed.js',
        leadingRedirection: '2>log cd sub; node src/leading-redirection.js',
        // The shell ends at `exec`.
        replacedShell: 'exec node src/replaced.js; node src/after-exec.js',
        // Text that is only printed, or that runs in a shell of its own.
        subshell: '(cd sub; node src/subshell.js)',
        substitution: 'echo $(cd sub && node src/substitution.js --x)',
        quotedSubstitution: 'echo "$(echo "a ; node src/quoted-substitution.js b")"',
        backticks: 'echo `cd sub; node src/backticks.js --x`',
        defaultValue: 'echo "${A:-"b ; node src/default-value.js c"}"',
        hereDocument: 'cat <<EOF\nnode src/here-document.js b\nEOF',
        // A plain command changes nothing for the next one, whatever its arguments are.
        unknownArgument: 'echo $GO && node run/unknown-argument.js',
        patternArgument: 'rm -rf dist/* && node run/pattern-argument.js',
        redirection: 'echo a 2>&1 && node run/redirection.js',
        plainWord: 'echo cd && node run/plain-word.js',
        laterSubstitution: 'node run/later-substitution.js --rev $(git rev-parse HEAD)',
        laterQuotedSubstitution: 'node run/later-quoted-substitution.js --rev "$(git rev-parse HEAD)"',
        bracedArgument: 'echo ${PORT} && node run/braced-argument.js',
      },
    }),
  });
  for (const file of [
    'build.js',
    'skills/build.js',
    'src/condition.js',
    'src/command-word.js',
    'src/evaluated.js',
    'src/pushed.js',
    'src/leading-redirection.js',
    'src/replaced.js',
    'src/after-exec.js',
    'src/subshell.js',
    'src/substitution.js',
    'src/quoted-substitution.js',
    'src/backticks.js',
    'src/default-value.js',
    'src/here-document.js',
    'run/unknown-argument.js',
    'run/pattern-argument.js',
    'run/redirection.js',
    'run/plain-word.js',
    'run/later-substitution.js',
    'run/later-quoted-substitution.js',
    'run/braced-argument.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover build.js:1',
      'debug-leftover skills/build.js:1',
      'debug-leftover src/after-exec.js:1',
      'debug-leftover src/backticks.js:1',
      'debug-leftover src/command-word.js:1',
      'debug-leftover src/condition.js:1',
      'debug-leftover src/default-value.js:1',
      'debug-leftover src/evaluated.js:1',
      'debug-leftover src/here-document.js:1',
      'debug-leftover src/leading-redirection.js:1',
      'debug-leftover src/pushed.js:1',
      'debug-leftover src/quoted-substitution.js:1',
      'debug-leftover src/replaced.js:1',
      'debug-leftover src/subshell.js:1',
      'debug-leftover src/substitution.js:1',
    ],
  );
});

test('runs the same file for a script with or without a redirection, and never its destination', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        attached: 'node run/attached.js>report.txt',
        spaced: 'node run/spaced.js > report.txt',
        before: 'node >report.txt run/before.js',
        beforeRunner: '2>log node run/before-runner.js',
        appended: 'node run/appended.js>>log 2>&1',
        forced: 'node >|log run/forced.js',
        duplicated: 'node >&2 run/duplicated.js',
        input: 'node run/input.js<in.txt',
        // The destination is not passed on, so an unknown one leaves the file known.
        unknownDestination: 'node >"$OUT" run/unknown-destination.js',
        nextCommand: 'echo a>log && node run/next-command.js',
        // Digits that end a word are part of it, not a file descriptor.
        digits: 'node run/digits.js2>log',
        // A file named only as the destination.
        destination: 'echo x>src/out.js',
        runnerDestination: 'node >src/runner-out.js run/runner.js',
        // An escaped or quoted operator is an ordinary character of the argument.
        escaped: 'node src/escaped.js\\>log',
        quotedDescriptor: 'node "2">log src/quoted-descriptor.js',
        // The next word after the destination is still read: an unknown one can be the file.
        unknownAfter: 'node >log "$FILE" src/unknown-after.js',
        // Syntax that is not parsed.
        descriptorHereDocument: 'cat 0<<EOF\nnode src/here-document.js\nEOF',
        bothStreams: 'echo a &>log; node src/both-streams.js',
      },
    }),
  });
  write(cwd, 'run/attached.js', `import '../src/lib.js';\n${CONSOLE_CALL}\n`);
  for (const file of [
    'run/spaced.js',
    'run/before.js',
    'run/before-runner.js',
    'run/appended.js',
    'run/forced.js',
    'run/duplicated.js',
    'run/input.js',
    'run/unknown-destination.js',
    'run/next-command.js',
    'run/digits.js2',
    'run/runner.js',
    'src/lib.js',
    'src/out.js',
    'src/runner-out.js',
    'src/escaped.js',
    'src/quoted-descriptor.js',
    'src/unknown-after.js',
    'src/here-document.js',
    'src/both-streams.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover src/both-streams.js:1',
      'debug-leftover src/escaped.js:1',
      'debug-leftover src/here-document.js:1',
      'debug-leftover src/lib.js:1',
      'debug-leftover src/out.js:1',
      'debug-leftover src/quoted-descriptor.js:1',
      'debug-leftover src/runner-out.js:1',
      'debug-leftover src/unknown-after.js:1',
    ],
  );
});

test('runs the same file for a script with or without the end-of-options delimiter', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        node: 'node -r ./src/lib.js -- ./run/build.js',
        tsx: 'tsx -- run/tsx.ts',
        tsNode: 'ts-node -- run/ts-node.ts',
        npx: 'npx -- node run/npx.js',
        watched: 'tsx watch -- run/watched.ts',
        // Only the word directly after the delimiter names the file.
        argument: 'node -- run/with-argument.js src/argument.js',
        unknownWord: 'node -- "$X" src/after-unknown.js',
        // `watch` is a subcommand only directly after `tsx`, else it is the file.
        watchFile: 'tsx -- watch src/after-watch.js',
        lateWatch: 'tsx --no-cache watch src/after-late-watch.js',
        // `inspect` starts the debugger, also after the delimiter.
        inspect: 'node -- inspect src/inspected.js',
      },
    }),
  });
  for (const file of [
    'run/build.js',
    'run/tsx.ts',
    'run/ts-node.ts',
    'run/npx.js',
    'run/watched.ts',
    'run/with-argument.js',
    'watch.js',
    'inspect.js',
    'src/lib.js',
    'src/argument.js',
    'src/after-unknown.js',
    'src/after-watch.js',
    'src/after-late-watch.js',
    'src/inspected.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover inspect.js:1',
      'debug-leftover src/after-late-watch.js:1',
      'debug-leftover src/after-unknown.js:1',
      'debug-leftover src/after-watch.js:1',
      'debug-leftover src/argument.js:1',
      'debug-leftover src/inspected.js:1',
      'debug-leftover src/lib.js:1',
    ],
  );
});

test('reads on after literal text that only looks like a substitution, but not after a real one', () => {
  const cwd = repo({
    'package.json': JSON.stringify({
      scripts: {
        // Literal for the shell: in single quotes, or after a backslash.
        singleQuoted: "echo '${PORT:-3000}' && node run/build.js",
        singleQuotedCommand: "echo '$(cd sub)' && node run/single-quoted-command.js",
        singleQuotedBackticks: "echo '`cd sub`' && node run/single-quoted-backticks.js",
        escapedValue: 'echo "\\${A:-b}" && node run/escaped-value.js',
        escapedCommand: 'echo "\\$(x)" && node run/escaped-command.js',
        escapedBackticks: 'echo "\\`x\\`" && node run/escaped-backticks.js',
        unquotedEscape: 'echo \\${A:-b} && node run/unquoted-escape.js',
        // `$'` is ordinary text inside double quotes, and a quote there opens no single-quoted part.
        dollarQuote: 'echo "$\'" && node run/dollar-quote.js',
        mixedQuotes: 'echo "it\'s"\'${P:-3}\' && node run/mixed-quotes.js',
        // A real one ends the reading.
        value: 'echo "${PORT:-3000}" && node src/after-value.js',
        quotedValue: 'echo "\'${PORT:-3000}\'" && node src/after-quoted-value.js',
        ansiQuote: "echo $'a' && node src/after-ansi-quote.js",
        laterPart: "echo 'a'${PORT:-3000} && node src/after-later-part.js",
        escapedQuote: "echo \\'${X:-b} && node src/after-escaped-quote.js",
        literalBackslash: "echo '\\'${X:-b} && node src/after-literal-backslash.js",
        // A file named only inside a real one.
        insideQuotes: 'echo "\'$(echo "a ; node src/inside-quotes.js b")\'"',
        afterBackslash: 'echo "\\\\$(echo "a ; node src/after-backslash.js b")"',
      },
    }),
  });
  write(cwd, 'run/build.js', `import '../src/lib.js';\n${CONSOLE_CALL}\n`);
  for (const file of [
    'run/single-quoted-command.js',
    'run/single-quoted-backticks.js',
    'run/escaped-value.js',
    'run/escaped-command.js',
    'run/escaped-backticks.js',
    'run/unquoted-escape.js',
    'run/dollar-quote.js',
    'run/mixed-quotes.js',
    'src/lib.js',
    'src/after-value.js',
    'src/after-quoted-value.js',
    'src/after-ansi-quote.js',
    'src/after-later-part.js',
    'src/inside-quotes.js',
    'src/after-backslash.js',
    'src/after-escaped-quote.js',
    'src/after-literal-backslash.js',
  ]) {
    write(cwd, file, `${CONSOLE_CALL}\n`);
  }
  commit(cwd, 'feat: add files');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`).sort(),
    [
      'debug-leftover src/after-ansi-quote.js:1',
      'debug-leftover src/after-backslash.js:1',
      'debug-leftover src/after-escaped-quote.js:1',
      'debug-leftover src/after-later-part.js:1',
      'debug-leftover src/after-literal-backslash.js:1',
      'debug-leftover src/after-quoted-value.js:1',
      'debug-leftover src/after-value.js:1',
      'debug-leftover src/inside-quotes.js:1',
      'debug-leftover src/lib.js:1',
    ],
  );
});

test('in a test file, flags framework skip markers but not a skip call on another object', () => {
  const cwd = repo();
  write(
    cwd,
    'src/timer.test.js',
    [
      'timer().sk' + 'ip();',
      'player.on' + 'ly = true;',
      'describe.on' + "ly('timer', () => {});",
      'test.describe.on' + "ly('chain', () => {});",
      'it.sk' + "ip('pauses', () => {});",
      '',
    ].join('\n'),
  );
  commit(cwd, 'test: add timer tests');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`),
    ['skip-marker src/timer.test.js:3', 'skip-marker src/timer.test.js:4', 'skip-marker src/timer.test.js:5'],
  );
});

test('flags AI attribution in a branch commit message and routes it to the user', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', 'export const one = 3;\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'feat: change one', '-m', ATTRIBUTION_TRAILER);

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(checks(result), ['ai-attribution']);
  assert.equal(result.failures[0].route, 'user');
});

test('reports protected-file changes and a moved base as warnings without failing', () => {
  const cwd = repo();
  write(cwd, 'package.json', '{}\n');
  write(cwd, 'infra/deploy.tf', 'resource {}\n');
  commit(cwd, 'chore: add manifest');
  git(cwd, 'checkout', '-q', 'main');
  write(cwd, 'README.md', 'moved\n');
  commit(cwd, 'docs: move base ahead');
  git(cwd, 'checkout', '-q', 'feature');

  const result = gates(cwd, '--protected', 'infra');

  assert.equal(result.status, 0);
  assert.equal(result.passed, true);
  assert.deepEqual(
    result.warnings.map((w) => `${w.check} ${w.where}`).sort(),
    ['branch-freshness main', 'protected-file infra/deploy.tf', 'protected-file package.json'],
  );
});

test('reports only the branch\'s own changes when the base moved on origin and both local copies are stale', () => {
  const cwd = repo();
  const origin = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gates-origin-'))), 'origin.git');
  git(cwd, 'init', '-q', '--bare', origin);
  git(cwd, 'remote', 'add', 'origin', origin);
  git(cwd, 'push', '-q', 'origin', 'main', 'main:other');
  // From here a plain `git fetch origin main` succeeds but leaves origin/main where it is.
  git(cwd, 'config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/other');
  // Merged on origin only: local main and origin/main both miss this commit.
  write(cwd, 'src/dependency.js', `${CONSOLE_CALL}\n`);
  write(cwd, 'Dockerfile', 'FROM scratch\n');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', 'feat: add dependency', '-m', ATTRIBUTION_TRAILER);
  git(cwd, 'push', '-q', 'origin', 'HEAD:main');
  write(cwd, 'src/feature.js', `${CONSOLE_CALL}\n`);
  write(cwd, 'package.json', '{}\n');
  commit(cwd, 'feat: add feature');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`),
    ['debug-leftover src/feature.js:1'],
  );
  assert.deepEqual(
    result.warnings.map((w) => `${w.check} ${w.where}`),
    ['protected-file package.json'],
  );
});

test('compares with the base on origin when the repository has no local copy of it', () => {
  const cwd = repo();
  const origin = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gates-origin-'))), 'origin.git');
  git(cwd, 'init', '-q', '--bare', origin);
  git(cwd, 'remote', 'add', 'origin', origin);
  git(cwd, 'push', '-q', 'origin', 'main');
  // Neither main nor origin/main is left here: only the remote has the base.
  git(cwd, 'branch', '-q', '-D', 'main');
  git(cwd, 'update-ref', '-d', 'refs/remotes/origin/main');
  write(cwd, 'src/feature.js', `${CONSOLE_CALL}\n`);
  commit(cwd, 'feat: add feature');

  const result = gates(cwd);

  assert.equal(result.status, 1);
  assert.deepEqual(
    result.failures.map((f) => `${f.check} ${f.where}`),
    ['debug-leftover src/feature.js:1'],
  );
});

test('--notes appends findings in the finding format, numbered after existing ones', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', `export const one = 1;\n${CONSOLE_CALL}\n`);
  commit(cwd, 'feat: add output');
  const notes = path.join(cwd, 'notes.md');
  fs.writeFileSync(
    notes,
    [
      '## Decisions',
      'Chose the simple approach.',
      '',
      '## Findings',
      '',
      '### F1 - Earlier finding',
      '- source: qa',
      '- status: resolved (abc1234)',
      '',
      '## Test Ledger',
      'One test.',
      '',
    ].join('\n'),
  );

  const first = gates(cwd, '--notes', notes);
  const second = gates(cwd, '--notes', notes);
  const text = fs.readFileSync(notes, 'utf8');

  assert.deepEqual(first.findings, [2]);
  // The same open finding is not recorded twice on a re-run.
  assert.deepEqual(second.findings, []);
  const expected = [
    '### F2 - Debug leftover (console output) in src/app.js',
    '- source: gates',
    '- severity: blocker',
    '- route: direct',
    '- where: src/app.js:2',
    '- proof: gate check debug-leftover',
    '- status: open',
    `- detail: This branch added: \`${CONSOLE_CALL}\``,
  ].join('\n');
  assert.ok(text.includes(expected), text);
  // The finding lands inside the Findings section, and the other sections survive.
  assert.ok(text.indexOf('### F1') < text.indexOf('### F2'));
  assert.ok(text.indexOf('### F2') < text.indexOf('## Test Ledger'));
  assert.ok(text.startsWith('## Decisions\nChose the simple approach.\n'));
  assert.ok(text.trimEnd().endsWith('One test.'));
});

test('--notes creates the file and the Findings section when they are missing', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', `${CONSOLE_CALL}\n`);
  commit(cwd, 'feat: add output');
  const notes = path.join(cwd, 'notes.md');

  gates(cwd, '--notes', notes);

  assert.match(fs.readFileSync(notes, 'utf8'), /^## Findings\n\n### F1 - Debug leftover/);
});

// A notes file whose Findings section holds the given finding blocks.
function notesWith(cwd, ...findings) {
  const notes = path.join(cwd, 'notes.md');
  fs.writeFileSync(notes, ['## Findings', '', ...findings.map((f) => `${f.join('\n')}\n`), '## Test Ledger', ''].join('\n'));
  return notes;
}

test('--notes honors failures accepted by the user, even after their lines moved', () => {
  const cwd = repo();
  write(cwd, 'src/app.test.js', `it('works', () => {});\nit('still works', () => {});\n${SKIPPED_TEST}\n`);
  write(cwd, 'src/app.js', `export const one = 1;\n${CONSOLE_CALL}\n`);
  commit(cwd, 'feat: add tests');
  // Recorded when the added lines sat at line 1; the branch has since moved them.
  const notes = notesWith(
    cwd,
    [
      '### F1 - Skip marker in src/app.test.js',
      '- source: gates',
      '- route: qa',
      '- where: src/app.test.js:1',
      '- proof: gate check skip-marker',
      '- status: accepted by user',
      `- detail: This branch added a skipped, focused, or pending test: \`${SKIPPED_TEST}\``,
      '  QA: kept on purpose.',
    ],
    [
      '### F2 - Debug leftover in src/app.js',
      '- source: gates',
      '- route: direct',
      '- where: src/app.js:1',
      '- proof: gate check debug-leftover',
      '- status: accepted by user',
      `- detail: This branch added: \`${CONSOLE_CALL}\``,
    ],
  );
  const before = fs.readFileSync(notes, 'utf8');

  const result = gates(cwd, '--notes', notes);

  assert.equal(result.status, 0);
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(
    result.warnings.map((w) => `${w.check} ${w.where} ${w.detail}`).sort(),
    [
      'debug-leftover src/app.js:2 Accepted by user (F2): Debug leftover in src/app.js',
      'skip-marker src/app.test.js:3 Accepted by user (F1): Skip marker in src/app.test.js',
    ],
  );
  assert.equal(fs.readFileSync(notes, 'utf8'), before);
});

test('--notes honors an accepted finding even when an open or planned duplicate exists', () => {
  const cwd = repo();
  write(cwd, 'src/app.test.js', `${SKIPPED_TEST}\n`);
  write(cwd, 'src/app.js', `export const one = 1;\n${CONSOLE_CALL}\n`);
  commit(cwd, 'feat: add tests');
  // Notes written by older gates: each accepted finding was later duplicated as open or planned.
  const notes = notesWith(
    cwd,
    [
      '### F1 - Skip marker in src/app.test.js',
      '- source: gates',
      '- route: qa',
      '- where: src/app.test.js:1',
      '- proof: gate check skip-marker',
      '- status: accepted by user',
      `- detail: This branch added a skipped, focused, or pending test: \`${SKIPPED_TEST}\``,
    ],
    [
      '### F2 - Skip marker in src/app.test.js',
      '- source: gates',
      '- route: qa',
      '- where: src/app.test.js:1',
      '- proof: gate check skip-marker',
      '- status: open',
      `- detail: This branch added a skipped, focused, or pending test: \`${SKIPPED_TEST}\``,
    ],
    [
      '### F3 - Debug leftover in src/app.js',
      '- source: gates',
      '- route: direct',
      '- where: src/app.js:2',
      '- proof: gate check debug-leftover',
      '- status: planned (3.1)',
      `- detail: This branch added: \`${CONSOLE_CALL}\``,
    ],
    [
      '### F4 - Debug leftover in src/app.js',
      '- source: gates',
      '- route: direct',
      '- where: src/app.js:2',
      '- proof: gate check debug-leftover',
      '- status: accepted by user',
      `- detail: This branch added: \`${CONSOLE_CALL}\``,
    ],
  );
  const before = fs.readFileSync(notes, 'utf8');

  const result = gates(cwd, '--notes', notes);

  assert.equal(result.status, 0);
  assert.equal(result.passed, true);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.findings, []);
  assert.deepEqual(
    result.warnings.map((w) => `${w.check} ${w.detail}`).sort(),
    [
      'debug-leftover Accepted by user (F4): Debug leftover in src/app.js',
      'skip-marker Accepted by user (F1): Skip marker in src/app.test.js',
    ],
  );
  assert.equal(fs.readFileSync(notes, 'utf8'), before);
});

test('--notes escalates a repeat of an answered finding to the user once', () => {
  const cwd = repo();
  write(cwd, 'src/app.test.js', `${SKIPPED_TEST}\n`);
  commit(cwd, 'test: add skipped test');
  const notes = notesWith(cwd, [
    '### F1 - Skip marker in src/app.test.js',
    '- source: gates',
    '- route: qa',
    '- where: src/app.test.js:1',
    '- proof: gate check skip-marker',
    '- status: resolved (answered, no change)',
    `- detail: This branch added a skipped, focused, or pending test: \`${SKIPPED_TEST}\``,
    '  QA: false positive.',
  ]);

  const first = gates(cwd, '--notes', notes);
  const second = gates(cwd, '--notes', notes);
  const text = fs.readFileSync(notes, 'utf8');

  assert.equal(first.status, 1);
  assert.deepEqual(first.findings, [2]);
  assert.equal(first.failures[0].route, 'user');
  assert.ok(text.includes('### F2 - '), text);
  const f2 = text.slice(text.indexOf('### F2 - '));
  assert.match(f2, /^- route: user$/m);
  assert.match(f2, /^- status: open$/m);
  assert.match(f2, /^- detail: Repeats F1 \(resolved \(answered, no change\)\)\. /m);
  // The re-run still fails but does not write the escalation again.
  assert.equal(second.status, 1);
  assert.deepEqual(second.findings, []);
  assert.equal(text.match(/^### F\d+ - /gm).length, 2);
});

test('--notes never honors a failing test command, even with an accepted test finding', () => {
  const cwd = repo();
  write(cwd, 'src/app.js', 'export const one = 2;\n');
  commit(cwd, 'feat: change one');
  const notes = notesWith(cwd, [
    '### F1 - Test command failed',
    '- source: gates',
    '- route: architect',
    '- where: n/a',
    '- proof: gate check test',
    '- status: accepted by user',
    '- detail: `exit 1` exited non-zero.',
  ]);

  const result = gates(cwd, '--test', 'exit 1', '--notes', notes);

  assert.equal(result.status, 1);
  assert.equal(result.passed, false);
  assert.deepEqual(checks(result), ['test']);
  assert.deepEqual(result.findings, [2]);
  assert.equal(result.failures[0].route, 'architect');
});

// A server on a free port of 127.0.0.1 that answers every connection with `answer`.
async function listener(answer) {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.end(answer);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, port: server.address().port };
}

test('runs the test command while holding the heavy test lock', async () => {
  const cwd = repo();
  const { server, port } = await listener('');
  server.close();
  await once(server, 'close');
  // Exits 0 only when the lock's port is taken while the test command runs.
  write(
    cwd,
    'probe.mjs',
    `import net from 'node:net';
const server = net.createServer();
server.on('error', (error) => process.exit(error.code === 'EADDRINUSE' ? 0 : 4));
server.listen(${port}, '127.0.0.1', () => {
  process.stdout.write('the lock is free');
  process.exit(3);
});
`,
  );

  const result = spawnSync(process.execPath, [SCRIPT, '--base', 'main', '--json', '--test', 'node probe.mjs'], {
    cwd,
    env: { ...GIT_ENV, HEAVY_RUN_PORT: String(port) },
    encoding: 'utf8',
  });

  assert.deepEqual(JSON.parse(result.stdout).failures, []);
  assert.equal(result.status, 0);
});

test('without the heavy test lock, runs no test and asks the user again after every earlier answer', async (t) => {
  const cwd = repo();
  write(cwd, 'mark.mjs', "import fs from 'node:fs';\nfs.writeFileSync('marker', '');\n");
  const { server, port } = await listener('not a heavy run');
  t.after(() => server.close());
  let clock = 0;
  const lock = {
    port,
    log: () => {},
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  };

  const { passed, failures } = await runGates({ cwd, base: 'main', test: 'node mark.mjs', lock });

  assert.equal(fs.existsSync(path.join(cwd, 'marker')), false, 'the test command ran without the lock');
  assert.equal(passed, false);
  assert.deepEqual(failures.map(({ check, route }) => ({ check, route })), [{ check: 'test-lock', route: 'user' }]);

  for (const answer of ['resolved (answered, no change)', 'accepted by user']) {
    const notes = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gates-notes-')), 'notes.md');
    assert.deepEqual(appendFindings(notes, failures), { written: [1], honored: [] });
    const first = fs.readFileSync(notes, 'utf8');
    assert.match(first, /^- status: open$/m);
    fs.writeFileSync(notes, first.replace('- status: open', `- status: ${answer}`));

    assert.deepEqual(appendFindings(notes, failures), { written: [2], honored: [] }, answer);
    const text = fs.readFileSync(notes, 'utf8');
    const repeat = text.slice(text.indexOf('### F2 - '));
    assert.match(repeat, /^- proof: gate check test-lock$/m);
    assert.match(repeat, /^- route: user$/m);
    assert.match(repeat, /^- status: open$/m);
  }
});

test('reports a failing test command that prints more than the capture limit with the end of its output', async () => {
  const cwd = repo();
  write(
    cwd,
    'verbose.mjs',
    `const lines = (name, count) => Array.from({ length: count }, (_, index) => name + ' ' + index + '\\n').join('');
process.stdout.write(lines('out', 500));
process.stderr.write('x'.repeat(5000) + '\\n' + lines('err', 10));
process.exitCode = 3;
`,
  );
  const numbered = (name, first, last) =>
    Array.from({ length: last - first + 1 }, (_, index) => `${name} ${first + index}`);

  const { passed, failures } = await runGates({
    cwd,
    base: 'main',
    test: 'node verbose.mjs',
    lock: { port: 0, captureLimit: 1000 },
  });

  assert.equal(passed, false);
  assert.deepEqual(failures.map(({ check }) => check), ['test']);
  const [, ...output] = failures[0].detail.split('\n');
  // 40 lines: the end of stdout, then stderr, whose long first line is cut at the limit.
  assert.deepEqual(output, [
    ...numbered('out', 471, 499),
    'x'.repeat(1000 - '\n'.length - 10 * 'err 0\n'.length),
    ...numbered('err', 0, 9),
  ]);
});
