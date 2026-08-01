---
name: pinpoint
description: Use when the user wants to point at something on a running web page and have it changed — live in-browser editing, "let me click the thing I want fixed", visual pick-and-comment feedback on a dev server, or iterating on a page element by element. Starts a picker in the browser: the user hovers to highlight, clicks to select, types what should change, and the change is written to real source with an in-browser Before/After review. For static HTML, Vite/SPA, Next.js, and Astro projects. Not for backend work, and not for whole-page redesigns — Pinpoint changes one picked element at a time.
version: 1.0.0
user-invocable: true
argument-hint: "[target page or project]"
license: Apache-2.0
---

Pinpoint is a live loop between the user's browser and you. They pick an element, say what should change about it, and you change it in the real source. One element, one comment, one change.

## Paths

This skill can be installed in several places (`~/.claude/skills/`, a project's `.claude/skills/`, or a plugin cache), so **never hardcode its path**. Two rules:

1. The first command uses this skill's own base directory — the one you were given when the skill was invoked. Call it `$PP`.
2. Every command after that uses the absolute `scriptsPath` from the boot output. All `_instructions` payloads already carry absolute paths; use them verbatim.

## The contract

Execute in order. Every tool output may carry an `_instructions` field: it is the authoritative next step for that exact situation, with real ids and paths already substituted. **When `_instructions` conflicts with this document, `_instructions` wins** — it was computed against the actual event; this file is a general description.

1. **Boot.** `node $PP/scripts/pinpoint.mjs` — run it from the user's project directory. The output includes `scriptsPath`; use that for everything below.
2. **Open the page.** Use a `pageFiles` entry from the boot output and the app's own URL. `serverPort` is Pinpoint's helper, never the app — opening it shows nothing. If the URL is uncertain, ask once.
3. **Poll.** `node <scriptsPath>/pinpoint-poll.mjs` — run it as a **background task**; do not block the shell on it. Poll again immediately after handling every event.
4. **Handle the event**, reply, poll again.
5. **On `exit`**, clean up.

```
LOOP:
  pinpoint-poll.mjs        # blocks until the user acts
  dispatch on "type":
    "change"   → make the change; --reply done --file PATH; LOOP
    "accept"   → nothing to do; LOOP
    "discard"  → nothing to do unless _restore says otherwise; LOOP
    "timeout"  → LOOP
    "exit"     → break → cleanup
```

Chat is overhead. The user is watching the page, not the transcript. No recaps, no narrating what you are about to do, no pasting the file back. Spend the turn on the edit. On failure, one or two sentences.

## Handling `change`

Event: `{ id, comment, pageUrl, element, screenshotPath?, locate }`

1. **Read the screenshot** at `screenshotPath` first. It is the picked element as the user sees it, and the comment refers to what is in that image.

2. **The comment is the entire brief.** Do what it asks to the picked element and nothing more. The user pointed at one thing; changing its neighbours, "improving" what they did not mention, or refactoring around it is a failure even when the result is nicer. If the comment is genuinely ambiguous, make the most literal reading work rather than asking — they can pick again in three seconds.

3. **Find the source.** `event.locate` has already scanned for you:
   - `locate.confident === true` → use `locate.best`, after checking the line matches `element.outerHTML`.
   - otherwise → choose among `locate.candidates` using `element.outerHTML`, `element.parentContext`, and `pageUrl`. Repeated sibling components are the usual reason for a tie; the surrounding context breaks it.
   - **Never edit a generated file** (`dist/`, `build/`, `.next/`, `out/`, `node_modules/`). The next build silently discards the edit. `locate` already filters these; if you find the element only in a generated file, find its template or component instead.

4. **Snapshot, then edit.**
   ```bash
   node <scriptsPath>/pinpoint-snapshot.mjs --id EVENT_ID --file PATH
   ```
   This is what makes Revert and the Before/After toggle possible. Skip it and the user has nothing to compare against and nothing to revert to. Snapshot every file you are about to touch, before touching it.

5. **Match the surrounding code.** The change lands in a file the user reads. Follow the file's existing conventions — its indentation, its class-naming, its CSS custom properties (`element.cssCustomProperties` lists every token resolved on the element). Prefer the project's existing tokens over new literal values.

6. **Reply.**
   ```bash
   node <scriptsPath>/pinpoint-poll.mjs --reply EVENT_ID done --file PATH
   ```
   This reloads the user's page onto the change and shows a review bar: a **Before / After** toggle beside Keep and Revert. Both sides are rendered from real source, so the user compares the actual page in both states. If you cannot make the change, `--reply EVENT_ID error "short reason"` so the user's bar resets instead of spinning forever. Then poll again.

   The reload is automatic — **never tell the user to refresh**. The helper watches the instrumented files and pushes a reload over SSE, anchored so the picked element holds its position on screen. That covers projects with no HMR, which is most static sites.

## Handling `accept` / `discard`

Both are already fully resolved by the time you see them — accept drops the stored copies, discard restores the file in-process. You do not act on them; you just poll again.

The one exception is a blocked revert. If `_restore.error === 'file_changed_since_write'`, the file changed after Pinpoint wrote it, so restoring would destroy whatever landed in between. Do not restore it yourself. Show the user what differs and let them choose.

## Recovery

```bash
node <scriptsPath>/pinpoint-status.mjs
```

Run this before guessing whenever the loop looks stuck, a poll was missed, or the chat was interrupted. It works with the helper down — the journal under `.pinpoint/sessions/` is the canonical record — and its `summary` field names the specific next command.

## Exit and cleanup

The user ends the session by saying so, clicking Exit, or closing the tab.

```bash
node <scriptsPath>/pinpoint-server.mjs stop
```

Stops the helper and removes the injected script tag from every file it wrote. Kill any background poll first. Nothing Pinpoint added should survive a stop.

## Setup

The boot writes `.pinpoint/config.json` itself on first run, detecting the entry point. It only needs a human when it reports:

- `ssr_shell_unsupported` — SvelteKit, Nuxt, and TanStack Start server-render their document shell, so a raw `<script>` there does not reliably execute. Pinpoint has no adapter for these yet. Give the user the `manualTag` and `hint` from the payload and let them place it.
- `no_targets` — `config.files` matched nothing. Show the user the config path and the patterns; do not silently rewrite their config.
- `port_in_use` — another Pinpoint is running elsewhere. Retry with `--port`.

If the overlay never appears and the boot reported success, suspect a Content Security Policy: the project must allow `http://localhost:8410` in `script-src` and `connect-src`.

## What Pinpoint is not

It changes one picked element per request. A user asking to redesign a whole page, explore several directions, or audit a site wants a design skill instead — Pinpoint has no variants, no design review, and no critique pass. Say so plainly and switch rather than making twenty small changes in a row.
