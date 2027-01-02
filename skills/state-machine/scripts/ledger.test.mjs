import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { buildLedger, formatLedger } from './ledger.mjs';

function tempDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-test-')));
}

// A project with a .gsd/ holding one feature folder per entry of `features`
// ({ <slug>: { history: [lines], notes: text } }) and an empty backlog/.
function project(features) {
  const root = tempDir();
  const gsdDir = path.join(root, '.gsd');
  const backlogDir = path.join(root, 'backlog');
  fs.mkdirSync(path.join(backlogDir, 'archive'), { recursive: true });
  for (const [slug, { history = [], notes }] of Object.entries(features)) {
    fs.mkdirSync(path.join(gsdDir, slug), { recursive: true });
    fs.writeFileSync(
      path.join(gsdDir, slug, 'status.md'),
      `# Status: ${slug}\n\nstage: done\nstop: none\n\n## Tasks\n- [x] 1.1 Task (abc1234)\n\n## History\n${history.join('\n')}\n`,
    );
    if (notes !== undefined) fs.writeFileSync(path.join(gsdDir, slug, 'notes.md'), notes);
  }
  return { gsdDir, backlogDir };
}

function feature(ledger, slug) {
  return ledger.features.find((f) => f.feature === slug);
}

test('review rounds are the History lines written by the reviewer role, not by plan review or other roles', () => {
  const dirs = project({
    alpha: {
      history: [
        '- 2026-12-01 architect: spec and plan approved; ready to build.',
        '- 2026-12-01 reviewer-plan: plan reviewed, no blocker; stage build.',
        '- 2026-12-02 reviewer: 2 important findings raised. Stage review, stop none.',
        '- 2026-12-02 builder: F1, F2 fixed; stop none.',
        '- 2026-12-03 reviewer: no open findings. Stage ship, stop none.',
      ],
    },
  });

  const ledger = buildLedger(dirs);

  assert.equal(feature(ledger, 'alpha').reviewRounds, 2);
});

test('stops are counted by type from the stop <type> form and the legacy phrasings, never from stop none', () => {
  const dirs = project({
    alpha: {
      history: [
        // Current form.
        '- 2026-12-02 integrator: gates passed, PR drafted; stop ship-approval',
        '- 2026-12-02 qa: listed behavior cannot be tested; stop budget',
        // Legacy phrasings copied from real histories.
        '- 2026-11-29 integrator: readiness and gates passed; PR drafted in pr.md; awaiting ship approval',
        '- 2026-11-30 integrator: readiness ok, gates passed, PR drafted in pr.md; stopped for ship-approval',
        '- 2026-11-30 integrator: gates passed; PR drafted in pr.md; waiting for ship approval',
        '- 2026-11-29 architect: Phase 3 (QA Remediation) planned for F1; awaiting remediation approval',
        '- 2026-11-29 architect: Phase 4 (Review Remediation) planned for F3; awaiting approval.',
        '- 2026-11-29 qa: ledger drafted; requested a budget decision',
        // Lines that are not stops.
        '- 2026-12-02 reviewer: 2 important findings raised. Stage review, stop none.',
        '- 2026-12-19 builder: all 12 tasks built and committed; stop none.',
        // An explicit stop none wins over legacy phrasing on the same line.
        '- 2026-12-19 architect: phase previously awaiting approval. was approved; stop none',
        '- 2026-12-01 builder: tests awaiting approval of nothing in particular',
      ],
    },
  });

  const ledger = buildLedger(dirs);

  assert.deepEqual(feature(ledger, 'alpha').stops, {
    'ship-approval': 4,
    budget: 2,
    'remediation-approval': 2,
  });
});

test('findings are counted by source, severity and catchable-by from the Findings section of notes.md', () => {
  const finding = (n, source, severity, catchableBy) =>
    [
      `### F${n} - Finding ${n}`,
      `- source: ${source}`,
      `- severity: ${severity}`,
      '- route: architect',
      '- where: src/a.js:1',
      '- proof: none',
      '- status: open',
      ...(catchableBy ? [`- catchable-by: ${catchableBy}`] : []),
      '- detail: expected x, got y',
    ].join('\n');
  const notes = [
    '# Notes: alpha',
    '',
    '## Decisions',
    '### Not a finding',
    '- source: architect',
    '',
    '## Findings',
    finding(1, 'qa', 'blocker'),
    finding(2, 'reviewer', 'important', 'lint'),
    finding(3, 'reviewer', 'blocker', 'test'),
    finding(4, 'gates', 'blocker'),
    finding(5, 'reviewer', 'suggestion', 'lint'),
    '',
    '## Test Ledger',
    '### F9 - a heading after the Findings section',
    '- source: qa',
    '- severity: blocker',
  ].join('\n');
  const dirs = project({ alpha: { notes } });

  const ledger = buildLedger(dirs);

  assert.deepEqual(feature(ledger, 'alpha').findings, {
    total: 5,
    bySource: { qa: 1, reviewer: 3, gates: 1 },
    bySeverity: { blocker: 3, important: 1, suggestion: 1 },
    byCatchableBy: { lint: 2, test: 1 },
  });
});

