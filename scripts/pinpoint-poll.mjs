#!/usr/bin/env node
/**
 * The agent's side of the loop.
 *
 * Blocks until the browser sends an event, prints it as one line of JSON, and
 * exits. Claude Code runs this as a background task and is notified when it
 * returns.
 *
 * Usage:
 *   node pinpoint-poll.mjs                          # wait for the next event
 *   node pinpoint-poll.mjs --timeout 60000          # shorter wait (rarely wanted)
 *   node pinpoint-poll.mjs --reply ID done --file src/index.html
 *   node pinpoint-poll.mjs --reply ID error "could not find the source"
 *   node pinpoint-poll.mjs --working ID             # push a "working" status
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { readServerInfo } from './lib/paths.mjs';
import { sealSnapshot } from './pinpoint-snapshot.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

// Node's fetch (undici) enforces a 300s headers timeout that cannot be lowered
// per-request, so a single long poll cannot outlast it. Cap each request below
// that ceiling and loop to synthesize a longer wait. Learned from impeccable's
// live-poll.mjs; without it, long idle sessions fail with an opaque error.
const PER_REQUEST_TIMEOUT_MS = 270_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 600_000;

function server() {
  const record = readServerInfo(process.cwd());
  if (!record) {
    console.error(
      'No running Pinpoint server found. Start one with:\n' +
      `  node ${path.join(SCRIPTS_DIR, 'pinpoint.mjs')}`,
    );
    process.exit(1);
  }
  return record;
}

async function pollOnce(totalTimeoutMs) {
  const { info } = server();
  const deadline = Date.now() + totalTimeoutMs;

  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const chunk = Math.min(PER_REQUEST_TIMEOUT_MS, remaining);
    const url = `http://127.0.0.1:${info.port}/poll`
      + `?token=${encodeURIComponent(info.token)}`
      + `&timeout=${chunk}`;

    let res;
    try {
      res = await fetch(url);
    } catch (err) {
      // The helper went away mid-poll (stopped, crashed, machine slept).
      return { type: 'error', error: 'server_unreachable', message: err.message };
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return { type: 'error', error: body.error || `HTTP ${res.status}`, message: body.message };
    }
    const event = await res.json();
    // A timeout is the server saying "nothing yet" — keep waiting rather than
    // handing the agent a non-event to reason about.
    if (event.type !== 'timeout') return event;
  }
  return { type: 'timeout' };
}

async function reply({ id, status, message, file }) {
  const { projectRoot, info } = server();

  // Seal before telling the server the edit is done: the discard guard needs
  // to know what the file looked like as Pinpoint left it, and after this
  // point the user may click revert at any moment.
  let seal = null;
  if (status === 'done') {
    try { seal = sealSnapshot(projectRoot, id); } catch (err) { seal = { ok: false, error: err.message }; }
  }

  const res = await fetch(`http://127.0.0.1:${info.port}/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: info.token, id, status, message, file }),
  });
  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    console.error(JSON.stringify({ ok: false, ...body }));
    process.exit(1);
  }

  const result = { ok: true, id, status, ...(file ? { file } : {}) };
  if (status === 'done' && seal && !seal.ok) {
    // Not fatal — the change is applied and the user can still accept it — but
    // revert has lost its guard, so say so rather than failing silently.
    result.warning = `snapshot not sealed (${seal.error}); revert will ask before overwriting`;
  }
  console.log(JSON.stringify(result));
}

async function pushStatus(id, phase, message) {
  const { info } = server();
  await fetch(`http://127.0.0.1:${info.port}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: info.token, id, phase, message }),
  }).catch(() => { /* a status push is cosmetic; never block the agent on it */ });
  console.log(JSON.stringify({ ok: true, id, phase }));
}

// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);

function argValue(name) {
  const idx = argv.indexOf(name);
  return idx !== -1 ? argv[idx + 1] : undefined;
}

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`Usage:
  pinpoint-poll.mjs                              wait for the next browser event
  pinpoint-poll.mjs --timeout MS                 custom total wait (default 600000)
  pinpoint-poll.mjs --reply ID done --file PATH  report the change as applied
  pinpoint-poll.mjs --reply ID error "reason"    report failure; resets the bar
  pinpoint-poll.mjs --working ID                 push a "working" status`);
  process.exit(0);
}

const replyIdx = argv.indexOf('--reply');
const workingId = argValue('--working');

if (replyIdx !== -1) {
  const id = argv[replyIdx + 1];
  const status = argv[replyIdx + 2];
  if (!id || !status) {
    console.error('Usage: pinpoint-poll.mjs --reply ID <done|error> [--file PATH] [message]');
    process.exit(1);
  }
  if (status !== 'done' && status !== 'error') {
    console.error(`Unknown reply status "${status}"; expected "done" or "error".`);
    process.exit(1);
  }
  // The trailing free-text message is anything after the fixed args that is
  // not a flag or a flag value.
  const flagValues = new Set([argValue('--file')]);
  const message = argv
    .slice(replyIdx + 3)
    .filter((a) => !a.startsWith('--') && !flagValues.has(a))
    .join(' ') || undefined;

  reply({ id, status, message, file: argValue('--file') }).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  });
} else if (workingId) {
  pushStatus(workingId, 'working', argValue('--message')).catch(() => process.exit(1));
} else {
  const timeout = parseInt(argValue('--timeout') || DEFAULT_TOTAL_TIMEOUT_MS, 10);
  pollOnce(timeout).then((event) => {
    console.log(JSON.stringify(event));
  }).catch((err) => {
    console.error(JSON.stringify({ type: 'error', error: err.message }));
    process.exit(1);
  });
}
