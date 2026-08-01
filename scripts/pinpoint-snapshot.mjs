#!/usr/bin/env node
/**
 * Snapshot-based preview.
 *
 * Pinpoint produces exactly one change per session, so it does not need
 * impeccable's variant wrappers, scoped preview CSS, or carbonize cleanup. The
 * agent edits real source; this module copies the file's bytes immediately
 * before that write. Accept drops the copy. Discard restores it.
 *
 * The advantage over marker splicing is that nothing is ever parsed: HTML,
 * JSX, Svelte, and Astro all behave identically, and a rejected change leaves
 * the file byte-identical to how it started.
 *
 * The hazard is the reason for the hash guard below. A snapshot is only a safe
 * revert target while the file still holds exactly what Pinpoint wrote. If
 * anything else touched it in between — the user, a formatter, another agent —
 * restoring would silently destroy that work. In that case we refuse and hand
 * the decision back.
 *
 * Usage:
 *   node pinpoint-snapshot.mjs --id ID --file PATH        # take a snapshot
 *   node pinpoint-snapshot.mjs --id ID --seal             # store the applied version
 *   node pinpoint-snapshot.mjs --id ID --side before|after # render one side
 *   node pinpoint-snapshot.mjs --id ID --restore          # revert
 *   node pinpoint-snapshot.mjs --id ID --drop             # accept
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { findProjectRoot, snapshotsDir, readJson, writeJson, toRelative } from './lib/paths.mjs';

function sessionDir(projectRoot, id) {
  return path.join(snapshotsDir(projectRoot), id);
}

function manifestPath(projectRoot, id) {
  return path.join(sessionDir(projectRoot, id), 'manifest.json');
}

export function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * Copy `file` aside before the agent edits it. Idempotent per (session, file):
 * calling twice keeps the ORIGINAL copy, so an agent that edits, re-reads, and
 * snapshots again cannot overwrite the pristine bytes with its own output.
 */
export function takeSnapshot(projectRoot, id, file) {
  const abs = path.resolve(projectRoot, file);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: 'file_not_found', file };
  }
  const rel = toRelative(projectRoot, abs);
  const dir = sessionDir(projectRoot, id);
  fs.mkdirSync(dir, { recursive: true });

  const manifest = readJson(manifestPath(projectRoot, id), { id, files: [] });
  const existing = manifest.files.find((f) => f.file === rel);
  if (existing) {
    return { ok: true, file: rel, alreadySnapshotted: true, copy: existing.copy };
  }

  // Flatten the path so nested sources cannot collide or escape the dir.
  const copyName = rel.replace(/[^a-zA-Z0-9._-]/g, '_');
  const copyPath = path.join(dir, copyName);
  fs.copyFileSync(abs, copyPath);

  manifest.files.push({
    file: rel,
    copy: toRelative(projectRoot, copyPath),
    originalHash: hashFile(abs),
    // Filled in by sealSnapshot once the agent's edit has landed.
    writtenHash: null,
  });
  writeJson(manifestPath(projectRoot, id), manifest);

  return { ok: true, file: rel, copy: toRelative(projectRoot, copyPath) };
}

/**
 * Record what each file looks like now that the agent has written it, and keep
 * a copy of that version alongside the original.
 *
 * Holding BOTH versions is what makes the review toggle possible: flipping
 * between them rewrites the real file, so the browser renders each state for
 * real rather than showing a picture of one. A screenshot can only ever
 * approximate — it cannot reflow, cannot respond to the viewport, and pins
 * badly the moment geometry changes.
 */
export function sealSnapshot(projectRoot, id) {
  const manifest = readJson(manifestPath(projectRoot, id));
  if (!manifest) return { ok: false, error: 'no_snapshot' };
  const dir = sessionDir(projectRoot, id);
  for (const entry of manifest.files) {
    const abs = path.resolve(projectRoot, entry.file);
    if (!fs.existsSync(abs)) { entry.writtenHash = null; continue; }
    const afterName = path.basename(entry.copy) + '.after';
    const afterPath = path.join(dir, afterName);
    fs.copyFileSync(abs, afterPath);
    entry.afterCopy = toRelative(projectRoot, afterPath);
    entry.writtenHash = hashFile(abs);
  }
  manifest.side = 'after';
  writeJson(manifestPath(projectRoot, id), manifest);
  return { ok: true, files: manifest.files.map((f) => f.file) };
}

/**
 * Put the working tree on one side of the change so the page can be rendered
 * as it was, or as it now is. Idempotent, and only ever writes bytes this
 * session already produced.
 */
