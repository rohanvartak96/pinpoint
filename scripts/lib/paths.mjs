/**
 * Path + state resolution for Pinpoint.
 *
 * Everything Pinpoint writes lives under `.pinpoint/` at the project root:
 *
 *   .pinpoint/config.json          project config (files to inject, port)
 *   .pinpoint/server.json          running server record (port, token, pid)
 *   .pinpoint/inject-journal.json  what the last inject wrote, so remove heals
 *   .pinpoint/sessions/<id>.jsonl  append-only session journal
 *   .pinpoint/shots/<id>.png       staged element screenshots
 *   .pinpoint/snapshots/<id>/      pre-edit file bytes, for discard
 *
 * The project root is found by walking up for a marker (.git, package.json)
 * and pinning it in the server record, so a helper invoked from a subdirectory
 * cannot fork state into a second `.pinpoint/`.
 */

import fs from 'node:fs';
import path from 'node:path';

export const STATE_DIR = '.pinpoint';
export const DEFAULT_PORT = 8410;

const ROOT_MARKERS = ['.git', 'package.json', 'deno.json', '.pinpoint'];

/**
 * Walk up from `startDir` looking for a project-root marker. Falls back to
 * `startDir` itself when nothing is found (a bare directory of HTML files is
 * a legitimate Pinpoint target).
 */
export function findProjectRoot(startDir = process.cwd()) {
  let dir = path.resolve(startDir);
  const { root } = path.parse(dir);
  while (true) {
    for (const marker of ROOT_MARKERS) {
      if (fs.existsSync(path.join(dir, marker))) return dir;
    }
    if (dir === root) return path.resolve(startDir);
    dir = path.dirname(dir);
  }
}

export function stateDir(projectRoot) {
  return path.join(projectRoot, STATE_DIR);
}

export function configPath(projectRoot) {
  return path.join(stateDir(projectRoot), 'config.json');
}

export function serverInfoPath(projectRoot) {
  return path.join(stateDir(projectRoot), 'server.json');
}

export function injectJournalPath(projectRoot) {
  return path.join(stateDir(projectRoot), 'inject-journal.json');
}

export function sessionsDir(projectRoot) {
  return path.join(stateDir(projectRoot), 'sessions');
}

export function shotsDir(projectRoot) {
  return path.join(stateDir(projectRoot), 'shots');
}

export function snapshotsDir(projectRoot) {
  return path.join(stateDir(projectRoot), 'snapshots');
}

export function ensureStateDir(projectRoot) {
  const dir = stateDir(projectRoot);
  fs.mkdirSync(dir, { recursive: true });
  // Pinpoint state is machine-local scratch: sessions, screenshots, and
  // pre-edit snapshots. None of it belongs in the user's history, and a
  // self-ignoring directory means we never touch their .gitignore.
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  return dir;
}

export function readJson(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

export function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n');
}

/**
 * Read the server record and verify the process is actually alive. A stale
 * record (server killed without cleanup) is worse than no record: every
 * helper would try to talk to a dead port and hang.
 */
export function readServerInfo(cwd = process.cwd()) {
  const projectRoot = findProjectRoot(cwd);
  const info = readJson(serverInfoPath(projectRoot));
  if (!info || !info.port || !info.token) return null;
  if (info.pid && !isProcessAlive(info.pid)) return null;
  return { projectRoot, info };
}

export function isProcessAlive(pid) {
  try {
    // Signal 0 performs the permission + existence check without delivering.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Project-root-relative path with forward slashes, for wire + display. */
export function toRelative(projectRoot, filePath) {
  return path.relative(projectRoot, filePath).split(path.sep).join('/');
}
