#!/usr/bin/env node
// Trust ledger: turns the .gsd/ histories of a project into numbers.
//
// Run from the repository root of the project being measured:
//   node ledger.mjs [--gsd <path>] [--backlog <path>] [--json]
//
// Per feature folder (a folder under .gsd/ holding a status.md; specs,
// peer-reviews and archive are skipped) it reports: review rounds, stops by
// type, findings by source, severity and catchable-by, findings sent to the
// user, and escaped bugs from the backlog. Exit code: 0 on success, 2 on a usage error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const SKIPPED_FOLDERS = new Set(['specs', 'peer-reviews', 'archive']);
const STOP_TYPES = ['deviation', 'blocker', 'budget', 'remediation-approval', 'findings', 'ship-approval'];

// The current form: a History line that contains `stop <type>`. An explicit `stop none` is
// authoritative: the line records no stop, whatever legacy phrasing it also contains.
const STOP_PATTERN = new RegExp(`\\bstop:?\\s+(${STOP_TYPES.join('|')})\\b`, 'i');
const STOP_NONE_PATTERN = /\bstop:?\s+none\b/i;

// Phrasings found in histories written before the current form.
const LEGACY_STOPS = [
  { type: 'ship-approval', pattern: /\b(?:awaiting|waiting for|stopped for)\s+ship[ -]approval/i },
  { type: 'remediation-approval', pattern: /\b(?:awaiting|waiting for|stopped for)\s+remediation[ -]approval/i },
  { type: 'budget', pattern: /\brequested a budget decision/i },
  { type: 'remediation-approval', pattern: /\bawaiting approval/i, role: 'architect' },
];

