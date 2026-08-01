#!/usr/bin/env node
/**
 * Pinpoint helper server.
 *
 * A small localhost HTTP server that sits between the injected browser overlay
 * and the agent's poll bridge. It is NOT the user's dev server; it only serves
 * the overlay script and carries events.
 *
 *   GET  /pinpoint.js   the overlay, token-gated
 *   POST /events        browser → queue (change | accept | discard | exit)
 *   POST /shot          browser → staged element PNG
 *   GET  /sse           browser ← status and reload pushes
 *   GET  /poll          agent   ← next queued event (long poll, leased)
 *   POST /poll          agent   → reply to a leased event
 *   GET  /session       browser ← journal phase, for post-reload reconciliation
 *   GET  /status        introspection for pinpoint-status.mjs
 *   POST /stop          shut down
 *
 * Usage:
 *   node pinpoint-server.mjs start [--port N]
 *   node pinpoint-server.mjs stop [--keep-inject]
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  findProjectRoot, ensureStateDir, readJson, writeJson,
  serverInfoPath, configPath, shotsDir, injectJournalPath, readServerInfo, toRelative,
  DEFAULT_PORT,
} from './lib/paths.mjs';
import { validateEvent, normalizeEvent, isValidStatusPhase, SESSION_OPENING_TYPES } from './lib/event-schema.mjs';
import * as journal from './lib/journal.mjs';
import { instructionsForEvent } from './lib/instructions.mjs';
import { locateElement } from './pinpoint-locate.mjs';
import { restoreSnapshot, dropSnapshot, setPreviewSide, currentSide } from './pinpoint-snapshot.mjs';
import { stripInjected } from './pinpoint-inject.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_SHOT_BYTES = 12 * 1024 * 1024;
const DEFAULT_POLL_TIMEOUT_MS = 270_000;
const DEFAULT_LEASE_MS = 600_000;

const state = {
  projectRoot: null,
  port: null,
  token: null,
  server: null,
  /** [{ event, leaseUntil, seq }] */
  pendingEvents: [],
  nextSeq: 1,
  /** Long-polling agents waiting for an event. */
  waitingPolls: [],
  /** Connected browser SSE clients. */
  sseClients: new Set(),
  lastPollAt: 0,
  /** fs.watch handles on the instrumented files. */
  watchers: [],
  /** A file changed while an agent held a lease; reload once it reports done. */
  reloadPendingAfterApply: false,
};

// ---------------------------------------------------------------------------
// Event queue
// ---------------------------------------------------------------------------

function enqueue(event) {
  // Dedupe by (id, type): a double-clicked accept must not queue twice.
  const duplicate = state.pendingEvents.some(
    (entry) => entry.event.id === event.id && entry.event.type === event.type,
  );
  if (duplicate) return;
  state.pendingEvents.push({ event, leaseUntil: 0, seq: state.nextSeq++ });
  flushWaitingPolls();
}

function nextAvailable(now = Date.now()) {
  return state.pendingEvents
    .filter((entry) => entry.leaseUntil <= now)
    .sort((a, b) => a.seq - b.seq)[0] || null;
}

function flushWaitingPolls() {
  while (state.waitingPolls.length > 0) {
    const entry = nextAvailable();
    if (!entry) return;
    const poll = state.waitingPolls.shift();
    poll.resolve(leaseEvent(entry, poll.leaseMs));
  }
}

/**
 * Hand an event to an agent. The lease means a crashed or killed agent does
 * not strand the event forever: it becomes available again when the lease
 * expires, and the browser's own state is unaffected.
 */
