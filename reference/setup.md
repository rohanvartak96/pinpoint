# Pinpoint setup

Read this only when the boot reports a setup error. The normal path needs no configuration: `pinpoint.mjs` detects the entry point and writes the config itself on first run.

## Config

`.pinpoint/config.json`:

```json
{
  "files": ["index.html", "public/**/*.html"],
  "exclude": [],
  "insertBefore": "</body>",
  "commentSyntax": "html",
  "port": 8410
}
```

`files` names **the files the browser actually loads**, as literal paths or globs (`**` spans segments, `*` stays within one, `?` is one character; paths are project-root-relative with forward slashes). `exclude` skips what a `files` glob would otherwise catch — email templates, fixtures. `commentSyntax` is `html` or `jsx`; it is inferred per file from the extension when omitted.

`**/node_modules/**` and `**/.git/**` are hard-excluded and cannot be overridden. Instrumenting third-party code is never what anyone meant.

## Entry points by framework

| Project | `files` | `insertBefore` | `commentSyntax` |
|---|---|---|---|
| Static HTML | `["index.html"]` or `["**/*.html"]` | `</body>` | `html` |
| Vite / React / Vue SPA | `["index.html"]` | `</body>` | `html` |
| Next.js (App Router) | `["app/layout.tsx"]` | `</body>` | `jsx` |
| Next.js (Pages) | `["pages/_document.tsx"]` | `</body>` | `jsx` |
| Astro | `["src/layouts/<root>.astro"]` | `</body>` | `html` |
| Multi-page site | `["public/**/*.html"]` | `</body>` | `html` |

Prefer a glob for multi-page sites so new pages are instrumented without editing the config.

For sites built by a generator, the injected tag lives only until the next build. Re-run `pinpoint.mjs` after each one. Edits are unaffected — they go to true source, not to the generated output.

## Unsupported: server-rendered shells

SvelteKit, Nuxt, and TanStack Start render their document shell on the server, so a raw `<script>` in the entry template does not reliably execute. Pinpoint detects these and refuses rather than writing a tag that silently never runs.

The refusal payload carries `manualTag` and `hint`. Hand both to the user; placing it correctly is a decision about their app's structure, not something to guess at. SvelteKit wants a dev-only root component from `+layout.svelte`; Nuxt wants a dev-only `.client.ts` plugin; TanStack Start wants a dev-only component rendered from `__root.tsx`.

## Content Security Policy

If the boot succeeded but no overlay appears, the project's dev CSP is almost certainly blocking the helper. The page needs `http://localhost:8410` in both `script-src` (to load the overlay) and `connect-src` (to post events and hold the SSE stream).

Pinpoint does not patch CSP configuration automatically. Show the user which directives need the origin and let them decide — a dev-only allowance guarded by `NODE_ENV === "development"` is the usual shape:

```js
const pinpointDev = process.env.NODE_ENV === "development" ? ["http://localhost:8410"] : [];
```

## Port conflicts

The default is `8410`; impeccable's live mode uses `8400`, so both can run against the same page. On `port_in_use`, another Pinpoint is already running — probably from a different project directory. Either stop it, or boot with `--port 8411`.
