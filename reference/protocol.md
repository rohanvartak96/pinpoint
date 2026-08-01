# Pinpoint protocol

Reference for the wire contract and the moving parts. [SKILL.md](../SKILL.md) is the loop you actually follow; this is what to read when something behaves unexpectedly.

## Three processes

| Piece | Where | Role |
|---|---|---|
| Overlay | `pinpoint-browser.js`, injected into the page | picker, comment bar, capture, review bar |
| Helper | `pinpoint-server.mjs` on `localhost:8410` | serves the overlay, queues events, journals sessions |
| Bridge | `pinpoint-poll.mjs` | blocks until an event arrives, prints it as JSON |

The helper is not the user's dev server. It serves `/pinpoint.js`, `/events`, `/shot`, `/sse`, `/poll`, `/session`, `/status`, `/stop` — nothing renders there.

## Events

All are token-gated on localhost.

```
change   browser→agent  { id, comment, pageUrl, element, screenshotPath?, locate }
accept   browser→agent  { id, _drop }
discard  browser→agent  { id, _restore }
exit     browser→agent  { }
status   server→browser (SSE) { id, phase: working|applied|failed, message? }
reload   server→browser (SSE) { reason: applied|reverted|preview|file_changed, id?, side? }
preview  browser→server  POST /preview { id, side: before|after }
```

Ids are 8 lowercase alphanumeric characters. They name journal files and snapshot directories, so the server rejects anything else outright.

`element` carries `tagName`, `id`, `classes`, `textContent`, `outerHTML` (10k cap), a computed-style subset, `parentContext`, `boundingRect`, and `cssCustomProperties` — every CSS custom property resolved on that element, which is how you infer the project's tokens with no design documentation to read.

## Why snapshots instead of preview wrappers

Impeccable's live mode renders three variants at once, so it must splice wrapper divs and scoped preview CSS into source and later "carbonize" the winner into permanent form.

Pinpoint produces exactly one change, so it needs none of that. You edit real source; the helper copies the file's bytes first. Accept deletes the copy; discard restores it. Nothing is ever parsed, so HTML, JSX, Svelte, and Astro all behave identically, and a rejected change leaves the file byte-identical.

**The hash guard.** A snapshot is only a safe revert target while the file still holds exactly what Pinpoint wrote. `pinpoint-poll.mjs --reply done` seals the post-write hash; discard compares before restoring and refuses on a mismatch, because restoring over someone else's edit would silently destroy it. A refused revert surfaces as `_restore.error === 'file_changed_since_write'` and is a decision for the user, not for you.

## Session journal

`.pinpoint/sessions/<id>.jsonl`, append-only. The last line is the session's current phase:

```
requested → picked_up → applied → accepted | discarded
                     ↘ failed
```

This is canonical durable state. The server restores unfinished sessions into its queue on restart, so a helper crash never asks the user to click Go again. The browser also re-derives its own state from it on load — see below.

## Why the browser asks the server what happened

An applied change usually reloads the page. That destroys the document holding the SSE connection, so the "applied" push is routinely lost. If the overlay trusted only its saved `localStorage` state, the user would come back to a spinner that never resolves.

Instead the saved record is just a pointer to *which* session to ask about. On load the overlay calls `GET /session?id=…` and takes the journal's word for the phase. A `404` means the server has no such session — a wiped state directory, or another project that shared the port — and the overlay drops the record rather than reviving a session that can never resolve.

## Reload, and why it is anchored

A project with HMR pushes source changes into the page itself. A plain static site does not, so without help an edit sits on disk while the browser shows stale DOM. The helper watches the instrumented files and pushes `reload` over SSE — which also covers edits the user makes by hand in their editor, not just Pinpoint's.

Two details keep it from being annoying:

- **Anchoring.** The overlay records the picked element's **offset from the top of the viewport**, not `scrollY`, and after reload scrolls so the element sits at that same offset. An edit that changes the height of anything above the element shifts every absolute scroll value, so restoring `scrollY` lands slightly wrong; restoring the viewport offset holds the element visually still. When the element no longer exists — a removal — it falls back to absolute `scrollY`, which is the honest answer.
- **Not mid-edit.** While an agent holds a leased change, its writes may land in several passes. Reloading on each would flash the page and could show a half-written file, so the watcher defers and the reload fires on the agent's `done` reply instead.

