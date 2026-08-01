# Pinpoint — working notes

A Claude Code skill for live in-browser editing. The user picks an element on a running page, says what should change, and the change is written to real source with an in-browser Before/After review.

`README.md` is for users. `reference/protocol.md` is the wire contract and the mechanism. **This file is what you need in order to change the code without breaking it.**

## Hard constraints

- **No runtime dependencies.** Nothing in `scripts/` may `require`/`import` anything outside Node's stdlib. The only third-party code is `scripts/vendor/modern-screenshot.umd.js`, vendored and served to the browser. Users install this with zero `npm install`; keep it that way.
- **Node 18+** at runtime (built-in `fetch`, `AbortSignal.timeout`). The test harness additionally needs Node 22+ for global `WebSocket`.
- **Never hardcode the install path.** Scripts resolve siblings from `import.meta.url`; `SKILL.md` uses the invocation base directory for the first command and the boot's `scriptsPath` thereafter. This skill runs from `~/.claude/skills/`, a project `.claude/skills/`, **and** a versioned plugin cache (`~/.claude/plugins/cache/pinpoint/pinpoint/<version>/`). A hardcoded path breaks every install path but one.
- **Leave no trace.** Stopping must remove the injected script tag from every file it wrote and restore the page's cursor. The e2e suite asserts the fixture is byte-identical to pristine after a stop.

## Architecture

Three processes:

| Piece | File | Role |
|---|---|---|
| Overlay | `scripts/pinpoint-browser.js` | picker, comment bar, capture, review bar. Injected into the user's page. |
| Helper | `scripts/pinpoint-server.mjs` | serves the overlay, queues events, watches files, journals sessions. Localhost, token-gated. |
| Bridge | `scripts/pinpoint-poll.mjs` | the agent blocks here; prints one JSON event per pickup. |

The helper is **not** the user's dev server. Wire protocol and event shapes live in `reference/protocol.md`.

`scripts/lib/instructions.mjs` builds the `_instructions` field attached to every event. This is the primary steering mechanism for the agent — a reference doc read once decays over a long session, while an instruction computed against the actual event carries real ids and paths. **When behaviour changes, update `instructions.mjs` first**; `SKILL.md` is the general description and explicitly loses to `_instructions` when they disagree.

## Invariants — each of these has a test, and each was a real bug

1. **Keep from the Before view keeps the CHANGE.** The user may be looking at the original when they decide. `dropSnapshot()` puts the file back on the after side *before* deleting the copies, or accepting silently keeps the opposite of what was asked.
2. **The revert guard accepts either known version.** Toggling to Before legitimately leaves the original content on disk. `restoreSnapshot()` treats the file as "ours" if it matches the before **or** after hash, and refuses only on a third value — which is a genuine outside edit that a restore would destroy.
3. **`preventDefault` on every space keydown, repeats included.** Guarding with `!e.repeat` lets auto-repeat through and the page scrolls away while the user is comparing.
4. **The reload push is sent before the `applied` status.** Otherwise the browser paints a review bar that a reload throws away a moment later.
5. **Reloads restore the element's viewport offset, not `scrollY`.** An edit that changes the height of anything above the picked element shifts every absolute scroll value.
6. **The browser re-derives review state from the server on load.** An applied change usually reloads the page, which destroys the document holding the SSE connection, so the "applied" push is routinely lost. `localStorage` holds only *which* session to ask about; `GET /session` is the truth. A 404 means the session is gone — clear it, do not revive it.
7. **Capture is sized to the element's ink, not its border box.** A tight `line-height` overflows the box; a box-sized capture slices the descenders off.
8. **Picking mode persists across reloads.** Every applied change reloads; without this the user re-arms the picker before every single edit.

## Approaches already tried and rejected

Do not reintroduce these without new evidence.

