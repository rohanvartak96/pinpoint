#!/usr/bin/env node
/**
 * What is Pinpoint's state right now?
 *
 * The recovery command. Run it when the chat was interrupted, a poll was
 * missed, the helper restarted, or something looks stuck — before guessing.
 * It works with the helper down, because the journal on disk is the canonical
 * record, not the server's memory.
 *
 * Usage:
 *   node pinpoint-status.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  findProjectRoot, readServerInfo, readJson, configPath,
  injectJournalPath, snapshotsDir, toRelative,
} from './lib/paths.mjs';
import * as journal from './lib/journal.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

async function serverState(info) {
  if (!info) return { running: false };
  try {
    const res = await fetch(
      `http://127.0.0.1:${info.port}/status?token=${encodeURIComponent(info.token)}`,
      { signal: AbortSignal.timeout(2500) },
    );
    if (!res.ok) return { running: false, reachable: false };
    return Object.assign({ running: true }, await res.json());
  } catch {
    // The record exists and the pid is alive, but nothing answers: a wedged
    // process, or a record left by a server that died without cleanup.
    return { running: false, reachable: false, staleRecord: true };
  }
}

/**
 * Turn an open session into the specific next action. A status command that
 * only prints state leaves the reader to work out what to do; this says it.
 */
function nextAction(session) {
  switch (session.phase) {
    case 'requested':
      return 'Queued but never picked up. Start the poll loop: pinpoint-poll.mjs';
    case 'picked_up':
      return `Leased to an agent that never replied. Either finish the edit and reply done, or reply error: pinpoint-poll.mjs --reply ${session.id} error "abandoned"`;
    case 'applied':
      return 'Edit landed; waiting on the user to keep or revert it in the browser. If the browser is gone, revert with: pinpoint-snapshot.mjs --id ' + session.id + ' --restore';
    default:
      return 'No action needed.';
  }
}

async function main() {
  const projectRoot = findProjectRoot(process.cwd());
  const record = readServerInfo(projectRoot);
  const server = await serverState(record?.info);
  const config = readJson(configPath(projectRoot));
  const injectJournal = readJson(injectJournalPath(projectRoot));

  const open = journal.listOpenSessions(projectRoot).map((s) => ({
    id: s.id,
    phase: s.phase,
    comment: s.request?.comment || null,
    file: s.applied?.file || null,
    nextAction: nextAction(s),
  }));

  // A snapshot with no open session is an orphan: a change was applied and
  // then never accepted or reverted, so the pre-edit bytes are still parked.
  const snapDir = snapshotsDir(projectRoot);
  const openIds = new Set(open.map((s) => s.id));
  const orphanSnapshots = (fs.existsSync(snapDir) ? fs.readdirSync(snapDir) : [])
    .filter((id) => !openIds.has(id));

  const report = {
    projectRoot,
    configured: Boolean(config),
    configPath: toRelative(projectRoot, configPath(projectRoot)),
    server: server.running
      ? { running: true, port: record.info.port, browsersConnected: server.browsersConnected,
          agentPolling: server.agentPolling, pendingEvents: server.pendingEvents }
      : { running: false, ...(server.staleRecord ? { staleRecord: true } : {}) },
    injectedFiles: injectJournal?.files || [],
    openSessions: open,
    orphanSnapshots,
  };

  // One plain sentence about what to do, because that is the reason anyone
  // runs this command.
  if (!config) {
    report.summary = `Not configured yet. Run: node ${SCRIPTS_DIR}/pinpoint.mjs`;
  } else if (server.staleRecord) {
    report.summary = `A server record exists but nothing answers on port ${record.info.port}. Restart with: node ${SCRIPTS_DIR}/pinpoint.mjs`;
  } else if (!server.running) {
    report.summary = `Helper is not running. Start it with: node ${SCRIPTS_DIR}/pinpoint.mjs`;
  } else if (open.length > 0) {
    report.summary = `${open.length} session(s) still open. ${open[0].nextAction}`;
  } else if (!server.agentPolling) {
    report.summary = 'Helper is up but no agent is polling. Start the poll loop so the browser\'s Go is answered.';
  } else {
    report.summary = 'Healthy: helper up, agent polling, nothing outstanding.';
  }

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
  process.exit(1);
});
