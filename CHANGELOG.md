# Changelog

## 1.0.0

First release.

### The loop
- **Pick** — hover highlight with a tag tooltip, arrow-key DOM walk, click to lock. Clicking a link selects it instead of navigating.
- **Comment** — a field docked to the selection; `⌘↵` sends.
- **Go** — sends the element's HTML, computed styles, resolved CSS custom properties, and a screenshot, plus ranked guesses at the source location.
- **Review** — a Before/After toggle beside Keep and Revert, both sides rendered from real source.

### Behaviour worth calling out
- **Automatic reloads.** The helper watches instrumented files and pushes a reload over SSE, so projects without HMR — most static sites — need no manual refresh. Also covers edits made by hand in an editor.
- **Anchored reloads.** Restores the picked element's viewport offset rather than `scrollY`, so an edit that changes the height of anything above it doesn't shift the page under you.
- **Guarded reverts.** A file that changed after Pinpoint wrote it refuses the restore rather than destroying that work.
- **Byte-exact reverts.** Snapshot-based rather than marker-based, so nothing is ever parsed or spliced and a rejected change leaves the file identical to how it started.
- **Clean exit.** Stopping removes the injected script tag from every file it wrote and restores the page's cursor.

### Supported
Static HTML, Vite/SPA, Next.js (App Router and Pages), Astro.

SvelteKit, Nuxt, and TanStack Start are detected and refused with a manual-install snippet — they server-render the document shell, where a raw `<script>` would not reliably execute.

### Testing
59 end-to-end checks driving real headless Chrome over CDP, with no test dependencies.