test('escaped bugs for a feature are the active and archived backlog items whose escaped-from names it', () => {
  const dirs = project({ alpha: {}, beta: {} });
  const item = (id, escapedFrom) =>
    `---\nid: ${id}\ntitle: Bug ${id}\nstatus: ready\n${escapedFrom ? `escaped-from: ${escapedFrom}\n` : ''}---\n\nBody escaped-from: beta\n`;
  fs.writeFileSync(path.join(dirs.backlogDir, 'BL-001.md'), item('BL-001', 'alpha'));
  fs.writeFileSync(path.join(dirs.backlogDir, 'BL-002.md'), item('BL-002'));
  fs.writeFileSync(path.join(dirs.backlogDir, 'archive', 'BL-003.md'), item('BL-003', 'alpha'));
  fs.writeFileSync(path.join(dirs.backlogDir, 'archive', 'BL-004.md'), item('BL-004', 'alpha'));

  const ledger = buildLedger(dirs);

  assert.equal(feature(ledger, 'alpha').escapedBugs, 3);
  assert.equal(feature(ledger, 'beta').escapedBugs, 0);
});

// A notes.md whose Findings section holds one entry per { n, route, status, detail }.
function notesWithFindings(findings) {
  const entries = findings.map(({ n, route = 'architect', status = 'open', detail = 'expected x, got y' }) =>
    [
      `### F${n} - Finding ${n}`,
      '- source: reviewer',
      '- severity: important',
      `- route: ${route}`,
      '- where: src/a.js:1',
      '- proof: none',
      '- catchable-by: test',
      `- status: ${status}`,
      `- detail: ${detail}`,
    ].join('\n'),
  );
  return ['# Notes', '', '## Findings', ...entries, '', '## Test Ledger', ''].join('\n');
}

test('a finding sent to the user counts once per feature, by its route, its accepted status or a coordinator asked-user line', () => {
  const dirs = project({
    'by-route': { notes: notesWithFindings([{ n: 1, route: 'user' }, { n: 2 }]).replaceAll('\n', '\r\n') },
    'by-status': { notes: notesWithFindings([{ n: 1, status: 'accepted by user' }, { n: 2, status: 'resolved (abc1234)' }]) },
    // F1 was shown twice, then rerouted and resolved. F10 is no longer in notes.md.
    'by-history': {
      history: [
        '- 2026-12-28 coordinator: asked user F1',
        '- 2026-12-28 coordinator: asked user F1',
        '- 2026-12-28 coordinator: asked user F10',
      ],
      notes: notesWithFindings([{ n: 1, status: 'resolved (abc1234)' }]),
    },
    'by-all-signals': {
      history: ['- 2026-12-28 coordinator: asked user F1'],
      notes: notesWithFindings([{ n: 1, route: 'user', status: 'accepted by user' }]),
    },
    'not-sent': {
      history: [
        '- 2026-12-28 builder: the coordinator asked user F1',
        '- 2026-12-28 coordinator: F1 route changed from user to architect; the user was not asked about F1 itself',
      ],
      notes: notesWithFindings([{ n: 1, detail: 'the entry says - route: user and - status: accepted by user' }]),
    },
  });

  const ledger = buildLedger(dirs);

  assert.deepEqual(Object.fromEntries(ledger.features.map((f) => [f.feature, f.sentToUser])), {
    'by-route': 1,
    'by-status': 1,
    'by-history': 2,
    'by-all-signals': 1,
    'not-sent': 0,
  });
  assert.equal(ledger.totals.sentToUser, 5);
});

test('a finding carried on a task is counted like any other, and not as sent to the user', () => {
  const dirs = project({
    alpha: { notes: notesWithFindings([{ n: 1, status: 'carried (1.1)' }, { n: 2, route: 'user' }]) },
  });

  const alpha = feature(buildLedger(dirs), 'alpha');

  assert.deepEqual(alpha.findings, {
    total: 2,
    bySource: { reviewer: 2 },
    bySeverity: { important: 2 },
    byCatchableBy: { test: 2 },
  });
  assert.equal(alpha.sentToUser, 1);
});

test('the text report shows the findings sent to the user for each feature and in the total', () => {
  const dirs = project({
    alpha: { notes: notesWithFindings([{ n: 1, route: 'user' }, { n: 2 }]) },
    beta: { notes: notesWithFindings([{ n: 1, route: 'user' }, { n: 2, status: 'accepted by user' }]) },
  });

  const report = formatLedger(buildLedger(dirs));

  assert.deepEqual(report.match(/^ {2}sent to user: .*$/gm), ['  sent to user: 1', '  sent to user: 2', '  sent to user: 3']);
});
