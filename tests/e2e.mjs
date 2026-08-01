#!/usr/bin/env node
/**
 * End-to-end test for the Pinpoint loop.
 *
 * Drives a real headless Chrome over CDP (no test dependencies — Node's
 * built-in WebSocket talks to Chrome directly) through the whole cycle:
 *
 *   boot → inject → open page → pick an element → comment → Go
 *        → agent edits source → review bar → keep / revert
 *
 * Run: node tests/e2e.mjs
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.join(HERE, '..', 'scripts');
const FIXTURE = path.join(HERE, 'fixtures', 'static-html');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SITE_PORT = 8455;
const CDP_PORT = 9455;

let failures = 0;
let checks = 0;

function check(name, pass, detail) {
  checks++;
  if (pass) {
    console.log(`  ✓ ${name}`);
  } else {
    failures++;
    console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`);
  }
}

function section(name) { console.log(`\n${name}`); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Static server for the fixture
// ---------------------------------------------------------------------------

function startSite() {
  const server = http.createServer((req, res) => {
    const rel = req.url.split('?')[0].replace(/^\//, '') || 'index.html';
    const file = path.join(FIXTURE, rel);
    if (!file.startsWith(FIXTURE) || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
    const type = file.endsWith('.html') ? 'text/html' : 'text/plain';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(SITE_PORT, () => resolve(server)));
}

// ---------------------------------------------------------------------------
// Minimal CDP client
// ---------------------------------------------------------------------------

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.logs = [];
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
      if (msg.method === 'Runtime.consoleAPICalled') {
        this.logs.push({
          level: msg.params.type,
          text: msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '),
        });
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.logs.push({
          level: 'exception',
          text: msg.params.exceptionDetails.exception?.description
            || msg.params.exceptionDetails.text,
        });
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 20_000);
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || 'evaluation failed');
    }
    return res.result.value;
  }
}

async function connectChrome() {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((resolve, reject) => {
          ws.addEventListener('open', resolve, { once: true });
          ws.addEventListener('error', reject, { once: true });
        });
        return new Cdp(ws);
      }
    } catch { /* chrome still starting */ }
    await sleep(250);
  }
  throw new Error('could not connect to Chrome');
}

// ---------------------------------------------------------------------------

