#!/usr/bin/env node
/**
 * Boot Pinpoint.
 *
 * Resolves the project root and config, starts the helper server (or adopts a
 * running one), injects the overlay, and prints a single JSON object the agent
 * reads to know where to point the browser.
 *
 * On first run in a project with no config, it writes one by detecting the
 * entry points itself. Asking the user to hand-author a config before they can
 * try the tool is a bad first minute.
 *
 * Usage:
 *   node pinpoint.mjs [--port N]
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  findProjectRoot, ensureStateDir, readJson, writeJson,
  configPath, readServerInfo, toRelative, DEFAULT_PORT,
} from './lib/paths.mjs';
import { resolveTargets } from './pinpoint-inject.mjs';

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Detection order matters: the most specific shell wins, because a Next.js app
 * also has an index.html somewhere in public/ that is not the real entry.
 */
const ENTRY_CANDIDATES = [
  { file: 'app/layout.tsx', files: ['app/layout.tsx'], syntax: 'jsx', framework: 'Next.js (App Router)' },
  { file: 'src/app/layout.tsx', files: ['src/app/layout.tsx'], syntax: 'jsx', framework: 'Next.js (App Router)' },
  { file: 'pages/_document.tsx', files: ['pages/_document.tsx'], syntax: 'jsx', framework: 'Next.js (Pages)' },
  { file: 'src/app.html', files: ['src/app.html'], syntax: 'html', framework: 'SvelteKit' },
  { file: 'index.html', files: ['index.html'], syntax: 'html', framework: 'Vite / static' },
];

function detectConfig(projectRoot) {
  for (const candidate of ENTRY_CANDIDATES) {
    if (fs.existsSync(path.join(projectRoot, candidate.file))) {
      return {
        files: candidate.files,
        exclude: [],
        insertBefore: '</body>',
        commentSyntax: candidate.syntax,
        port: DEFAULT_PORT,
        _framework: candidate.framework,
      };
    }
  }
  // No known shell: fall back to every HTML file the project serves. A glob
  // means new pages are picked up without editing the config.
  const anyHtml = ['index.html', '*.html', 'public/**/*.html', 'src/**/*.html'];
  return {
    files: anyHtml, exclude: [], insertBefore: '</body>',
    commentSyntax: 'html', port: DEFAULT_PORT, _framework: 'static HTML',
  };
}

function ensureConfig(projectRoot) {
  const existing = readJson(configPath(projectRoot));
  if (existing) return { config: existing, created: false };

  const detected = detectConfig(projectRoot);
  const framework = detected._framework;
  delete detected._framework;
  writeJson(configPath(projectRoot), detected);
  return { config: detected, created: true, framework };
}

/** Start the helper detached so it outlives this process. */
function startServer(projectRoot, port) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(SCRIPTS_DIR, 'pinpoint-server.mjs'), 'start', '--port', String(port)], {
      cwd: projectRoot,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      // The server prints its record as one JSON line once listening.
      const line = out.split('\n').find((l) => l.trim().startsWith('{'));
      if (line) {
        try {
          const info = JSON.parse(line);
          // Detach fully: an open pipe to the child keeps THIS process's event
          // loop alive forever, so the boot would print its result and then
          // hang instead of returning the shell.
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          resolve(info);
        } catch { /* keep buffering until the line is complete */ }
      }
    });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('exit', (code) => {
      if (code !== 0) {
        let parsed = null;
        try { parsed = JSON.parse(err.trim().split('\n').pop()); } catch { /* raw stderr below */ }
        reject(Object.assign(new Error(parsed?.message || err.trim() || `server exited ${code}`), {
          code: parsed?.error,
        }));
      }
    });

    setTimeout(() => reject(new Error('server did not report readiness within 10s')), 10_000).unref();
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const portIdx = argv.indexOf('--port');
  const projectRoot = findProjectRoot(process.cwd());
  ensureStateDir(projectRoot);

  const { config, created, framework } = ensureConfig(projectRoot);
  const port = portIdx !== -1 ? parseInt(argv[portIdx + 1], 10) : (config.port || DEFAULT_PORT);

  // Adopt a live server rather than fighting it for the port. Re-running the
  // boot is the natural thing to do after a reload, and it should be cheap.
  let record = readServerInfo(projectRoot);
  let reused = Boolean(record);
  if (!record) {
    let info;
    try {
      info = await startServer(projectRoot, port);
    } catch (err) {
      console.log(JSON.stringify({
        ok: false,
        error: err.code || 'server_start_failed',
        message: err.message,
        ...(err.code === 'port_in_use'
          ? { hint: `Port ${port} is busy. Another Pinpoint may be running from a different directory, or something else holds it. Retry with --port ${port + 1}.` }
          : {}),
      }, null, 2));
      process.exit(1);
    }
    record = { projectRoot, info };
    reused = false;
  }

  // Inject with the live server's port and token, which may differ from the
  // config when a server was adopted or --port was passed.
  let injectResult;
  try {
    const raw = execFileSync('node', [
      path.join(SCRIPTS_DIR, 'pinpoint-inject.mjs'),
      '--port', String(record.info.port),
      '--token', record.info.token,
    ], { cwd: projectRoot, encoding: 'utf-8' });
    injectResult = JSON.parse(raw);
  } catch (err) {
    let parsed = null;
    try { parsed = JSON.parse(err.stdout || ''); } catch { /* fall through to raw */ }
    console.log(JSON.stringify({
      ok: false,
      error: parsed?.error || 'inject_failed',
      ...(parsed || { message: err.message }),
      configPath: toRelative(projectRoot, configPath(projectRoot)),
    }, null, 2));
    process.exit(1);
  }

  const pageFiles = injectResult.injected.filter((f) => /\.(html?|astro)$/.test(f));

  console.log(JSON.stringify({
    ok: true,
    projectRoot,
    serverPort: record.info.port,
    reusedServer: reused,
    configCreated: created,
    ...(created ? { detectedFramework: framework } : {}),
    injected: injectResult.injected,
    skipped: injectResult.skipped,
    // The pages the user can actually open. `serverPort` is the helper, never
    // the app: opening it shows nothing.
    pageFiles,
    scriptsPath: SCRIPTS_DIR,
    next: 'Open the app URL that serves one of pageFiles in a browser, then start the poll loop.',
  }, null, 2));

  // The detached helper is deliberately still running; this process is done.
  process.exit(0);
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, error: 'boot_failed', message: err.message }, null, 2));
  process.exit(1);
});
