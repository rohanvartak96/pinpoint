# Pinpoint

**Point at something on your running site. Say what's wrong with it. It gets fixed in real source.**

A [Claude Code](https://code.claude.com) skill. Hover to highlight, click to select, type what should change, hit Go. Claude edits the actual file, your page reloads onto the change, and a **Before / After** toggle lets you compare the real page in both states before you keep or revert it.

One element, one comment, one change.

```
┌─────────────────────────────────────────────┐
│  h1#hero-title  496×92                      │  ← hover tooltip
│  ╭───────────────────────────────────────╮  │
│  │  Hi, I'm Rohan.                       │  │  ← click to lock
│  ╰───────────────────────────────────────╯  │
│  ┌───────────────────────────────────────┐  │
│  │ make this two lines and tighter       │  │  ← say what should change
│  │                         Cancel   Go   │  │
│  └───────────────────────────────────────┘  │
└─────────────────────────────────────────────┘

   Applied to index.html   [ Before | After ]   Keep   Revert
```

## Install

```
/plugin marketplace add rohanvartak96/pinpoint
/plugin install pinpoint@pinpoint
/reload-plugins
```

Then, in a project with a web page:

```
/pinpoint:pinpoint
```

<details>
<summary>Alternative: install as a plain skill (shorter <code>/pinpoint</code>)</summary>

```bash
git clone https://github.com/rohanvartak96/pinpoint.git ~/.claude/skills/pinpoint
```

It loads on the next session and is invoked as `/pinpoint`. Update with `git -C ~/.claude/skills/pinpoint pull`.

</details>

**Requires** Node.js 18+ (for built-in `fetch`) and a browser. No `npm install` — there are no runtime dependencies.

## What it does

You keep a dev server running as usual. Pinpoint injects a small overlay script into your HTML entry point, and runs a localhost helper that carries events between the browser and Claude.

| Step | What happens |
|---|---|
| **Pick** | Hover paints a highlight and a tag tooltip (`h1#hero-title 496×92`). Arrow keys widen or narrow the selection. Clicking a link selects it instead of navigating. |
| **Comment** | A field docks to the selection. `⌘↵` sends. |
| **Go** | The element's HTML, computed styles, resolved CSS custom properties, and a screenshot go to Claude, along with ranked guesses at where it lives in source. |
| **Review** | Your page reloads onto the change — anchored so the element you're looking at doesn't move. Toggle **Before / After**, then **Keep** or **Revert**. |

`Space` toggles Before/After, `Enter` keeps, `Backspace` reverts.

Nothing is left behind: stopping Pinpoint removes the injected script tag from every file it wrote.

## Design decisions

**Snapshot-based review, not preview wrappers.** Claude edits the real file; Pinpoint copies the bytes first. Accept drops the copy, revert restores it. Nothing is ever parsed or spliced, so HTML, JSX, Svelte, and Astro all behave identically — and a rejected change leaves the file byte-identical to how it started.

**Both sides of the toggle are the real page.** Flipping rewrites the working tree and reloads, so Before and After both reflow, respond to the viewport, and honour the cascade. An earlier version showed Before as a pinned screenshot; a raster can't reflow and sits misaligned exactly when the edit changed geometry — which is when you most need to compare.

**Reverts are guarded.** If a file changed after Pinpoint wrote it, restoring would destroy that work, so the revert refuses and hands you the decision instead.

**Reloads are anchored.** The overlay restores the picked element's offset from the top of the viewport, not `scrollY` — an edit that changes the height of anything above it shifts every absolute scroll value, so restoring `scrollY` lands slightly wrong.

## Supported projects

| Works | Notes |
|---|---|
| Static HTML | The main case. No HMR needed — Pinpoint watches files and reloads for you. |
| Vite / React / Vue SPA | Injects into `index.html`. |
| Next.js | App Router (`app/layout.tsx`) and Pages (`pages/_document.tsx`). |
| Astro | Root layout. |

**Not yet supported:** SvelteKit, Nuxt, and TanStack Start. They server-render the document shell, so a raw `<script>` in the entry template doesn't reliably execute. Pinpoint detects these and refuses with the exact snippet to place manually, rather than injecting a tag that silently never runs.

## Configuration

Written automatically on first run at `.pinpoint/config.json`:

```json
{
  "files": ["index.html", "public/**/*.html"],
  "exclude": [],
  "insertBefore": "</body>",
  "commentSyntax": "html",
  "port": 8410
}
```

Everything Pinpoint writes lives under `.pinpoint/` and is self-ignoring — sessions, screenshots, and pre-edit snapshots never reach your git history.

If the overlay never appears but the boot reported success, a Content Security Policy is probably blocking it: allow `http://localhost:8410` in `script-src` and `connect-src`.

## Cost

~200 tokens always-on, ~2.5k when invoked. Check with `claude plugin details pinpoint`.

## Limits worth knowing

- **Element-to-source matching is ranked, not certain.** Repeated sibling components score a tie, and Pinpoint reports the tie rather than guessing — Claude breaks it with surrounding context. Projects that compile JSX in the browser (`style={{ }}` in source vs. `style="..."` in the DOM) defeat the text probes more often.
- **One element per request.** For exploring several directions, or a whole-page redesign, use a design skill instead.
- **Accept is final.** Keeping a change drops the stored copies. Undo after that is `git`.

## Development

```bash
node tests/e2e.mjs
```

Drives real headless Chrome over CDP with no test dependencies — Node's built-in WebSocket talks to Chrome directly. 59 checks covering the whole loop: boot, inject, pick, comment, Go, capture, edit, auto-reload, Before/After toggle, revert, cursor restoration, and byte-identical cleanup.

Test locally without installing:

```bash
claude --plugin-dir /path/to/pinpoint
```

## Licence

Apache 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

Portions of the browser overlay (element context extraction, transparent-backdrop capture) are adapted from the **impeccable** Claude Code skill, Apache 2.0. Bundles [modern-screenshot](https://github.com/qq15725/modern-screenshot) by qq15725, MIT.