export function setPreviewSide(projectRoot, id, side) {
  if (side !== 'before' && side !== 'after') {
    return { ok: false, error: 'invalid_side', side };
  }
  const manifest = readJson(manifestPath(projectRoot, id));
  if (!manifest) return { ok: false, error: 'no_snapshot' };

  const switched = [];
  for (const entry of manifest.files) {
    const source = side === 'before' ? entry.copy : entry.afterCopy;
    if (!source) continue;
    const abs = path.resolve(projectRoot, entry.file);
    const from = path.resolve(projectRoot, source);
    if (!fs.existsSync(from)) continue;
    // Skip a write when the file already holds this side, so toggling twice
    // does not churn the file watcher for nothing.
    const wanted = hashFile(from);
    if (fs.existsSync(abs) && hashFile(abs) === wanted) continue;
    fs.copyFileSync(from, abs);
    switched.push(entry.file);
  }

  manifest.side = side;
  writeJson(manifestPath(projectRoot, id), manifest);
  return { ok: true, side, switched, files: manifest.files.map((f) => f.file) };
}

export function currentSide(projectRoot, id) {
  const manifest = readJson(manifestPath(projectRoot, id));
  return manifest?.side || 'after';
}

/**
 * Revert every file in the session. Refuses when a file no longer matches what
 * Pinpoint wrote — see the module header.
 */
export function restoreSnapshot(projectRoot, id) {
  const manifest = readJson(manifestPath(projectRoot, id));
  if (!manifest) {
    // Nothing was ever snapshotted: the agent failed before writing, or the
    // session predates the snapshot. There is nothing to undo.
    return { ok: true, restored: [], nothingToRestore: true };
  }

  // Check every file before touching any of them: a partial revert across a
  // multi-file change is worse than a refused one.
  //
  // The file is "ours" if it holds EITHER version we produced — the review
  // toggle legitimately leaves it on the before side. Anything else means a
  // third party edited it, and restoring would destroy that work.
  for (const entry of manifest.files) {
    const abs = path.resolve(projectRoot, entry.file);
    if (!fs.existsSync(abs)) continue;
    if (!entry.writtenHash) continue;
    const current = hashFile(abs);
    const known = current === entry.writtenHash || current === entry.originalHash;
    if (!known) {
      return {
        ok: false,
        error: 'file_changed_since_write',
        file: entry.file,
        snapshotPath: entry.copy,
      };
    }
  }

  const restored = [];
  for (const entry of manifest.files) {
    const abs = path.resolve(projectRoot, entry.file);
    const copy = path.resolve(projectRoot, entry.copy);
    if (!fs.existsSync(copy)) continue;
    fs.copyFileSync(copy, abs);
    restored.push(entry.file);
  }

  fs.rmSync(sessionDir(projectRoot, id), { recursive: true, force: true });
  return { ok: true, restored, file: restored[0] || null };
}

/**
 * Accept: the change becomes permanent and the copies are garbage.
 *
 * Crucially, this first puts the file back on the AFTER side. The user may
 * have been looking at the before state when they hit Keep, and dropping the
 * copies at that moment would make the original permanent instead — silently
 * keeping the opposite of what they asked for.
 */
export function dropSnapshot(projectRoot, id) {
  const manifest = readJson(manifestPath(projectRoot, id));
  let restoredSide = null;
  if (manifest && manifest.side === 'before') {
    const result = setPreviewSide(projectRoot, id, 'after');
    restoredSide = result.ok ? 'after' : null;
  }
  fs.rmSync(sessionDir(projectRoot, id), { recursive: true, force: true });
  return {
    ok: true,
    files: manifest ? manifest.files.map((f) => f.file) : [],
    ...(restoredSide ? { switchedToAfter: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const projectRoot = findProjectRoot(process.cwd());
  const idIdx = argv.indexOf('--id');
  const id = idIdx !== -1 ? argv[idIdx + 1] : null;
  if (!id) {
    console.error('Usage: pinpoint-snapshot.mjs --id ID [--file PATH | --seal | --restore | --drop]');
    process.exit(1);
  }

  let result;
  if (argv.includes('--restore')) {
    result = restoreSnapshot(projectRoot, id);
  } else if (argv.includes('--drop')) {
    result = dropSnapshot(projectRoot, id);
  } else if (argv.includes('--seal')) {
    result = sealSnapshot(projectRoot, id);
  } else if (argv.includes('--side')) {
    result = setPreviewSide(projectRoot, id, argv[argv.indexOf('--side') + 1]);
  } else {
    const fileIdx = argv.indexOf('--file');
    const file = fileIdx !== -1 ? argv[fileIdx + 1] : null;
    if (!file) {
      console.error('--file PATH is required when taking a snapshot');
      process.exit(1);
    }
    result = takeSnapshot(projectRoot, id, file);
  }

  console.log(JSON.stringify(result));
  if (!result.ok) process.exit(1);
}

// Only run the CLI when invoked directly; the server imports this module.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
