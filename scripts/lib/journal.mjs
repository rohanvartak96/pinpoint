/**
 * Append-only session journal.
 *
 * One JSONL file per session under `.pinpoint/sessions/`. Every line is a
 * record with a phase; the current state of a session is the last line. This
 * is the canonical durable state: if the chat is interrupted, the helper
 * restarts, or the browser reloads, the journal says what was in flight and
 * whether it was ever acknowledged.
 *
 * Phases, in lifecycle order:
 *   requested   the browser sent a change
 *   picked_up   the poll bridge leased it to the agent
 *   applied     the agent edited source and replied done
 *   failed      the agent replied error
 *   accepted    the user kept the change (snapshot dropped)
 *   discarded   the user reverted it (snapshot restored)
 */

import fs from 'node:fs';
import path from 'node:path';
import { sessionsDir } from './paths.mjs';

export const PHASES = Object.freeze([
  'requested', 'picked_up', 'applied', 'failed', 'accepted', 'discarded',
]);

const TERMINAL_PHASES = Object.freeze(new Set(['accepted', 'discarded', 'failed']));

function journalPath(projectRoot, id) {
  return path.join(sessionsDir(projectRoot), `${id}.jsonl`);
}

/**
 * Append a record. `at` is supplied by the caller rather than stamped here so
 * replaying a journal is deterministic.
 */
export function append(projectRoot, id, phase, extra = {}) {
  if (!PHASES.includes(phase)) throw new Error(`unknown journal phase: ${phase}`);
  const dir = sessionsDir(projectRoot);
  fs.mkdirSync(dir, { recursive: true });
  const record = { phase, at: new Date().toISOString(), ...extra };
  fs.appendFileSync(journalPath(projectRoot, id), JSON.stringify(record) + '\n');
  return record;
}

export function readSession(projectRoot, id) {
  const file = journalPath(projectRoot, id);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  const records = raw.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
  if (records.length === 0) return null;
  const last = records[records.length - 1];
  return {
    id,
    records,
    phase: last.phase,
    terminal: TERMINAL_PHASES.has(last.phase),
    // The change record carries the payload; later records only carry deltas.
    request: records.find((r) => r.phase === 'requested') || null,
    applied: records.find((r) => r.phase === 'applied') || null,
  };
}

export function has(projectRoot, id) {
  return fs.existsSync(journalPath(projectRoot, id));
}

export function listSessions(projectRoot) {
  const dir = sessionsDir(projectRoot);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.jsonl'))
    .map((n) => readSession(projectRoot, n.slice(0, -'.jsonl'.length)))
    .filter(Boolean);
}

/** Sessions that still need something from someone. */
export function listOpenSessions(projectRoot) {
  return listSessions(projectRoot).filter((s) => !s.terminal);
}