- **Screenshot-based Before/After.** v0 pinned the Go-time screenshot over the element to show "before". A raster cannot reflow, cannot respond to the viewport, and has to fall back to a floating panel exactly when the edit changed geometry — which is when a comparison matters most. Replaced by storing both source versions and rewriting the working tree, so both sides are the real page. The reasoning "fake the past, not the future" was sound about not *simulating* the after; the conclusion was wrong, because storing two file copies is cheap and makes both sides genuine.
- **Marker/wrapper-based preview** (impeccable's approach: splice `data-*` wrapper divs and scoped CSS into source, then "carbonize"). Unnecessary here because Pinpoint produces exactly one change, not N variants. Snapshots mean nothing is ever parsed or spliced, so HTML/JSX/Svelte/Astro all behave identically.
- **Closed shadow root** for the overlay chrome. CSS isolation is identical either way, and an open root is inspectable in devtools and drivable by tests. Closing it only defends against a hostile host page, which is not the threat model for a tool you point at your own dev server.

## File map

```
SKILL.md                       the contract the agent follows
reference/protocol.md          wire protocol, mechanism, rationale
reference/setup.md             config schema, framework table, CSP
scripts/pinpoint.mjs           boot: resolve config, start helper, inject
scripts/pinpoint-server.mjs    helper HTTP + SSE + file watcher
scripts/pinpoint-poll.mjs      agent bridge (long poll + --reply)
scripts/pinpoint-inject.mjs    script-tag insert/remove + inject journal
scripts/pinpoint-locate.mjs    element -> ranked source candidates
scripts/pinpoint-snapshot.mjs  before/after copies, side switching, guards
scripts/pinpoint-status.mjs    recovery: what state is this in
scripts/pinpoint-browser.js    the overlay (single file, no build step)
scripts/lib/                   paths, event schema, journal, instructions
demo/index.html                the page used to record the README demo
```

Everything Pinpoint writes at runtime goes under the target project's `.pinpoint/` (self-ignoring).

## Testing

```bash
node tests/e2e.mjs
```

59 checks driving real headless Chrome over CDP — no test dependencies, Node's built-in `WebSocket` talks to Chrome directly. Covers boot, inject, pick, link-does-not-navigate, compose, a real Go click, capture quality, auto-reload, Before/After toggle, Keep-from-Before, anchored scroll, revert byte-exactness, cursor restoration, and byte-identical cleanup.

Notes for adding tests:

- **Guard against vacuous assertions.** The anchored-scroll test asserts the document height *actually changed* and that `scrollY` was *actually compensated* — without those, it would pass trivially if the anchoring silently broke.
- The harness stops any leftover helper first; a running one would be adopted by the boot and inherit a queue the test never created.
- It wipes `/tmp/pinpoint-e2e-profile` each run, or a stale `localStorage` session leaks between runs.
- A failing check is not automatically a code bug. One failure was the *test's* premise being wrong: adding `<br>` to a headline that already wrapped to two lines does not change its height, so pinning inline was correct. Check the assumption before changing the code.

## Releasing

The version appears in **three** places and they must agree:

- `SKILL.md` frontmatter `version:`
- `.claude-plugin/plugin.json` `"version"`
- `.claude-plugin/marketplace.json` `plugins[0].version`

Then:

```bash
claude plugin validate . --strict     # must pass clean
node tests/e2e.mjs                    # must be green
git tag -a vX.Y.Z -m "Pinpoint X.Y.Z" && git push origin main --tags
```

Users on an installed plugin only receive updates when `version` is bumped — a commit alone does nothing for them.

To verify an install end to end the way a user experiences it:

```bash
claude plugin marketplace add rohanvartak96/pinpoint
claude plugin install pinpoint@pinpoint --scope user
claude plugin details pinpoint
```

Installed skills are namespaced, so the plugin invocation is `/pinpoint:pinpoint`. A `git clone` into `~/.claude/skills/pinpoint` gives the shorter `/pinpoint`.

## Known gaps — candidates for 1.1

Open issues:

- **[#1](https://github.com/rohanvartak96/pinpoint/issues/1) Booting from a subdirectory reports `no_targets`.** Project-root detection walks up to the git root; entry-point detection never probes the directory the user is standing in. A first-run failure, which is the worst kind.
- **[#2](https://github.com/rohanvartak96/pinpoint/issues/2) `locate` lets test fixtures compete with the live page.** No notion that `tests/`, `fixtures/`, `demo/` are unlikely to be what is being served. Wants a soft penalty, distinct from the existing hard `GENERATED_DIRS` exclusion.

Not yet built:

- **SSR shells** — SvelteKit, Nuxt, TanStack Start. Detected and refused with a manual snippet rather than injected, because a raw `<script>` in a server-rendered document shell does not reliably execute. Each needs a dedicated adapter.
- **Accept is final.** Keeping drops the stored copies, so undo after that is `git`. Keeping snapshots until session exit, or an undo-last, would close this.
- **CSP** is documented troubleshooting, not an auto-patcher.
- **Multi-element or batched picks.** Deliberately out of scope for v1 — one element, one comment, one change. Reconsider only with a clear reason.

## Style

Match the surrounding code. Comments explain **why**, especially where the obvious approach is wrong — most comments in this codebase exist because something failed in testing, and deleting them invites the same failure back. Prefer a named constant over a magic number where the number encodes a real constraint (`PER_REQUEST_TIMEOUT_MS` is below undici's non-configurable 300s header cap; `CAPTURE_BLEED` covers glyph overflow).
