#!/usr/bin/env node
/**
 * Insert or remove the Pinpoint overlay <script> tag in the project's HTML
 * entry points.
 *
 * Every inject records what it wrote to `.pinpoint/inject-journal.json`, so a
 * later remove heals files even if the working directory changed, the config
 * was edited, or a crash left the tag behind. Removing by journal rather than
 * by re-deriving the file list is the difference between "clean" and "why is
 * there a script tag in my repo".
 *
 * Usage:
 *   node pinpoint-inject.mjs --port 8410 --token abc123
 *   node pinpoint-inject.mjs --remove
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  findProjectRoot, readJson, writeJson, configPath, injectJournalPath, toRelative,
} from './lib/paths.mjs';

const MARKER = 'pinpoint-live';

/** Never instrumented, regardless of what the config says. */
const HARD_EXCLUDE = ['node_modules', '.git', '.pinpoint'];

/**
 * Shells that server-render the document, where a raw <script> in the entry
 * template does not reliably execute. Rather than inject something that
 * quietly never runs, detect and explain.
 */
const SSR_SHELLS = [
  {
    file: 'svelte.config.js', name: 'SvelteKit',
    // Only these entries are the server-rendered shell. A plain Vite+Svelte
    // SPA also has svelte.config.js but injects into index.html perfectly
    // well, so refusing on the config file alone would block it for nothing.
    entries: ['src/app.html'],
    hint: 'add the tag to a dev-only root component in src/routes/+layout.svelte',
  },
  {
    file: 'nuxt.config.ts', name: 'Nuxt', entries: ['app.vue', 'app/app.vue'],
    hint: 'add the tag from a dev-only .client.ts plugin',
  },
  {
    file: 'nuxt.config.js', name: 'Nuxt', entries: ['app.vue', 'app/app.vue'],
    hint: 'add the tag from a dev-only .client.ts plugin',
  },
  {
    file: 'src/routes/__root.tsx', name: 'TanStack Start', entries: ['src/routes/__root.tsx'],
    hint: 'add the tag to a dev-only component rendered from src/routes/__root.tsx',
  },
];

// ---------------------------------------------------------------------------
// Glob matching
// ---------------------------------------------------------------------------

/** `**` spans segments, `*` stays inside one, `?` is a single character. */
function globToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` may match zero segments, so the slash is part of the option.
        if (pattern[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

function matchesAny(relPath, patterns) {
  return patterns.some((p) => globToRegExp(p).test(relPath));
}

function walkFiles(projectRoot) {
  const out = [];
  (function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (HARD_EXCLUDE.includes(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile()) {
        out.push(toRelative(projectRoot, path.join(dir, entry.name)));
      }
    }
  })(projectRoot);
  return out;
}

export function resolveTargets(projectRoot, config) {
  const patterns = config.files || [];
  const exclude = config.exclude || [];
  const all = walkFiles(projectRoot);
  return all.filter((rel) => matchesAny(rel, patterns) && !matchesAny(rel, exclude));
}

// ---------------------------------------------------------------------------
// Tag construction
// ---------------------------------------------------------------------------

function scriptTag(port, token, syntax) {
  const src = `http://localhost:${port}/pinpoint.js?token=${encodeURIComponent(token)}`;
  // `defer` so the overlay initializes after the page's own DOM exists;
  // data-pinpoint is what removal keys on when the journal is unavailable.
  const tag = `<script defer src="${src}" data-${MARKER}="1"></script>`;
  const [open, close] = syntax === 'jsx'
    ? [`{/* ${MARKER}:start */}`, `{/* ${MARKER}:end */}`]
    : [`<!-- ${MARKER}:start -->`, `<!-- ${MARKER}:end -->`];
  return [open, tag, close];
}

/** Match a previously injected block in either comment syntax. */
function injectedBlockRegExp() {
  return new RegExp(
    `[ \\t]*(?:<!--|\\{/\\*)\\s*${MARKER}:start\\s*(?:-->|\\*/\\})[\\s\\S]*?` +
    `(?:<!--|\\{/\\*)\\s*${MARKER}:end\\s*(?:-->|\\*/\\})[ \\t]*\\n?`,
    'g',
  );
}

export function stripInjected(content) {
  return content.replace(injectedBlockRegExp(), '');
}

function syntaxForFile(relPath, configured) {
  if (configured) return configured;
  return /\.(jsx|tsx)$/.test(relPath) ? 'jsx' : 'html';
}

/**
 * Insert the block immediately above the anchor line, matching that line's
 * indentation on every line of the block. Getting this wrong leaves a ragged
 * diff in the user's source, which reads as carelessness even though it works.
 */