Picking mode persists across reloads in `localStorage`. Since every applied change now reloads, without that the user would re-arm the picker before every single edit.

## Before / After toggle

The review bar carries a segmented **Before / After** control next to Keep and Revert. <kbd>Space</kbd> flips it, <kbd>Enter</kbd> keeps, <kbd>Backspace</kbd> reverts.

Flipping the side POSTs to `/preview`, which rewrites the working tree from the stored copy for that side and pushes a reload. **Both states are therefore the real page, rendered by the real browser.** They reflow, respond to the viewport, and honour every cascade rule, because they are not a depiction of the page — they are the page.

An earlier version showed "before" as the Go-time screenshot pinned over the element. It was rejected in use, and the reasons generalise: a raster cannot reflow, cannot respond to a resize, and has to fall back to a floating panel the moment the edit changes geometry — which is exactly when a comparison matters most. Storing both source versions costs two file copies and removes the whole class of problem.

Two invariants the implementation must hold:

- **Keep from the Before view keeps the CHANGE.** The user may be looking at the original when they decide. Dropping the copies at that instant would make the original permanent — silently the opposite of what they asked for — so `dropSnapshot` puts the file back on the after side first.
- **The revert guard accepts either version.** The working tree legitimately holds the before content while toggled, so `restoreSnapshot` treats the file as "ours" if it matches either hash, and refuses only on a third value — which is a real outside edit.

The server owns which side is current (`GET /session` reports it), because the server is what wrote the file. A reloaded page that trusted its own saved value could label a Before render as After.

## Screenshots

Pinpoint captures on every Go and always sends the image.

This is the opposite of impeccable's generate flow, which deliberately withholds unannotated screenshots because an image of the current design biases the model against producing three genuinely different directions. Pinpoint's brief is a correction to *this* rendering, so anchoring on what the user is looking at is exactly right.

Two capture subtleties, both load-bearing:

- **Backdrop.** An element transparent up to the root has its real backdrop painted by an ancestor. Capturing the element alone drops it onto white and misrepresents the design, so the overlay finds the painting ancestor, renders that, and crops.
- **Overflow bleed.** Capture is sized to `max(borderBox, scrollSize)` plus a few pixels, not to the border box. A headline with a tight `line-height` overflows its own box; the page shows the descenders because overflow is visible, but a box-sized capture slices them off — on exactly the kind of element people pick most.

## Element to source

`pinpoint-locate.mjs` scans source files and returns ranked candidates. It is a fast path, not an oracle:

| Probe | Weight |
|---|---|
| `id="…"` match | 100 |
| distinctive class (`class=` or `className=`) | 40 each |
| text snippet, whitespace-insensitive | 35 |
| tag name | 5 |

`confident` requires the best candidate to score ≥ 100 **and** beat the runner-up by 1.5×. A near-tie is the repeated-sibling case, where picking either is a coin flip — so it reports the tie and hands you the context to break it.

Generated directories are dropped from the candidate set entirely. Editing a build artifact looks like it worked until the next rebuild discards it.

## Injection

`pinpoint-inject.mjs` writes the script tag above the configured anchor, matching the anchor line's indentation, using HTML or JSX comment syntax per file extension. Every inject records what it wrote to `.pinpoint/inject-journal.json`; removal works from that journal plus the current config, so a tag survives neither a config change nor a crash.

Server-rendered shells (SvelteKit, Nuxt, TanStack Start) are detected and **refused** rather than injected, but only when the resolved targets are that framework's entry template — a plain Vite+Svelte SPA has `svelte.config.js` too and injects into `index.html` perfectly well.

## Testing

`node tests/e2e.mjs` drives real headless Chrome over CDP with no test dependencies, through the whole loop: boot, inject, pick, comment, Go, capture, agent edit, review over SSE, reload survival, revert, and cleanliness after stop. It asserts the fixture is byte-identical to its pristine state at the end.
