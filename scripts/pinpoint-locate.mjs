#!/usr/bin/env node
/**
 * Element → source candidates.
 *
 * This is a fast path, not an oracle. It scans source files for markers taken
 * from the picked element and returns ranked candidates; the agent decides.
 * That division matters: naive matching is defeated by repeated sibling
 * components, `className` vs `class`, and interpolated templates, and a
 * confident wrong answer costs more than no answer. Nothing here ever edits.
 *
 * The generated-file guard is not advisory. Editing a build artifact appears
 * to work until the next rebuild silently discards it, so generated paths are
 * dropped from the candidate list entirely.
 *
 * Usage:
 *   node pinpoint-locate.mjs --tag h1 --id hero --classes "title,big" --text "Hello"
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findProjectRoot, readJson, configPath, toRelative } from './lib/paths.mjs';

/** Directories whose contents are outputs, not sources. */
const GENERATED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit',
  '.output', '.vercel', '.netlify', 'coverage', '.cache', '.parcel-cache',
  'vendor', '__pycache__', '.pinpoint',
]);

const SOURCE_EXTENSIONS = new Set([
  '.html', '.htm', '.jsx', '.tsx', '.js', '.ts', '.vue', '.svelte', '.astro',
  '.php', '.erb', '.hbs', '.ejs', '.pug', '.mdx',
]);

const MAX_FILES = 800;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export function isGeneratedPath(relPath) {
  return relPath.split('/').some((segment) => GENERATED_DIRS.has(segment));
}

function collectSourceFiles(projectRoot, extraExclude = []) {
  const files = [];
  const excluded = new Set(extraExclude);

  function walk(dir) {
    if (files.length >= MAX_FILES) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= MAX_FILES) return;
      const abs = path.join(dir, entry.name);
      const rel = toRelative(projectRoot, abs);
      if (entry.isDirectory()) {
        if (GENERATED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(abs);
      } else if (entry.isFile()) {
        if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
        if (excluded.has(rel) || isGeneratedPath(rel)) continue;
        files.push(abs);
      }
    }
  }

  walk(projectRoot);
  return files;
}

/** Escape a string for literal use inside a RegExp. */
function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build the ranked search probes. Order is the ranking: an id is near-unique,
 * a distinctive class is strong, a text snippet is decent but breaks on
 * interpolation, and tag alone is close to worthless (hence its low weight).
 */
function buildProbes(element) {
  const probes = [];
  if (element.id) {
    probes.push({
      weight: 100,
      reason: 'id match',
      // Matches HTML `id="x"` and JSX `id="x"` alike.
      re: new RegExp(`\\bid\\s*=\\s*["'\`]${escapeRe(element.id)}["'\`]`),
    });
  }
  for (const cls of (element.classes || []).slice(0, 4)) {
    if (!cls || cls.length < 3) continue;
    probes.push({
      weight: 40,
      reason: `class "${cls}"`,
      // class= or className=, value anywhere in the attribute's word list.
      re: new RegExp(`class(?:Name)?\\s*=\\s*["'\`][^"'\`]*\\b${escapeRe(cls)}\\b`),
    });
  }
  const text = (element.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  if (text.length >= 6) {
    // Source may wrap or re-indent text, so match on words rather than the
    // exact run of whitespace the browser reported.
    probes.push({
      weight: 35,
      reason: 'text match',
      re: new RegExp(text.split(' ').map(escapeRe).join('\\s+')),
    });
  }
  if (element.tagName) {
    probes.push({
      weight: 5,
      reason: `<${element.tagName}>`,
      re: new RegExp(`<${escapeRe(element.tagName)}\\b`, 'i'),
    });
  }
  return probes;
}

/**
 * Score every source file line-by-line. A line scores the sum of the probes it
 * satisfies, so a line carrying both the id and the text beats one carrying
 * only the tag.
 */
export function locateElement(projectRoot, element, pageUrl = null) {
  if (!element) return { confident: false, candidates: [], error: 'no element context' };

  const config = readJson(configPath(projectRoot), {});
  const files = collectSourceFiles(projectRoot, config.exclude || []);
  const probes = buildProbes(element);
  if (probes.length === 0) {
    return { confident: false, candidates: [], error: 'element had no searchable markers' };
  }

  // A page URL usually names its own file; matches there outrank the rest.
  const urlHint = pageUrl ? path.basename(pageUrl.split('?')[0].split('#')[0]) : null;

  const candidates = [];
  for (const abs of files) {
    let content;
    try {
      const stat = fs.statSync(abs);
      if (stat.size > MAX_FILE_BYTES) continue;
      content = fs.readFileSync(abs, 'utf-8');
    } catch { continue; }

    const rel = toRelative(projectRoot, abs);
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let score = 0;
      const reasons = [];
      for (const probe of probes) {
        if (probe.re.test(line)) { score += probe.weight; reasons.push(probe.reason); }
      }
      // A tag-only hit is noise; require at least one real marker.
      if (score <= 5) continue;
      if (urlHint && rel.endsWith(urlHint)) score += 15;
      candidates.push({ file: rel, line: i + 1, score, reason: reasons.join(' + '), text: line.trim().slice(0, 120) });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const top = candidates.slice(0, 8);
  const best = top[0] || null;
  const runnerUp = top[1] || null;

  // Confident only when one candidate is both strong on its own and clearly
  // ahead of the next. A near-tie is exactly the repeated-sibling case, where
  // picking either one is a coin flip the agent should resolve with context.
  const confident = Boolean(
    best && best.score >= 100 && (!runnerUp || best.score >= runnerUp.score * 1.5),
  );

  return { confident, best, candidates: top, scanned: files.length };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const arg = (name) => {
    const idx = argv.indexOf(name);
    return idx !== -1 ? argv[idx + 1] : undefined;
  };
  const projectRoot = findProjectRoot(process.cwd());
  const element = {
    tagName: arg('--tag'),
    id: arg('--id'),
    classes: (arg('--classes') || '').split(',').map((c) => c.trim()).filter(Boolean),
    textContent: arg('--text'),
  };
  console.log(JSON.stringify(locateElement(projectRoot, element, arg('--page-url')), null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