function insertTag(content, anchor, lines) {
  const idx = content.lastIndexOf(anchor);
  if (idx === -1) return null;
  const lineStart = content.lastIndexOf('\n', idx) + 1;
  const indent = content.slice(lineStart, idx).match(/^[ \t]*/)[0];
  const block = lines.map((line) => indent + line).join('\n') + '\n';
  return content.slice(0, lineStart) + block + content.slice(lineStart);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * A server-rendered document shell this build does not support. Returns the
 * shell only when the project actually uses it AND the resolved targets point
 * at its entry template — injecting a raw <script> there produces a tag that
 * never executes, which is worse than an honest refusal.
 */
function detectSsrShell(projectRoot, targets) {
  for (const shell of SSR_SHELLS) {
    if (!fs.existsSync(path.join(projectRoot, shell.file))) continue;
    const hitsEntry = targets.length === 0
      || targets.some((t) => shell.entries.includes(t));
    if (hitsEntry) return shell;
  }
  return null;
}

function inject(projectRoot, port, token) {
  const config = readJson(configPath(projectRoot));
  if (!config) return { ok: false, error: 'config_missing', path: toRelative(projectRoot, configPath(projectRoot)) };
  if (!Array.isArray(config.files) || config.files.length === 0) {
    return { ok: false, error: 'config_invalid', message: 'config.files must be a non-empty array' };
  }

  const targets = resolveTargets(projectRoot, config);

  // Check before writing, not only when nothing matched: a SvelteKit project
  // whose src/app.html exists would otherwise get a tag that silently never
  // runs, and the user would be left debugging an overlay that never appears.
  const shell = detectSsrShell(projectRoot, targets);
  if (shell) {
    return {
      ok: false,
      error: 'ssr_shell_unsupported',
      framework: shell.name,
      message: `${shell.name} server-renders its document shell, so a raw <script> in the entry template will not run reliably. Pinpoint does not ship an adapter for it yet.`,
      manualTag: `<script defer src="http://localhost:${port}/pinpoint.js?token=${token}"></script>`,
      hint: shell.hint,
    };
  }

  if (targets.length === 0) {
    return { ok: false, error: 'no_targets', message: 'config.files matched no files', files: config.files };
  }

  const anchor = config.insertBefore || '</body>';
  const written = [];
  const skipped = [];

  for (const rel of targets) {
    const abs = path.join(projectRoot, rel);
    let content;
    try { content = fs.readFileSync(abs, 'utf-8'); } catch { skipped.push({ file: rel, reason: 'unreadable' }); continue; }

    // Always strip first: re-injecting with a new port or token must replace
    // the old tag, never stack a second one.
    const clean = stripInjected(content);
    const tag = scriptTag(port, token, syntaxForFile(rel, config.commentSyntax));
    const next = insertTag(clean, anchor, tag);
    if (next === null) {
      skipped.push({ file: rel, reason: `anchor ${anchor} not found` });
      continue;
    }
    fs.writeFileSync(abs, next);
    written.push(rel);
  }

  writeJson(injectJournalPath(projectRoot), {
    port, files: written, at: new Date().toISOString(),
  });

  if (written.length === 0) {
    return { ok: false, error: 'anchor_not_found', anchor, skipped };
  }
  return { ok: true, injected: written, skipped, anchor };
}

function remove(projectRoot) {
  const journalPath = injectJournalPath(projectRoot);
  const journalled = readJson(journalPath, null);
  const config = readJson(configPath(projectRoot), {});

  // Union of what we recorded writing and what the config currently resolves
  // to: the journal covers files the config no longer names, the config covers
  // a journal lost to a wiped state dir.
  const candidates = new Set([
    ...(journalled?.files || []),
    ...(config.files ? resolveTargets(projectRoot, config) : []),
  ]);

  const cleaned = [];
  for (const rel of candidates) {
    const abs = path.join(projectRoot, rel);
    let content;
    try { content = fs.readFileSync(abs, 'utf-8'); } catch { continue; }
    if (!content.includes(MARKER)) continue;
    fs.writeFileSync(abs, stripInjected(content));
    cleaned.push(rel);
  }

  try { fs.rmSync(journalPath, { force: true }); } catch { /* already gone */ }
  return { ok: true, cleaned };
}

// ---------------------------------------------------------------------------

function main(argv) {
  const projectRoot = findProjectRoot(process.cwd());
  const arg = (name) => {
    const idx = argv.indexOf(name);
    return idx !== -1 ? argv[idx + 1] : undefined;
  };

  let result;
  if (argv.includes('--remove')) {
    result = remove(projectRoot);
  } else {
    const port = parseInt(arg('--port') || '0', 10);
    const token = arg('--token');
    if (!port || !token) {
      console.error('Usage: pinpoint-inject.mjs --port PORT --token TOKEN | --remove');
      process.exit(1);
    }
    result = inject(projectRoot, port, token);
  }

  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}

export { inject, remove, scriptTag };