function leaseEvent(entry, leaseMs) {
  entry.leaseUntil = Date.now() + leaseMs;
  const event = { ...entry.event };

  if (event.type === 'change') {
    journal.append(state.projectRoot, event.id, 'picked_up');
    // Resolve the element to source here rather than in the browser: this
    // process has the filesystem, and doing it at lease time keeps it off
    // the Go path where the user is watching.
    try {
      event.locate = locateElement(state.projectRoot, event.element, event.pageUrl);
    } catch (err) {
      event.locate = { confident: false, candidates: [], error: err.message };
    }
  }

  if (event.type === 'accept') {
    event._drop = dropSnapshot(state.projectRoot, event.id);
    journal.append(state.projectRoot, event.id, 'accepted');
  }

  if (event.type === 'discard') {
    // Restore deterministically in-process. The agent is told what happened
    // rather than asked to do it, so a dead agent cannot leave a change the
    // user explicitly rejected sitting in their source.
    event._restore = restoreSnapshot(state.projectRoot, event.id);
    journal.append(state.projectRoot, event.id, 'discarded', {
      restored: event._restore.ok === true,
      ...(event._restore.error ? { error: event._restore.error } : {}),
    });
    // The revert rewrote source; the page must go back to showing the
    // original. The watcher would catch this too, but broadcasting here makes
    // the revert feel immediate instead of debounce-delayed.
    if (event._restore.ok) {
      broadcast({ type: 'reload', reason: 'reverted', id: event.id });
    }
  }

  event._instructions = instructionsForEvent(event, {
    scriptsPath: SCRIPTS_DIR,
    projectRoot: state.projectRoot,
  });
  return event;
}

function resolveEvent(id, type) {
  const idx = state.pendingEvents.findIndex(
    (entry) => entry.event.id === id && (!type || entry.event.type === type),
  );
  if (idx === -1) return null;
  return state.pendingEvents.splice(idx, 1)[0];
}

// ---------------------------------------------------------------------------
// SSE — server → browser (status + reload)
// ---------------------------------------------------------------------------

function broadcast(message) {
  const payload = `data: ${JSON.stringify(message)}\n\n`;
  for (const client of state.sseClients) {
    try { client.write(payload); } catch { state.sseClients.delete(client); }
  }
}

// ---------------------------------------------------------------------------
// File watching
//
// A project with HMR pushes source changes into the page on its own. A plain
// static site (python http.server, `serve`, GitHub Pages locally) does not, so
// an edit sits on disk while the browser shows stale DOM and the user has to
// reload by hand. Watching the instrumented files closes that gap, and it
// covers edits the user makes in their own editor too — not just Pinpoint's.
// ---------------------------------------------------------------------------

const RELOAD_DEBOUNCE_MS = 250;

function watchedFiles() {
  const record = readJson(injectJournalPath(state.projectRoot));
  return (record?.files || []).map((rel) => path.join(state.projectRoot, rel));
}

/**
 * True when the only difference between two versions of a file is Pinpoint's
 * own injected block. Boot injects while the server is already running, and
 * stop strips the tag again; neither is a content change the user should be
 * reloaded for.
 */
function differsOnlyByInjection(before, after) {
  if (before === null || after === null) return false;
  return stripInjected(before) === stripInjected(after);
}

function startFileWatcher() {
  const files = watchedFiles();
  for (const abs of files) {
    let previous;
    try { previous = fs.readFileSync(abs, 'utf-8'); } catch { continue; }

    let timer = null;
    let watcher;
    try {
      watcher = fs.watch(abs, () => {
        clearTimeout(timer);
        // Editors write in bursts (truncate, then write); debouncing collapses
        // a save into one reload instead of two or three.
        timer = setTimeout(() => {
          let current;
          try { current = fs.readFileSync(abs, 'utf-8'); } catch { return; }
          if (current === previous) return;
          if (differsOnlyByInjection(previous, current)) { previous = current; return; }
          previous = current;
          onWatchedFileChanged(toRelative(state.projectRoot, abs));
        }, RELOAD_DEBOUNCE_MS);
      });
    } catch { continue; }

    watcher.on('error', () => { /* file replaced or removed; the next boot re-watches */ });
    state.watchers.push(watcher);
  }
}

function onWatchedFileChanged(relPath) {
  // While an agent holds a leased change, its edit is mid-flight and may land
  // in several writes. Reloading on each one would flash the page repeatedly
  // and could show a half-written state, so hold the reload until the agent
  // reports done — see the `applied` branch of the poll reply.
  const midEdit = state.pendingEvents.some(
    (entry) => entry.event.type === 'change' && entry.leaseUntil > Date.now(),
  );
  if (midEdit) { state.reloadPendingAfterApply = true; return; }
  broadcast({ type: 'reload', reason: 'file_changed', file: relPath });
}