/** The lines under `## History` as { role, text }. A line reads `- <date> <role>: <text>`. */
export function parseHistory(statusText) {
  const match = statusText.match(/^## History\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!match) return [];
  return match[1]
    .split(/\r?\n/)
    .map((line) => line.match(/^-\s+\S+\s+([^\s:]+):\s*(.*)$/))
    .filter(Boolean)
    .map(([, role, text]) => ({ role, text }));
}

/** Review rounds: the History lines written by the reviewer role. */
export function countReviewRounds(history) {
  return history.filter((h) => h.role === 'reviewer').length;
}

/** The stop type a History line records, or null. */
export function stopTypeOf({ role, text }) {
  const current = text.match(STOP_PATTERN);
  if (current) return current[1].toLowerCase();
  if (STOP_NONE_PATTERN.test(text)) return null;
  const legacy = LEGACY_STOPS.find((l) => (!l.role || l.role === role) && l.pattern.test(text));
  return legacy ? legacy.type : null;
}

export function countStops(history) {
  const stops = {};
  for (const line of history) {
    const type = stopTypeOf(line);
    if (type) stops[type] = (stops[type] ?? 0) + 1;
  }
  return stops;
}

/** The `### F<n>` blocks in `## Findings` of a notes.md, without the `### `. */
export function findingBlocks(notesText) {
  const section = notesText.match(/^## Findings\s*$([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!section) return [];
  return section[1].split(/^### /m).slice(1).filter((block) => /^F\d+\b/.test(block));
}

/** Counts of the findings in `## Findings` of a notes.md, by source, severity and catchable-by. */
export function countFindings(notesText) {
  const counts = { total: 0, bySource: {}, bySeverity: {}, byCatchableBy: {} };
  const bump = (group, key) => {
    counts[group][key] = (counts[group][key] ?? 0) + 1;
  };
  for (const block of findingBlocks(notesText)) {
    counts.total += 1;
    const field = (name) => block.match(new RegExp(`^-\\s*${name}:\\s*(\\S+)`, 'im'))?.[1].toLowerCase();
    if (field('source')) bump('bySource', field('source'));
    if (field('severity')) bump('bySeverity', field('severity'));
    if (field('catchable-by')) bump('byCatchableBy', field('catchable-by'));
  }
  return counts;
}

/** How many distinct findings reached the user: by route, by accepted status, or by a coordinator asked-user line. */
export function countSentToUser(notesText, history) {
  const sent = new Set();
  for (const block of findingBlocks(notesText)) {
    const line = (name) => block.match(new RegExp(`^-\\s*${name}:[ \\t]*(.*)$`, 'im'))?.[1].trim().toLowerCase() ?? '';
    if (line('route') === 'user' || line('status').startsWith('accepted by user')) sent.add(block.match(/^F(\d+)/)[1]);
  }
  for (const { role, text } of history) {
    if (role !== 'coordinator') continue;
    for (const [, n] of text.matchAll(/\basked user F(\d+)\b/g)) sent.add(n);
  }
  return sent.size;
}

/** Slugs named by `escaped-from:` in the active and archived backlog items, with how many items name each. */
export function countEscapedBugs(backlogDir) {
  const escaped = {};
  for (const dir of [backlogDir, path.join(backlogDir, 'archive')]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.md') || /^ROADMAP/i.test(name)) continue;
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
      const slug = frontmatter.match(/^escaped-from:\s*["']?([^"'\s]+)/m)?.[1];
      if (slug) escaped[slug] = (escaped[slug] ?? 0) + 1;
    }
  }
  return escaped;
}

function addInto(total, part) {
  for (const [key, value] of Object.entries(part)) total[key] = (total[key] ?? 0) + value;
}

/** Builds the ledger for every feature folder in `gsdDir`. */
export function buildLedger({ gsdDir, backlogDir }) {
  const escaped = countEscapedBugs(backlogDir);
  const features = [];
  if (fs.existsSync(gsdDir)) {
    for (const entry of fs.readdirSync(gsdDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || SKIPPED_FOLDERS.has(entry.name)) continue;
      const statusPath = path.join(gsdDir, entry.name, 'status.md');
      if (!fs.existsSync(statusPath)) continue;
      const notesPath = path.join(gsdDir, entry.name, 'notes.md');
      const history = parseHistory(fs.readFileSync(statusPath, 'utf8'));
      const notes = fs.existsSync(notesPath) ? fs.readFileSync(notesPath, 'utf8') : '';
      features.push({
        feature: entry.name,
        reviewRounds: countReviewRounds(history),
        stops: countStops(history),
        findings: countFindings(notes),
        sentToUser: countSentToUser(notes, history),
        escapedBugs: escaped[entry.name] ?? 0,
      });
    }
  }
  const totals = {
    features: features.length,
    reviewRounds: 0,
    stops: {},
    findings: { total: 0, bySource: {}, bySeverity: {}, byCatchableBy: {} },
    sentToUser: 0,
    escapedBugs: 0,
  };
  for (const f of features) {
    totals.reviewRounds += f.reviewRounds;
    addInto(totals.stops, f.stops);
    totals.findings.total += f.findings.total;
    for (const group of ['bySource', 'bySeverity', 'byCatchableBy']) addInto(totals.findings[group], f.findings[group]);
    totals.sentToUser += f.sentToUser;
    totals.escapedBugs += f.escapedBugs;
  }
  return { features, totals };
}

const pairs = (counts) => {
  const entries = Object.entries(counts);
  return entries.length ? entries.map(([k, v]) => `${k} ${v}`).join(', ') : 'none';
};

function block(title, d) {
  return [
    title,
    `  review rounds: ${d.reviewRounds}`,
    `  stops: ${pairs(d.stops)}`,
    `  findings: ${d.findings.total} (by source: ${pairs(d.findings.bySource)}; by severity: ${pairs(d.findings.bySeverity)})`,
    `  catchable-by: ${pairs(d.findings.byCatchableBy)}`,
    `  sent to user: ${d.sentToUser}`,
    `  escaped bugs: ${d.escapedBugs}`,
  ].join('\n');
}

export function formatLedger(ledger) {
  const parts = ledger.features.map((f) => block(f.feature, f));
  parts.push(block(`TOTAL (${ledger.totals.features} features)`, ledger.totals));
  return `${parts.join('\n\n')}\n`;
}

function main() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        gsd: { type: 'string', default: '.gsd' },
        backlog: { type: 'string', default: 'backlog' },
        json: { type: 'boolean', default: false },
      },
    }));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const gsdDir = path.resolve(values.gsd);
  if (!fs.existsSync(gsdDir)) {
    process.stderr.write(`No .gsd folder at ${gsdDir}.\n`);
    return 2;
  }
  const ledger = buildLedger({ gsdDir, backlogDir: path.resolve(values.backlog) });
  process.stdout.write(values.json ? `${JSON.stringify(ledger, null, 2)}\n` : formatLedger(ledger));
  return 0;
}

// Compare real paths: when the script is reached through a symlink (an installed
// skill folder), argv[1] is the link while import.meta.url is the target.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