async function main() {
  // --- Reset fixture state ---
  // Stop any helper left over from an interrupted run: the boot would adopt
  // it, inheriting a queue this test never created.
  try {
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-server.mjs'), 'stop'], { cwd: FIXTURE, stdio: 'ignore' });
  } catch { /* nothing was running */ }
  execFileSync('node', [path.join(SCRIPTS, 'pinpoint-inject.mjs'), '--remove'], { cwd: FIXTURE, stdio: 'ignore' });
  fs.rmSync(path.join(FIXTURE, '.pinpoint', 'sessions'), { recursive: true, force: true });
  fs.rmSync(path.join(FIXTURE, '.pinpoint', 'snapshots'), { recursive: true, force: true });
  fs.rmSync(path.join(FIXTURE, '.pinpoint', 'shots'), { recursive: true, force: true });
  const pristine = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
  // A fresh browser profile each run: a leftover localStorage session from a
  // previous run is not the state a real first-open has.
  fs.rmSync('/tmp/pinpoint-e2e-profile', { recursive: true, force: true });

  const site = await startSite();
  let chrome, cdp;

  try {
    section('Boot');
    const bootRaw = execFileSync('node', [path.join(SCRIPTS, 'pinpoint.mjs')], { cwd: FIXTURE, encoding: 'utf-8' });
    const boot = JSON.parse(bootRaw);
    check('boot reports ok', boot.ok === true, bootRaw);
    check('overlay injected into index.html', boot.injected.includes('index.html'));
    const injected = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    check('script tag sits before </body>', injected.indexOf('pinpoint.js') < injected.indexOf('</body>'));

    section('Overlay boots in a real browser');
    chrome = spawn(CHROME, [
      '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
      '--no-first-run', '--no-default-browser-check',
      '--user-data-dir=/tmp/pinpoint-e2e-profile',
      '--window-size=1200,900',
      `http://localhost:${SITE_PORT}/index.html`,
    ], { stdio: 'ignore' });

    cdp = await connectChrome();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(1500);

    const active = await cdp.eval('window.__PINPOINT_ACTIVE__ === true');
    check('overlay script loaded and initialized', active === true);

    const hostPresent = await cdp.eval(`!!document.getElementById('pinpoint-root')`);
    check('chrome host element mounted', hostPresent === true);

    const shadowOpen = await cdp.eval(`!!document.getElementById('pinpoint-root').shadowRoot`);
    check('shadow root mounted (chrome isolated from host CSS)', shadowOpen === true);

    const exceptions = cdp.logs.filter((l) => l.level === 'exception');
    check('no exceptions during init', exceptions.length === 0,
      exceptions.map((e) => e.text).join('\n      '));

    section('Page integrity');
    // The overlay must not disturb the page it instruments.
    const layout = await cdp.eval(`JSON.stringify({
      h1: document.querySelector('#hero-title').getBoundingClientRect().width,
      bodyScrollW: document.body.scrollWidth,
      innerW: window.innerWidth
    })`);
    const l = JSON.parse(layout);
    check('host layout undisturbed (no horizontal overflow)', l.bodyScrollW <= l.innerW,
      `scrollWidth=${l.bodyScrollW} innerWidth=${l.innerW}`);

    section('Picking');
    const SR = `document.getElementById('pinpoint-root').shadowRoot`;

    // Click the real Pick button through real mouse events at its real
    // coordinates — the same path a user's cursor takes.
    const pickBox = await cdp.eval(`(() => {
      const btn = ${SR}.querySelector('#pp-pick');
      const r = btn.getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`);
    const pick = JSON.parse(pickBox);
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', {
        type, x: pick.x, y: pick.y, button: 'left', clickCount: 1, buttons: 1,
      });
    }
    await sleep(200);
    check('Pick toggles on', await cdp.eval(`${SR}.querySelector('#pp-pick').dataset.active === 'true'`));
    check('cursor becomes a crosshair', await cdp.eval(`document.body.style.cursor === 'crosshair'`));

    // Hover the h1 and confirm the highlight tracks it.
    const h1Box = JSON.parse(await cdp.eval(`(() => {
      const r = document.querySelector('#hero-title').getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2,
                              left: r.left, top: r.top, w: r.width, h: r.height });
    })()`));
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: h1Box.x, y: h1Box.y, buttons: 0 });
    await sleep(200);

    const hl = JSON.parse(await cdp.eval(`(() => {
      const el = ${SR}.children[1];
      const r = el.getBoundingClientRect();
      return JSON.stringify({ display: el.style.display, left: r.left, top: r.top, w: r.width, h: r.height });
    })()`));
    check('highlight is visible while hovering', hl.display === 'block');
    check('highlight aligns to the hovered element',
      Math.abs(hl.left - h1Box.left) < 3 && Math.abs(hl.w - h1Box.w) < 3,
      `highlight ${hl.left},${hl.w} vs element ${h1Box.left},${h1Box.w}`);

    const tip = await cdp.eval(`${SR}.children[2].textContent`);
    check('tooltip names the hovered element', tip.startsWith('h1#hero-title'), tip);

    section('Links must not navigate while picking');
    const ctaBox = JSON.parse(await cdp.eval(`(() => {
      const r = document.querySelector('.cta').getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`));
    const urlBefore = await cdp.eval('location.href');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: ctaBox.x, y: ctaBox.y, buttons: 0 });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: ctaBox.x, y: ctaBox.y, button: 'left', clickCount: 1, buttons: 1 });
    }
    await sleep(300);
    check('clicking a link selects it instead of navigating',
      (await cdp.eval('location.href')) === urlBefore,
      `url changed to ${await cdp.eval('location.href')}`);
    check('compose bar opened for the link',
      await cdp.eval(`${SR}.querySelector('#pp-compose-label').textContent.startsWith('a.cta')`));

    section('Compose and Go');
    // Escape out, then pick the h1 properly.
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(150);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: h1Box.x, y: h1Box.y, buttons: 0 });
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: h1Box.x, y: h1Box.y, button: 'left', clickCount: 1, buttons: 1 });
    }
    await sleep(250);
    check('h1 is now selected', await cdp.eval(`${SR}.querySelector('#pp-compose-label').textContent.startsWith('h1#hero-title')`));
    check('comment field is focused', await cdp.eval(`${SR}.activeElement && ${SR}.activeElement.tagName === 'TEXTAREA'`));
    check('Go is disabled while the comment is empty',
      await cdp.eval(`${SR}.querySelector('#pp-go').style.pointerEvents === 'none'`));

    // Type a comment with real key events.
    for (const ch of 'make it two lines') {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    }
    await sleep(200);
    check('typed comment landed in the field',
      (await cdp.eval(`${SR}.querySelector('textarea').value`)) === 'make it two lines');
    check('Go enables once there is a comment',
      await cdp.eval(`${SR}.querySelector('#pp-go').style.pointerEvents === 'auto'`));

    section('Change round trip (real Go click)');
    const serverInfo = JSON.parse(fs.readFileSync(path.join(FIXTURE, '.pinpoint', 'server.json'), 'utf-8'));

    // Start the agent's poll BEFORE clicking, exactly as the skill's loop
    // does, so the event is picked up the moment it lands.
    const pollProc = spawn('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--timeout', '25000'], {
      cwd: FIXTURE, encoding: 'utf-8',
    });
    let pollOut = '';
    pollProc.stdout.on('data', (c) => { pollOut += c; });

    const goBox = JSON.parse(await cdp.eval(`(() => {
      const r = ${SR}.querySelector('#pp-go').getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: goBox.x, y: goBox.y, button: 'left', clickCount: 1, buttons: 1 });
    }

    await sleep(400);
    check('bar switches to a working state after Go',
      await cdp.eval(`(() => {
        const bar = ${SR}.querySelector('#pp-pick').parentElement.parentElement;
        return bar.textContent.includes('Working');
      })()`));

    // Wait for the poll to return the event the browser actually built. The
    // race keeps a silent failure from hanging the whole harness.
    await Promise.race([
      new Promise((resolve) => pollProc.on('exit', resolve)),
      sleep(30_000).then(() => { try { pollProc.kill(); } catch { /* already gone */ } }),
    ]);
    if (!pollOut.trim()) throw new Error('poll returned nothing — the browser never sent the change');
    const event = JSON.parse(pollOut.trim().split('\n').pop());
    const sessionId = event.id;

    check('agent received the change from a real Go click', event.type === 'change');
    check('event carries the typed comment', event.comment === 'make it two lines', event.comment);
    check('event carries the picked element', event.element?.id === 'hero-title');
    check('element context includes resolved CSS custom properties',
      event.element?.cssCustomProperties?.['--accent'] === '#b4462a',
      JSON.stringify(event.element?.cssCustomProperties));
    check('locate resolved the h1 confidently', event.locate?.confident === true,
      JSON.stringify(event.locate?.best));
    check('instructions were attached', typeof event._instructions === 'string' && event._instructions.includes(sessionId));

    check('a screenshot was captured and staged', typeof event.screenshotPath === 'string',
      'no screenshotPath on the event');
    if (event.screenshotPath) {
      const shot = path.join(FIXTURE, event.screenshotPath);
      check('screenshot file exists on disk', fs.existsSync(shot));
      if (fs.existsSync(shot)) {
        const bytes = fs.readFileSync(shot);
        check('screenshot is a valid non-trivial PNG',
          bytes.length > 1000 && bytes[0] === 0x89 && bytes.toString('ascii', 1, 4) === 'PNG',
          `${bytes.length} bytes`);

        // PNG dimensions live in the IHDR chunk at a fixed offset.
        const pngW = bytes.readUInt32BE(16);
        const pngH = bytes.readUInt32BE(20);
        const box = JSON.parse(await cdp.eval(`(() => {
          const n = document.querySelector('#hero-title');
          const r = n.getBoundingClientRect();
          return JSON.stringify({ w: r.width, h: r.height, scrollH: n.scrollHeight, dpr: devicePixelRatio });
        })()`));
        // The capture must cover the element's INK, not just its border box:
        // a tight line-height overflows the box and a box-sized capture slices
        // the descenders off the bottom.
        check('screenshot covers the element without clipping overflowing text',
          pngH >= Math.max(box.h, box.scrollH) * box.dpr,
          `png ${pngW}×${pngH} vs box ${box.w}×${box.h} (content height ${box.scrollH}, dpr ${box.dpr})`);
      }
    }

    // Agent behaviour: snapshot, edit, reply.
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-snapshot.mjs'), '--id', sessionId, '--file', 'index.html'], { cwd: FIXTURE, stdio: 'ignore' });
    const before = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    // Force a THIRD line. The headline already wrapped to two, so a single
    // <br> would leave the box the same height and would not exercise the
    // reflow path the compare fallback exists for.
    fs.writeFileSync(path.join(FIXTURE, 'index.html'),
      before.replace('A fixture page for pointing at things', 'A fixture page<br>for pointing<br>at things'));
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--reply', sessionId, 'done', '--file', 'index.html'], { cwd: FIXTURE, stdio: 'ignore' });

    check('source now contains the edit',
      fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8').includes('page<br>for'));

    section('Auto-reload — no manual refresh');
    // The agent's `done` reply triggers a reload push. The page must come back
    // showing the edit, with the review bar intact, with NO manual reload.
    await sleep(2500);
    const headlineHtml = await cdp.eval(`document.querySelector('#hero-title').innerHTML`);
    check('page shows the edit without any manual reload', headlineHtml.includes('<br>'), headlineHtml);
    check('review bar is present after the automatic reload',
      await cdp.eval(`(() => {
        const bars = Array.from(${SR}.children).filter(c => c.style && c.style.display === 'flex');
        return bars.some(b => b.textContent.includes('Keep') && b.textContent.includes('Revert'));
      })()`));
    check('review bar names the edited file',
      await cdp.eval(`${SR}.querySelector('#pp-review-text').textContent.includes('index.html')`));

    section('Before / After toggle');
    const TOGGLE = `${SR}.querySelector('#pp-side-toggle')`;
    check('review bar offers a Before/After toggle',
      await cdp.eval(`!!${TOGGLE}`));
    check('toggle starts on After',
      (await cdp.eval(`${TOGGLE}.querySelector('[data-side="after"]').getAttribute('aria-pressed')`)) === 'true');

    // Click Before: the working tree must be rewritten and the page reloaded
    // showing the genuine original, not a picture of it.
    const beforeBtn = JSON.parse(await cdp.eval(`(() => {
      const r = ${TOGGLE}.querySelector('[data-side="before"]').getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`));
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp.send('Input.dispatchMouseEvent', { type, x: beforeBtn.x, y: beforeBtn.y, button: 'left', clickCount: 1, buttons: 1 });
    }
    await sleep(2500);

    const onBefore = await cdp.eval(`document.querySelector('#hero-title').innerHTML`);
    check('Before renders the true original (live DOM, not an image)',
      !onBefore.includes('<br>'), onBefore);
    check('the file on disk is the original while viewing Before',
      !fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8').includes('page<br>for'));
    check('toggle shows Before as active after the reload',
      (await cdp.eval(`${TOGGLE}.querySelector('[data-side="before"]').getAttribute('aria-pressed')`)) === 'true');
    check('review bar survives the toggle reload',
      await cdp.eval(`${SR}.querySelector('#pp-review-text').textContent.includes('index.html')`));

    // Space flips back, and must not scroll the page.
    await cdp.eval(`window.scrollTo(0, 0)`);
    for (let i = 0; i < 4; i++) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
        autoRepeat: i > 0,
      });
    }
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
    });
    // The old bug: only the first keydown was prevented, so auto-repeat
    // scrolled the page to the bottom while the user tried to compare.
    check('held space never scrolls the page', (await cdp.eval(`window.scrollY`)) === 0,
      `scrollY became ${await cdp.eval('window.scrollY')}`);
    await sleep(2500);
    check('space toggled back to After',
      (await cdp.eval(`document.querySelector('#hero-title').innerHTML`)).includes('<br>'));

    section('Revert');
    const revertRes = await fetch(`http://127.0.0.1:${serverInfo.port}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: serverInfo.token, type: 'discard', id: sessionId }),
    });
    check('server accepted the discard', revertRes.ok);

    const discardRaw = execFileSync('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--timeout', '10000'], { cwd: FIXTURE, encoding: 'utf-8' });
    const discardEvent = JSON.parse(discardRaw.trim().split('\n').pop());
    check('agent was told about the revert', discardEvent.type === 'discard');
    check('revert restored the file in-process', discardEvent._restore?.ok === true);

    const after = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    check('file is byte-identical to before the change', after === before,
      'the revert did not restore exactly');

    section('Anchored scroll restore');
    // Scroll down, then edit something ABOVE the element being watched. That
    // changes the height of everything above it, so restoring a raw scrollY
    // would land in the wrong place — only restoring the element's viewport
    // offset holds it still.
    await sleep(2000); // let the revert's own reload settle
    await cdp.eval(`window.scrollTo(0, 400)`);
    await sleep(400);
    const anchorBefore = await cdp.eval(`document.querySelector('#second-card').getBoundingClientRect().top`);
    const docHeightBefore = await cdp.eval(`document.documentElement.scrollHeight`);
    const scrollBefore = await cdp.eval(`window.scrollY`);

    const s2 = 'anch0001';
    const pollProc2 = spawn('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--timeout', '20000'], { cwd: FIXTURE });
    let pollOut2 = '';
    pollProc2.stdout.on('data', (c) => { pollOut2 += c; });
    await sleep(300);

    await fetch(`http://127.0.0.1:${serverInfo.port}/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: serverInfo.token, type: 'change', id: s2,
        comment: 'shorten the first card copy', pageUrl: '/index.html',
        element: { tagName: 'section', id: 'first-card', classes: ['card'], textContent: 'Repeated sibling one' },
      }),
    });
    await new Promise((resolve) => pollProc2.on('exit', resolve));

    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-snapshot.mjs'), '--id', s2, '--file', 'index.html'], { cwd: FIXTURE, stdio: 'ignore' });
    const src2 = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    fs.writeFileSync(path.join(FIXTURE, 'index.html'),
      src2.replace('Two cards with the same shape, so element-to-source resolution has something ambiguous to chew on.', 'Shorter.'));
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--reply', s2, 'done', '--file', 'index.html'], { cwd: FIXTURE, stdio: 'ignore' });

    await sleep(2500);
    check('the shortening edit is live in the page',
      (await cdp.eval(`document.querySelector('#first-card').textContent`)).includes('Shorter.'));
    // Guard against a vacuous test: if the edit did not actually shift the
    // layout, holding position proves nothing.
    const docHeightAfter = await cdp.eval(`document.documentElement.scrollHeight`);
    const layoutShift = docHeightBefore - docHeightAfter;
    check('the edit genuinely shifted layout above the watched element',
      layoutShift > 8, `document height changed by only ${layoutShift}px`);

    const anchorAfter = await cdp.eval(`document.querySelector('#second-card').getBoundingClientRect().top`);
    const scrollAfter = await cdp.eval(`window.scrollY`);
    check('watched element holds its viewport position across the reload',
      Math.abs(anchorAfter - anchorBefore) < 8,
      `viewport top moved ${Math.round(anchorBefore)} → ${Math.round(anchorAfter)}`);
    // Proof it is the anchoring doing the work: a naive scrollY restore would
    // have kept scrollY identical and let the element drift up instead.
    check('scroll was adjusted to compensate, not merely restored',
      Math.abs(scrollAfter - scrollBefore) > 4,
      `scrollY ${scrollBefore} → ${scrollAfter} (unchanged means no compensation happened)`);

    // Revert it so the fixture returns to pristine for the cleanup check.
    await fetch(`http://127.0.0.1:${serverInfo.port}/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: serverInfo.token, type: 'discard', id: s2 }),
    });
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--timeout', '8000'], { cwd: FIXTURE, stdio: 'ignore' });
    await sleep(2000);

    section('Keep while viewing Before');
    // The trap: if the user is looking at Before and hits Keep, dropping the
    // stored copies right then would make the ORIGINAL permanent — silently
    // keeping the opposite of what they asked for.
    const s4 = 'keepbfor';
    const pollProc4 = spawn('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--timeout', '20000'], { cwd: FIXTURE });
    let pollOut4 = '';
    pollProc4.stdout.on('data', (c) => { pollOut4 += c; });
    await sleep(300);
    await fetch(`http://127.0.0.1:${serverInfo.port}/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: serverInfo.token, type: 'change', id: s4,
        comment: 'change the tagline', pageUrl: '/index.html',
        element: { tagName: 'p', classes: ['tagline'], textContent: 'Every element here exists' },
      }),
    });
    await new Promise((resolve) => pollProc4.on('exit', resolve));

    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-snapshot.mjs'), '--id', s4, '--file', 'index.html'], { cwd: FIXTURE, stdio: 'ignore' });
    const src4 = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    fs.writeFileSync(path.join(FIXTURE, 'index.html'),
      src4.replace('Every element here exists to be picked, commented on, and rewritten.', 'TAGLINE REWRITTEN.'));
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--reply', s4, 'done', '--file', 'index.html'], { cwd: FIXTURE, stdio: 'ignore' });
    await sleep(2500);

    // Switch to Before, then accept from there.
    await fetch(`http://127.0.0.1:${serverInfo.port}/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: serverInfo.token, id: s4, side: 'before' }),
    });
    await sleep(600);
    check('viewing Before puts the original on disk',
      !fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8').includes('TAGLINE REWRITTEN'));

    await fetch(`http://127.0.0.1:${serverInfo.port}/events`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: serverInfo.token, type: 'accept', id: s4 }),
    });
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-poll.mjs'), '--timeout', '8000'], { cwd: FIXTURE, stdio: 'ignore' });
    await sleep(500);

    check('Keep from the Before view still keeps the CHANGE',
      fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8').includes('TAGLINE REWRITTEN'),
      'accepting while viewing Before kept the original instead of the edit');

    // Put the fixture back by hand — this session is accepted, so there is no
    // snapshot left to revert through.
    const acceptedSrc = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    fs.writeFileSync(path.join(FIXTURE, 'index.html'),
      acceptedSrc.replace('TAGLINE REWRITTEN.', 'Every element here exists to be picked, commented on, and rewritten.'));
    await sleep(600);

    section('Exit leaves no trace on the page');
    // Arm the picker so the crosshair is actually applied, then exit.
    const pickBox2 = JSON.parse(await cdp.eval(`(() => {
      const r = ${SR}.querySelector('#pp-pick').getBoundingClientRect();
      return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
    })()`));
    if (!(await cdp.eval(`${SR}.querySelector('#pp-pick').dataset.active === 'true'`))) {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, x: pickBox2.x, y: pickBox2.y, button: 'left', clickCount: 1, buttons: 1 });
      }
      await sleep(300);
    }
    check('picking applies the crosshair cursor',
      (await cdp.eval(`document.body.style.cursor`)) === 'crosshair');

    // Stopping the helper from the CLI while the tab is open is the path that
    // used to strand a crosshair on the user's page forever.
    execFileSync('node', [path.join(SCRIPTS, 'pinpoint-server.mjs'), 'stop'], { cwd: FIXTURE, stdio: 'ignore' });
    await sleep(1200);

    check('overlay removes itself when the helper stops',
      (await cdp.eval(`!document.getElementById('pinpoint-root')`)) === true);
    check('cursor is restored on exit — no crosshair left behind',
      (await cdp.eval(`document.body.style.cursor`)) === '',
      `body cursor is still "${await cdp.eval('document.body.style.cursor')}"`);
    check('overlay marks itself inactive',
      (await cdp.eval(`window.__PINPOINT_ACTIVE__`)) === false);

    section('Cleanup');
    const final = fs.readFileSync(path.join(FIXTURE, 'index.html'), 'utf-8');
    check('injected script tag removed on stop', !final.includes('pinpoint.js'));
    check('fixture is byte-identical to its pristine state', final === pristine,
      'stop left something behind');
  } finally {
    try { site.close(); } catch { /* already closed */ }
    if (cdp) { try { cdp.ws.close(); } catch { /* already closed */ } }
    if (chrome) { try { chrome.kill(); } catch { /* already dead */ } }
    try {
      execFileSync('node', [path.join(SCRIPTS, 'pinpoint-server.mjs'), 'stop'], { cwd: FIXTURE, stdio: 'ignore' });
    } catch { /* already stopped */ }
  }

  console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${checks - failures}/${checks} checks passed`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\nTest harness error:', err.message);
  process.exit(1);
});