function stopFileWatchers() {
  for (const watcher of state.watchers) {
    try { watcher.close(); } catch { /* already closed */ }
  }
  state.watchers = [];
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function json(res, code, body) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body));
}

function authorized(url, req) {
  const token = url.searchParams.get('token');
  return token === state.token;
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('payload too large'), { code: 'TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function handler(req, res) {
  const url = new URL(req.url, `http://localhost:${state.port}`);
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  // --- Overlay script ---
  if (p === '/pinpoint.js' && req.method === 'GET') {
    // Token-gated: the assembled body embeds the token, which unlocks every
    // other route. Serving it open would let any local page drive the session.
    if (!authorized(url, req)) { res.writeHead(401); res.end('Unauthorized'); return; }
    let body;
    try {
      body = assembleOverlay();
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Failed to assemble overlay: ' + err.message);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      // Re-read from disk each request and forbid caching: during development
      // a cached overlay silently breaks every subsequent session.
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(body);
    return;
  }

  // --- Vendored capture library, loaded lazily by the overlay ---
  if (p === '/vendor/modern-screenshot.umd.js' && req.method === 'GET') {
    if (!authorized(url, req)) { res.writeHead(401); res.end('Unauthorized'); return; }
    try {
      const body = fs.readFileSync(path.join(SCRIPTS_DIR, 'vendor', 'modern-screenshot.umd.js'));
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('capture library unavailable: ' + err.message);
    }
    return;
  }

  // --- Browser → events ---
  if (p === '/events' && req.method === 'POST') {
    readBody(req).then((buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString('utf-8')); } catch {
        json(res, 400, { error: 'invalid JSON' });
        return;
      }
      if (msg.token !== state.token) { json(res, 401, { error: 'unauthorized' }); return; }

      const error = validateEvent(msg);
      if (error) { json(res, 400, { error }); return; }

      const event = normalizeEvent(msg);

      if (event.type === 'exit') {
        enqueue({ ...event, id: 'exit0000' });
        json(res, 200, { ok: true });
        return;
      }

      // Only a `change` may create a session. Anything else referencing an
      // unknown id is a browser carrying state from another project (two
      // apps sharing a localhost port across time) — reject it so the
      // overlay can drop its stale local state instead of wedging.
      const known = journal.has(state.projectRoot, event.id);
      if (!known && !SESSION_OPENING_TYPES.has(event.type)) {
        json(res, 404, { error: 'unknown_session', id: event.id });
        return;
      }

      if (event.type === 'change') {
        journal.append(state.projectRoot, event.id, 'requested', {
          comment: event.comment,
          pageUrl: event.pageUrl,
          tagName: event.element?.tagName,
          screenshotPath: event.screenshotPath || null,
        });
      }

      enqueue(event);
      json(res, 200, { ok: true });
    }).catch((err) => {
      json(res, err.code === 'TOO_LARGE' ? 413 : 500, { error: err.message });
    });
    return;
  }

  // --- Browser → screenshot ---
  if (p === '/shot' && req.method === 'POST') {
    if (!authorized(url, req)) { json(res, 401, { error: 'unauthorized' }); return; }
    const eventId = url.searchParams.get('eventId');
    if (!eventId || !/^[a-z0-9]{8}$/.test(eventId)) {
      json(res, 400, { error: 'invalid eventId' });
      return;
    }
    if ((req.headers['content-type'] || '').toLowerCase() !== 'image/png') {
      json(res, 415, { error: 'Content-Type must be image/png' });
      return;
    }
    readBody(req, MAX_SHOT_BYTES).then((buf) => {
      const dir = shotsDir(state.projectRoot);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${eventId}.png`);
      fs.writeFileSync(file, buf);
      json(res, 200, { path: toRelative(state.projectRoot, file) });
    }).catch((err) => {
      json(res, err.code === 'TOO_LARGE' ? 413 : 500, { error: err.message });
    });
    return;
  }

  // --- Browser → review toggle ---
  // Rewrites the working tree to one side of the change and reloads. Both
  // states are the real page, rendered by the real browser: no screenshot can
  // reflow, respond to the viewport, or stay aligned when geometry changes.
  if (p === '/preview' && req.method === 'POST') {
    readBody(req).then((buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString('utf-8')); } catch {
        json(res, 400, { error: 'invalid JSON' });
        return;
      }
      if (msg.token !== state.token) { json(res, 401, { error: 'unauthorized' }); return; }
      const { id, side } = msg;
      if (!id || !journal.has(state.projectRoot, id)) {
        json(res, 404, { error: 'unknown_session', id });
        return;
      }
      const result = setPreviewSide(state.projectRoot, id, side);
      if (!result.ok) { json(res, 400, result); return; }
      // Suppress the watcher's own reload for this write and send one that
      // carries the side, so the overlay knows which way the toggle now sits.
      state.reloadPendingAfterApply = false;
      broadcast({ type: 'reload', reason: 'preview', id, side });
      json(res, 200, result);
    }).catch((err) => json(res, 500, { error: err.message }));
    return;
  }

  // --- Browser ← staged screenshot ---
  // The overlay captured this at Go time and lost the blob to the reload.
  // Serving it back is what makes hold-to-compare possible: the "before" is a
  // pixel record of what was actually there, not a reconstruction.
  if (p === '/shot' && req.method === 'GET') {
    if (!authorized(url, req)) { res.writeHead(401); res.end('Unauthorized'); return; }
    const eventId = url.searchParams.get('eventId');
    if (!eventId || !/^[a-z0-9]{8}$/.test(eventId)) { res.writeHead(400); res.end('Invalid eventId'); return; }
    const file = path.join(shotsDir(state.projectRoot), `${eventId}.png`);
    try {
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(body);
    } catch {
      res.writeHead(404); res.end('No screenshot for that session');
    }
    return;
  }

  // --- Browser ← SSE ---
  if (p === '/sse' && req.method === 'GET') {
    if (!authorized(url, req)) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(': connected\n\n');
    state.sseClients.add(res);
    const keepAlive = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* closed */ }
    }, 25_000);
    req.on('close', () => {
      clearInterval(keepAlive);
      state.sseClients.delete(res);
    });
    return;
  }

  // --- Agent ← poll ---
  if (p === '/poll' && req.method === 'GET') {
    if (!authorized(url, req)) { json(res, 401, { error: 'unauthorized' }); return; }
    state.lastPollAt = Date.now();
    const timeout = parseInt(url.searchParams.get('timeout') || DEFAULT_POLL_TIMEOUT_MS, 10);
    const leaseMs = parseInt(url.searchParams.get('leaseMs') || DEFAULT_LEASE_MS, 10);

    const available = nextAvailable();
    if (available) { json(res, 200, leaseEvent(available, leaseMs)); return; }

    const poll = {
      leaseMs,
      resolve(event) {
        clearTimeout(timer);
        state.lastPollAt = Date.now();
        json(res, 200, event);
      },
    };
    const timer = setTimeout(() => {
      const idx = state.waitingPolls.indexOf(poll);
      if (idx !== -1) state.waitingPolls.splice(idx, 1);
      json(res, 200, { type: 'timeout' });
    }, timeout);
    state.waitingPolls.push(poll);
    req.on('close', () => {
      clearTimeout(timer);
      const idx = state.waitingPolls.indexOf(poll);
      if (idx !== -1) state.waitingPolls.splice(idx, 1);
    });
    return;
  }

  // --- Agent → reply ---
  if (p === '/poll' && req.method === 'POST') {
    readBody(req).then((buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString('utf-8')); } catch {
        json(res, 400, { error: 'invalid JSON' });
        return;
      }
      if (msg.token !== state.token) { json(res, 401, { error: 'unauthorized' }); return; }
      const { id, status, message, file } = msg;
      if (!id || !status) { json(res, 400, { error: 'reply requires id and status' }); return; }

      const entry = resolveEvent(id);
      if (!entry) { json(res, 404, { error: 'no leased event with that id', id }); return; }

      if (entry.event.type === 'change') {
        if (status === 'done') {
          journal.append(state.projectRoot, id, 'applied', { file: file || null });
          // Order matters: tell the browser to reload FIRST, carrying the
          // session id. The overlay reloads, then reconciles against
          // /session on boot and comes back showing the review bar. Sending
          // `status` first would paint a review bar that a reload throws away
          // a moment later.
          broadcast({ type: 'reload', reason: 'applied', id, file: file || null });
          state.reloadPendingAfterApply = false;
          broadcast({ type: 'status', id, phase: 'applied', file: file || null });
        } else {
          journal.append(state.projectRoot, id, 'failed', { message: message || null });
          broadcast({ type: 'status', id, phase: 'failed', message: message || 'The change could not be applied' });
        }
      }
      json(res, 200, { ok: true });
    }).catch((err) => json(res, 500, { error: err.message }));
    return;
  }

  // --- Agent → status push (working) ---
  if (p === '/status' && req.method === 'POST') {
    readBody(req).then((buf) => {
      let msg;
      try { msg = JSON.parse(buf.toString('utf-8')); } catch {
        json(res, 400, { error: 'invalid JSON' });
        return;
      }
      if (msg.token !== state.token) { json(res, 401, { error: 'unauthorized' }); return; }
      if (!isValidStatusPhase(msg.phase)) { json(res, 400, { error: 'invalid phase' }); return; }
      broadcast({ type: 'status', id: msg.id, phase: msg.phase, message: msg.message || null });
      json(res, 200, { ok: true });
    }).catch((err) => json(res, 500, { error: err.message }));
    return;
  }

  // --- Session reconciliation ---
  // The overlay asks this on boot. A change usually reloads the page, and the
  // SSE push announcing "applied" is lost with the old document, so restoring
  // from localStorage alone would strand the user on a spinner forever. The
  // journal is the truth; the browser re-derives its state from it.
  if (p === '/session' && req.method === 'GET') {
    if (!authorized(url, req)) { json(res, 401, { error: 'unauthorized' }); return; }
    const id = url.searchParams.get('id');
    if (!id) { json(res, 400, { error: 'id required' }); return; }
    const session = journal.readSession(state.projectRoot, id);
    if (!session) { json(res, 404, { error: 'unknown_session', id }); return; }
    json(res, 200, {
      ok: true, id, phase: session.phase, terminal: session.terminal,
      file: session.applied?.file || null,
      // Which side the working tree is on, so a reloaded page can restore the
      // toggle to what the user last chose instead of guessing.
      side: session.phase === 'applied' ? currentSide(state.projectRoot, id) : 'after',
    });
    return;
  }

  // --- Introspection ---
  if (p === '/status' && req.method === 'GET') {
    if (!authorized(url, req)) { json(res, 401, { error: 'unauthorized' }); return; }
    json(res, 200, {
      ok: true,
      port: state.port,
      projectRoot: state.projectRoot,
      pendingEvents: state.pendingEvents.map((e) => ({
        id: e.event.id, type: e.event.type, leased: e.leaseUntil > Date.now(),
      })),
      browsersConnected: state.sseClients.size,
      agentPolling: state.waitingPolls.length > 0,
      lastPollAt: state.lastPollAt || null,
    });
    return;
  }

  if (p === '/stop' && req.method === 'POST') {
    if (!authorized(url, req)) { res.writeHead(401); res.end(); return; }
    json(res, 200, { ok: true });
    shutdown();
    return;
  }

  res.writeHead(404); res.end('Not found');
}

/**
 * The overlay is served as a prelude (token, port, project identity) plus the
 * browser source read fresh from disk, so editing pinpoint-browser.js only
 * needs a tab reload.
 */
function assembleOverlay() {
  const browserPath = path.join(SCRIPTS_DIR, 'pinpoint-browser.js');
  const source = fs.readFileSync(browserPath, 'utf-8');
  const prelude =
    `window.__PINPOINT_TOKEN__ = ${JSON.stringify(state.token)};\n` +
    `window.__PINPOINT_PORT__ = ${state.port};\n` +
    // localStorage is keyed by ORIGIN, and two projects routinely share a
    // localhost port across time. Saved state carries the project root so a
    // reload can tell a foreign project's leftovers from its own.
    `window.__PINPOINT_PROJECT__ = ${JSON.stringify(state.projectRoot)};\n`;
  return prelude + source;
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------

function shutdown() {
  stopFileWatchers();
  // Tell the browser before dropping the connection. Stopping the helper from
  // the CLI while a tab is still open would otherwise leave a live overlay on
  // a page whose script tag has already been removed from source — chrome and
  // a crosshair cursor that nothing is left to clean up.
  broadcast({ type: 'shutdown' });
  for (const client of state.sseClients) {
    try { client.end(); } catch { /* already gone */ }
  }
  try { fs.rmSync(serverInfoPath(state.projectRoot), { force: true }); } catch { /* nothing to clean */ }
  if (state.server) state.server.close();
  // Sockets held by long polls keep the loop alive; exit explicitly.
  setTimeout(() => process.exit(0), 50).unref();
}

async function start(argv) {
  const projectRoot = findProjectRoot(process.cwd());
  ensureStateDir(projectRoot);

  const config = readJson(configPath(projectRoot), {});
  const portArgIdx = argv.indexOf('--port');
  const port = portArgIdx !== -1
    ? parseInt(argv[portArgIdx + 1], 10)
    : (config.port || DEFAULT_PORT);

  state.projectRoot = projectRoot;
  state.port = port;
  state.token = crypto.randomBytes(16).toString('hex');

  const server = http.createServer(handler);
  state.server = server;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  writeJson(serverInfoPath(projectRoot), {
    port, token: state.token, pid: process.pid,
    projectRoot, startedAt: new Date().toISOString(),
  });

  // Re-queue anything that was in flight when a previous helper died, so a
  // server restart never asks the user to click Go again.
  for (const session of journal.listOpenSessions(projectRoot)) {
    if (session.phase === 'requested' || session.phase === 'picked_up') {
      const req = session.request;
      if (!req) continue;
      enqueue({
        type: 'change', id: session.id, comment: req.comment,
        pageUrl: req.pageUrl, element: { tagName: req.tagName },
        ...(req.screenshotPath ? { screenshotPath: req.screenshotPath } : {}),
        _requeued: true,
      });
    }
  }

  // The inject journal is written by pinpoint-inject.mjs, which the boot runs
  // just after this process reports ready. Give it a beat, then watch what it
  // recorded; a project with no journal yet simply has nothing to watch.
  setTimeout(startFileWatcher, 800).unref();

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { port, token: state.token, projectRoot };
}

function stop(argv) {
  const record = readServerInfo(process.cwd());
  const projectRoot = record?.projectRoot || findProjectRoot(process.cwd());

  if (record) {
    const { port, token } = record.info;
    try {
      execFileSync('curl', [
        '-s', '-X', 'POST', '--max-time', '3',
        `http://127.0.0.1:${port}/stop?token=${encodeURIComponent(token)}`,
      ], { stdio: 'ignore' });
    } catch { /* server may already be down; the record removal below covers it */ }
    try { fs.rmSync(serverInfoPath(projectRoot), { force: true }); } catch { /* already gone */ }
  }

  if (!argv.includes('--keep-inject')) {
    try {
      execFileSync('node', [path.join(SCRIPTS_DIR, 'pinpoint-inject.mjs'), '--remove'], {
        stdio: 'inherit', cwd: projectRoot,
      });
    } catch (err) {
      console.error('[pinpoint] inject removal failed: ' + err.message);
      console.error('[pinpoint] run: node ' + path.join(SCRIPTS_DIR, 'pinpoint-inject.mjs') + ' --remove');
    }
  }

  console.log(JSON.stringify({ ok: true, stopped: Boolean(record), projectRoot }));
}

// ---------------------------------------------------------------------------

const argv = process.argv.slice(2);
const command = argv[0] || 'start';

if (command === 'stop') {
  stop(argv);
} else if (command === 'start') {
  start(argv).then((info) => {
    console.log(JSON.stringify({ ok: true, ...info }));
  }).catch((err) => {
    const code = err.code === 'EADDRINUSE' ? 'port_in_use' : 'start_failed';
    console.error(JSON.stringify({ ok: false, error: code, message: err.message }));
    process.exit(1);
  });
} else {
  console.error(`Unknown command: ${command}\nUsage: pinpoint-server.mjs [start [--port N] | stop [--keep-inject]]`);
  process.exit(1);
}

export { state, enqueue, leaseEvent };
