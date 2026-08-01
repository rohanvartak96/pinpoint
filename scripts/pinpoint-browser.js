/**
 * Pinpoint overlay.
 *
 * Injected into the user's page by pinpoint-inject.mjs. Two jobs:
 *   1. Pick   — hover paints a highlight and a tag tooltip; click locks it.
 *   2. Go     — take the comment, capture the element, send it to the agent.
 *
 * Then it waits: the agent edits real source, HMR (or a reload) shows the
 * result, and a review bar offers keep or revert.
 *
 * All chrome lives inside a closed shadow root so the host page's CSS cannot
 * reach it and its own CSS cannot leak out. Nothing here writes to the page
 * except the highlight, which is pointer-transparent.
 *
 * Portions adapted from the impeccable skill (Apache 2.0): the element context
 * extraction and the transparent-backdrop capture strategy.
 */

(function () {
  'use strict';

  if (window.__PINPOINT_ACTIVE__) return;
  window.__PINPOINT_ACTIVE__ = true;

  const TOKEN = window.__PINPOINT_TOKEN__;
  const PORT = window.__PINPOINT_PORT__;
  const PROJECT = window.__PINPOINT_PROJECT__;
  const BASE = 'http://localhost:' + PORT;
  const STORAGE_KEY = 'pinpoint:session';

  // ---------------------------------------------------------------------
  // Visual constants. Deliberately neutral: this chrome sits on top of the
  // user's design all day, so it must never compete with it for attention.
  // ---------------------------------------------------------------------
  const C = {
    ink: '#14161a',
    paper: '#ffffff',
    accent: '#2f6df6',
    accentSoft: 'rgba(47, 109, 246, 0.12)',
    good: '#1f9254',
    bad: '#c2352b',
    muted: 'rgba(20, 22, 26, 0.55)',
    line: 'rgba(20, 22, 26, 0.12)',
    shadow: '0 6px 24px rgba(20, 22, 26, 0.16), 0 1px 3px rgba(20, 22, 26, 0.1)',
  };

  const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------
  /** IDLE | PICKING | COMPOSING | WORKING | REVIEW */
  let state = 'IDLE';
  let pickActive = false;
  let hoveredElement = null;
  let selectedElement = null;
  /** The element a change was sent for; the reload anchors on it. */
  let pickedAnchorElement = null;
  let currentSessionId = null;
  let lastAppliedFile = null;

  let host, root, highlightEl, tooltipEl, barEl, controlsEl, workingEl,
      composeEl, commentInput, reviewEl, toastEl, sideToggleEl;

  /** Which side of the change the working tree is currently rendering. */
  let reviewSide = 'after';
  /** How to re-find the picked element after a reload, for scroll anchoring. */
  let reviewAnchorSignature = null;

  function id8() {
    // Lowercase alphanumeric, 8 chars — the shape the server validates and the
    // journal uses as a filename.
    let out = '';
    const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length];
    return out;
  }

  // ---------------------------------------------------------------------
  // Chrome construction
  // ---------------------------------------------------------------------

  function el(tag, styles, props) {
    const node = document.createElement(tag);
    if (styles) Object.assign(node.style, styles);
    if (props) Object.assign(node, props);
    return node;
  }

  function buildChrome() {
    host = document.createElement('div');
    host.id = 'pinpoint-root';
    // The host itself must not participate in the page's layout at all.
    Object.assign(host.style, {
      position: 'fixed', top: '0', left: '0', width: '0', height: '0',
      zIndex: '2147483647', pointerEvents: 'none',
    });
    // Open rather than closed: the CSS isolation is identical either way (a
    // host script walking `document` does not descend into a shadow root it
    // does not explicitly ask for), and an open root means the overlay can
    // actually be inspected in devtools and driven by tests. Closing it would
    // buy protection from a hostile host page — not the threat model for a
    // tool you point at your own dev server.
    root = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; font-family: ${FONT}; }
      button { font: inherit; cursor: pointer; border: none; background: none; }
      @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
      @keyframes pp-spin { to { transform: rotate(360deg); } }
      .pp-spinner {
        width: 12px; height: 12px; border-radius: 50%;
        border: 2px solid ${C.accentSoft}; border-top-color: ${C.accent};
        animation: pp-spin 0.7s linear infinite;
      }
    `;
    root.appendChild(style);

    // --- Highlight: tracks the hovered/selected element ---
    highlightEl = el('div', {
      position: 'fixed', pointerEvents: 'none', display: 'none',
      border: '2px solid ' + C.accent, background: C.accentSoft,
      borderRadius: '2px', transition: 'all 60ms linear', zIndex: '1',
    });
    root.appendChild(highlightEl);

    // --- Tooltip: names what you are about to pick ---
    tooltipEl = el('div', {
      position: 'fixed', pointerEvents: 'none', display: 'none',
      background: C.ink, color: '#fff', padding: '3px 7px', borderRadius: '3px',
      fontSize: '11px', fontWeight: '500', letterSpacing: '0.01em',
      whiteSpace: 'nowrap', zIndex: '2', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    });
    root.appendChild(tooltipEl);

    buildBar();
    buildCompose();
    buildReview();
    buildToast();

    (document.body || document.documentElement).appendChild(host);
  }

  /** The persistent bottom bar: the only always-visible chrome. */
  function buildBar() {
    barEl = el('div', {
      position: 'fixed', bottom: '16px', left: '50%', transform: 'translateX(-50%)',
      display: 'flex', alignItems: 'center', gap: '6px',
      background: C.paper, border: '1px solid ' + C.line, borderRadius: '10px',
      padding: '5px', boxShadow: C.shadow, pointerEvents: 'auto', zIndex: '10',
    });

    // Normal controls and the working row are siblings that swap visibility,
    // so no element is ever destroyed and re-created mid-session.
    controlsEl = el('div', { display: 'contents' });

    const brand = el('div', {
      display: 'flex', alignItems: 'center', gap: '6px',
      padding: '0 8px 0 6px', fontSize: '12px', fontWeight: '600',
      color: C.ink, letterSpacing: '-0.01em',
    });
    const dot = el('div', {
      width: '7px', height: '7px', borderRadius: '50%', background: C.accent,
    });
    brand.appendChild(dot);
    brand.appendChild(document.createTextNode('Pinpoint'));
    controlsEl.appendChild(brand);

    const pickBtn = makeButton('Pick', () => togglePick());
    pickBtn.id = 'pp-pick';
    controlsEl.appendChild(pickBtn);

    const exitBtn = makeButton('Exit', () => exitSession(), { subtle: true });
    controlsEl.appendChild(exitBtn);
    barEl.appendChild(controlsEl);

    workingEl = el('div', {
      display: 'none', alignItems: 'center', gap: '8px',
    });
    const spinner = document.createElement('div');
    spinner.className = 'pp-spinner';
    workingEl.appendChild(spinner);
    const workingLabel = el('div', { fontSize: '12px', color: C.ink, fontWeight: '500' });
    workingLabel.textContent = 'Working…';
    workingEl.appendChild(workingLabel);
    barEl.appendChild(workingEl);

    root.appendChild(barEl);
  }

  function makeButton(label, onClick, opts) {
    const options = opts || {};
    const btn = el('button', {
      display: 'flex', alignItems: 'center', gap: '5px',
      padding: '6px 10px', borderRadius: '6px', fontSize: '12px', fontWeight: '500',
      color: options.subtle ? C.muted : C.ink,
      background: 'transparent', transition: 'background 120ms ease, color 120ms ease',
    });
    btn.textContent = label;
    btn.addEventListener('mouseenter', () => {
      if (btn.dataset.active !== 'true') btn.style.background = 'rgba(20, 22, 26, 0.05)';
    });
    btn.addEventListener('mouseleave', () => {
      if (btn.dataset.active !== 'true') btn.style.background = 'transparent';
    });
    btn.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return btn;
  }

  function setButtonActive(btn, active) {
    btn.dataset.active = String(active);
    btn.style.background = active ? C.accent : 'transparent';
    btn.style.color = active ? '#fff' : C.ink;
  }

  /** The comment bar, docked under the selected element. */
  function buildCompose() {
    composeEl = el('div', {
      position: 'fixed', display: 'none', pointerEvents: 'auto', zIndex: '11',
      background: C.paper, border: '1px solid ' + C.line, borderRadius: '10px',
      boxShadow: C.shadow, padding: '10px', width: '340px',
    });

    const label = el('div', {
      fontSize: '11px', fontWeight: '600', color: C.muted,
      marginBottom: '7px', letterSpacing: '0.02em', textTransform: 'uppercase',
    });
    label.id = 'pp-compose-label';
    composeEl.appendChild(label);

    commentInput = el('textarea', {
      width: '100%', minHeight: '62px', resize: 'vertical',
      border: '1px solid ' + C.line, borderRadius: '6px', padding: '8px 9px',
      fontSize: '13px', lineHeight: '1.45', color: C.ink, outline: 'none',
      background: '#fff', fontFamily: FONT,
    });
    commentInput.placeholder = 'What should change about this?';
    commentInput.addEventListener('focus', () => { commentInput.style.borderColor = C.accent; });
    commentInput.addEventListener('blur', () => { commentInput.style.borderColor = C.line; });
    // The host page may bind global hotkeys; typing here must never reach them.
    commentInput.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitChange(); }
      if (e.key === 'Escape') { e.preventDefault(); cancelCompose(); }
    });
    commentInput.addEventListener('input', syncGoButton);
    composeEl.appendChild(commentInput);

    const row = el('div', {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      marginTop: '9px', gap: '8px',
    });

    const hint = el('div', { fontSize: '11px', color: C.muted });
    hint.textContent = '⌘↵ to send';
    row.appendChild(hint);

    const actions = el('div', { display: 'flex', gap: '6px' });
    const cancelBtn = makeButton('Cancel', () => cancelCompose(), { subtle: true });
    actions.appendChild(cancelBtn);

    const goBtn = el('button', {
      padding: '6px 14px', borderRadius: '6px', fontSize: '12px', fontWeight: '600',
      background: C.accent, color: '#fff', transition: 'opacity 120ms ease',
    });
    goBtn.id = 'pp-go';
    goBtn.textContent = 'Go';
    goBtn.addEventListener('click', (e) => { e.stopPropagation(); submitChange(); });
    actions.appendChild(goBtn);
    row.appendChild(actions);

    composeEl.appendChild(row);
    root.appendChild(composeEl);
  }

  function syncGoButton() {
    const goBtn = composeEl.querySelector('#pp-go');
    if (!goBtn) return;
    const ready = commentInput.value.trim().length > 0;
    goBtn.style.opacity = ready ? '1' : '0.4';
    goBtn.style.pointerEvents = ready ? 'auto' : 'none';
  }

  /** The keep-or-revert bar shown once the agent reports the edit landed. */
  function buildReview() {
    reviewEl = el('div', {
      position: 'fixed', bottom: '16px', left: '50%', transform: 'translateX(-50%)',
      display: 'none', alignItems: 'center', gap: '8px', pointerEvents: 'auto', zIndex: '12',
      background: C.paper, border: '1px solid ' + C.line, borderRadius: '10px',
      padding: '8px 10px', boxShadow: C.shadow,
    });

    const text = el('div', { fontSize: '12px', color: C.ink, fontWeight: '500', marginRight: '2px' });
    text.id = 'pp-review-text';
    reviewEl.appendChild(text);

    // Segmented control: two halves of one switch, so it reads as a view state
    // rather than two actions that might do something to the file.
    sideToggleEl = el('div', {
      display: 'flex', gap: '2px', padding: '2px', borderRadius: '7px',
      background: 'rgba(20, 22, 26, 0.06)',
    });
    sideToggleEl.id = 'pp-side-toggle';
    for (const side of ['before', 'after']) {
      const btn = el('button', {
        padding: '4px 10px', borderRadius: '5px', fontSize: '11.5px',
        transition: 'background 120ms ease, color 120ms ease',
      });
      btn.dataset.side = side;
      btn.textContent = side === 'before' ? 'Before' : 'After';
      btn.addEventListener('click', (e) => { e.stopPropagation(); setSide(side); });
      sideToggleEl.appendChild(btn);
    }
    reviewEl.appendChild(sideToggleEl);

    const keepBtn = el('button', {
      padding: '6px 12px', borderRadius: '6px', fontSize: '12px', fontWeight: '600',
      background: C.good, color: '#fff',
    });
    keepBtn.textContent = 'Keep';
    keepBtn.addEventListener('click', (e) => { e.stopPropagation(); resolveChange('accept'); });
    reviewEl.appendChild(keepBtn);

    const revertBtn = el('button', {
      padding: '6px 12px', borderRadius: '6px', fontSize: '12px', fontWeight: '600',
      background: 'transparent', color: C.bad, border: '1px solid ' + C.line,
    });
    revertBtn.textContent = 'Revert';
    revertBtn.addEventListener('click', (e) => { e.stopPropagation(); resolveChange('discard'); });
    reviewEl.appendChild(revertBtn);

    root.appendChild(reviewEl);
  }

  function buildToast() {
    toastEl = el('div', {
      position: 'fixed', bottom: '70px', left: '50%', transform: 'translateX(-50%)',
      display: 'none', pointerEvents: 'none', zIndex: '13',
      background: C.ink, color: '#fff', padding: '7px 12px', borderRadius: '6px',
      fontSize: '12px', maxWidth: '380px', textAlign: 'center', lineHeight: '1.45',
    });
    root.appendChild(toastEl);
  }

  let toastTimer = null;
  function toast(message, ms) {
    toastEl.textContent = message;
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, ms || 3200);
  }

  // ---------------------------------------------------------------------
  // Highlight
  // ---------------------------------------------------------------------

  function describe(node) {
    let out = node.tagName.toLowerCase();
    if (node.id) out += '#' + node.id;
    else if (node.classList.length) out += '.' + Array.from(node.classList).slice(0, 2).join('.');
    const rect = node.getBoundingClientRect();
    return out + '  ' + Math.round(rect.width) + '×' + Math.round(rect.height);
  }

  function paintHighlight(node, locked) {
    if (!node) { hideHighlight(); return; }
    const r = node.getBoundingClientRect();
    Object.assign(highlightEl.style, {
      display: 'block',
      top: r.top + 'px', left: r.left + 'px',
      width: r.width + 'px', height: r.height + 'px',
      borderStyle: locked ? 'solid' : 'dashed',
      background: locked ? 'transparent' : C.accentSoft,
    });

    tooltipEl.textContent = describe(node);
    tooltipEl.style.display = 'block';
    const tipRect = tooltipEl.getBoundingClientRect();
    // Prefer above the element; flip below when there is no room.
    const above = r.top - tipRect.height - 6;
    tooltipEl.style.top = (above > 4 ? above : r.bottom + 6) + 'px';
    tooltipEl.style.left = Math.max(4, Math.min(r.left, window.innerWidth - tipRect.width - 4)) + 'px';
  }

  function hideHighlight() {
    highlightEl.style.display = 'none';
    tooltipEl.style.display = 'none';
  }

  // ---------------------------------------------------------------------
  // Picking
  // ---------------------------------------------------------------------

  /**
   * The body cursor is the one property Pinpoint writes onto the host page,
   * so it is the one thing that can outlive the overlay. Remember whatever was
   * there — including "nothing" — and put exactly that back, rather than
   * blanking the inline style and destroying a cursor the site set itself.
   */
  let savedBodyCursor = null;

  function setBodyCursor(value) {
    if (savedBodyCursor === null) savedBodyCursor = document.body.style.cursor;
    document.body.style.cursor = value;
  }

  function restoreBodyCursor() {
    if (savedBodyCursor === null) return;
    document.body.style.cursor = savedBodyCursor;
    savedBodyCursor = null;
  }

  function isOwnChrome(node) {
    // Everything of ours lives in the shadow root, so the host div is the only
    // thing the page can see as an event target.
    return node === host || (node && node.id === 'pinpoint-root');
  }

  const PICK_KEY = 'pinpoint:pick';

  function togglePick() {
    if (state === 'WORKING' || state === 'REVIEW') {
      toast(state === 'WORKING' ? 'A change is still in flight.' : 'Keep or revert the current change first.');
      return;
    }
    setPickActive(!pickActive);
  }

  function setPickActive(next) {
    pickActive = next;
    if (pickActive) {
      setState('PICKING');
    } else {
      clearSelection();
      setState('IDLE');
    }
    const pickBtn = barEl.querySelector('#pp-pick');
    if (pickBtn) setButtonActive(pickBtn, pickActive);
    // Every applied change reloads the page. Without this, picking would
    // switch itself off after each edit and the user would re-arm it before
    // every single pick — the loop is meant to be pick, comment, pick again.
    try { localStorage.setItem(PICK_KEY, pickActive ? '1' : '0'); } catch (err) { /* private mode */ }
  }

  /**
   * Restore the picking FLAG without forcing the state machine. If the page
   * came back into a review, the flag stays armed but picking waits — and
   * resolveChange's `pickActive ? PICKING : IDLE` re-enters it the moment the
   * user keeps or reverts.
   */
  function restorePickMode() {
    let saved;
    try { saved = localStorage.getItem(PICK_KEY); } catch { return; }
    if (saved !== '1') return;
    pickActive = true;
    const pickBtn = barEl.querySelector('#pp-pick');
    if (pickBtn) setButtonActive(pickBtn, true);
    if (state === 'IDLE') setState('PICKING');
  }

  function onMouseMove(e) {
    if (state !== 'PICKING' || !pickActive) return;
    const target = e.target;
    if (!target || isOwnChrome(target) || target === document.documentElement) return;
    if (target === hoveredElement) { paintHighlight(target, false); return; }
    hoveredElement = target;
    paintHighlight(target, false);
  }

  function onClick(e) {
    // Capture phase: the host page's own handlers must not see this click, or
    // picking a link would navigate away mid-session.
    if (state === 'PICKING' && pickActive) {
      const target = e.target;
      if (isOwnChrome(target)) return;
      e.preventDefault();
      e.stopPropagation();
      selectElement(target);
      return;
    }
    // Clicking outside the compose bar abandons the selection.
    if (state === 'COMPOSING' && !isOwnChrome(e.target)) {
      const withinSelection = selectedElement && selectedElement.contains(e.target);
      if (!withinSelection) {
        e.preventDefault();
        e.stopPropagation();
        cancelCompose();
      }
    }
  }

  function selectElement(node) {
    selectedElement = node;
    hoveredElement = null;
    setState('COMPOSING');
    paintHighlight(node, true);
    positionCompose(node);
    commentInput.value = '';
    syncGoButton();
    const label = composeEl.querySelector('#pp-compose-label');
    if (label) label.textContent = describe(node);
    setTimeout(() => commentInput.focus(), 0);
  }

  function positionCompose(node) {
    const r = node.getBoundingClientRect();
    composeEl.style.display = 'block';
    const box = composeEl.getBoundingClientRect();
    let top = r.bottom + 10;
    // Flip above when the element sits low enough that the bar would clip.
    if (top + box.height > window.innerHeight - 8) {
      top = Math.max(8, r.top - box.height - 10);
    }
    let left = r.left;
    if (left + box.width > window.innerWidth - 8) left = window.innerWidth - box.width - 8;
    composeEl.style.top = top + 'px';
    composeEl.style.left = Math.max(8, left) + 'px';
  }

  function clearSelection() {
    selectedElement = null;
    hoveredElement = null;
    hideHighlight();
    composeEl.style.display = 'none';
  }

  function cancelCompose() {
    clearSelection();
    setState(pickActive ? 'PICKING' : 'IDLE');
  }

  /** Arrow keys widen or narrow the selection without pixel-hunting. */
  function walkSelection(direction) {
    const current = state === 'COMPOSING' ? selectedElement : hoveredElement;
    if (!current) return;
    let next = null;
    if (direction === 'up') {
      next = current.parentElement;
      if (!next || next === document.documentElement) return;
    } else {
      next = Array.from(current.children).find((child) => {
        const r = child.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      if (!next) return;
    }
    if (state === 'COMPOSING') {
      const carried = commentInput.value;
      selectElement(next);
      commentInput.value = carried;
      syncGoButton();
    } else {
      hoveredElement = next;
      paintHighlight(next, false);
    }
  }

  function onKeyDown(e) {
    // --- Review shortcuts: the bar is fully operable without the mouse ---
    if (state === 'REVIEW') {
      if (e.code === 'Space') {
        // preventDefault on EVERY space keydown, repeats included. Guarding
        // this with `!e.repeat` let auto-repeat through and the page scrolled
        // away under the user while they were trying to compare.
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) setSide(reviewSide === 'after' ? 'before' : 'after');
        return;
      }
      if (e.key === 'Enter') { e.preventDefault(); resolveChange('accept'); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); resolveChange('discard'); return; }
    }

    if (e.key === 'Escape') {
      if (state === 'COMPOSING') { cancelCompose(); return; }
      if (pickActive) { togglePick(); return; }
    }
    if (state !== 'PICKING' && state !== 'COMPOSING') return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      // In COMPOSING the textarea has focus, so only act with a modifier;
      // plain arrows must still move the caret.
      if (state === 'COMPOSING' && !e.altKey) return;
      e.preventDefault();
      walkSelection(e.key === 'ArrowUp' ? 'up' : 'down');
    }
    if (e.key === 'Enter' && state === 'PICKING' && hoveredElement) {
      e.preventDefault();
      selectElement(hoveredElement);
    }
  }

  function onKeyUp(e) {
    // Swallow the keyup too, so the host page cannot act on a space that was
    // meant for the review toggle.
    if (e.code === 'Space' && state === 'REVIEW') {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  function onViewportChange() {
    if (state === 'COMPOSING' && selectedElement) {
      paintHighlight(selectedElement, true);
      positionCompose(selectedElement);
    } else if (state === 'PICKING' && hoveredElement) {
      paintHighlight(hoveredElement, false);
    }
  }

  // ---------------------------------------------------------------------
  // Element context
  //
  // Adapted from impeccable's extractContext. The stylesheet walk is the
  // valuable part: it resolves every CSS custom property in scope on the
  // element, which is how the agent infers the design system when the project
  // has no written token documentation.
  // ---------------------------------------------------------------------

  function extractContext(node) {
    const cs = getComputedStyle(node);
    const r = node.getBoundingClientRect();

    const props = {};
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          if (!rule.style) continue;
          for (let i = 0; i < rule.style.length; i++) {
            const name = rule.style[i];
            if (name.startsWith('--') && !props[name]) {
              const value = cs.getPropertyValue(name).trim();
              if (value) props[name] = value;
            }
          }
        }
      } catch (err) { /* cross-origin stylesheet; nothing readable here */ }
    }

    return {
      tagName: node.tagName.toLowerCase(),
      id: node.id || null,
      classes: Array.from(node.classList),
      textContent: (node.textContent || '').trim().slice(0, 500),
      outerHTML: node.outerHTML.slice(0, 10000),
      computedStyles: {
        'font-family': cs.fontFamily, 'font-size': cs.fontSize,
        'font-weight': cs.fontWeight, 'line-height': cs.lineHeight,
        'letter-spacing': cs.letterSpacing, 'color': cs.color,
        'background-color': cs.backgroundColor, 'padding': cs.padding,
        'margin': cs.margin, 'display': cs.display, 'position': cs.position,
        'gap': cs.gap, 'border-radius': cs.borderRadius, 'box-shadow': cs.boxShadow,
        'text-align': cs.textAlign, 'max-width': cs.maxWidth,
      },
      cssCustomProperties: props,
      parentContext: node.parentElement
        ? '<' + node.parentElement.tagName.toLowerCase()
          + (node.parentElement.id ? ' id="' + node.parentElement.id + '"' : '')
          + (node.parentElement.className && typeof node.parentElement.className === 'string'
            ? ' class="' + node.parentElement.className + '"' : '')
          + '>'
        : null,
      boundingRect: { width: Math.round(r.width), height: Math.round(r.height) },
    };
  }

  // ---------------------------------------------------------------------
  // Capture
  //
  // Pinpoint always sends a screenshot. Its brief is a correction to THIS
  // rendering, so anchoring the agent on what the user is looking at is the
  // point — the opposite of impeccable's generate flow, which withholds the
  // image so it does not bias three fresh directions.
  // ---------------------------------------------------------------------

  let capturePromise = null;
  function loadCaptureLib() {
    if (window.modernScreenshot) return Promise.resolve(window.modernScreenshot);
    if (capturePromise) return capturePromise;
    capturePromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = BASE + '/vendor/modern-screenshot.umd.js?token=' + encodeURIComponent(TOKEN);
      script.onload = () => resolve(window.modernScreenshot);
      script.onerror = () => reject(new Error('capture library failed to load'));
      document.head.appendChild(script);
    });
    return capturePromise;
  }

  function isOpaque(color) {
    if (!color) return false;
    const match = color.match(/rgba?\(([^)]+)\)/);
    if (!match) return false;
    const parts = match[1].split(',').map((v) => parseFloat(v));
    return parts.length < 4 || parts[3] > 0.95;
  }

  /** Nearest ancestor painting an opaque background colour, if any. */
  function resolveBackground(node) {
    let current = node;
    while (current && current !== document.documentElement) {
      const bg = getComputedStyle(current).backgroundColor;
      if (isOpaque(bg)) return bg;
      current = current.parentElement;
    }
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    return isOpaque(bodyBg) ? bodyBg : null;
  }

  /**
   * Nearest ancestor that actually paints something — a background image or
   * gradient counts even when the colour walk above found nothing. Capturing
   * this and cropping keeps the element on its real backdrop instead of
   * dropping it onto white, which would misrepresent the design to the agent.
   */
  function findBackdropAncestor(node) {
    let current = node.parentElement;
    while (current && current !== document.documentElement) {
      const cs = getComputedStyle(current);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return current;
      if (isOpaque(cs.backgroundColor)) return current;
      current = current.parentElement;
    }
    return null;
  }

  /**
   * How much bigger than its own border box the element's ink actually is.
   *
   * Capturing at the box size looks right until you hit a headline with a
   * tight line-height: the glyph descenders overflow the box, the page shows
   * them because overflow is visible, and the capture crops them off. The
   * agent then reasons about a screenshot with the bottom of the text sliced
   * away — on exactly the kind of element people pick most.
   */
  const CAPTURE_BLEED = 8;
  function captureSize(node) {
    const r = node.getBoundingClientRect();
    return {
      width: Math.ceil(Math.max(r.width, node.scrollWidth)) + CAPTURE_BLEED / 2,
      height: Math.ceil(Math.max(r.height, node.scrollHeight)) + CAPTURE_BLEED,
    };
  }

  async function captureElement(node) {
    try { if (document.fonts && document.fonts.ready) await document.fonts.ready; } catch (err) { /* fonts API absent */ }
    const ms = await loadCaptureLib();
    const size = captureSize(node);
    const opts = {
      scale: Math.min(window.devicePixelRatio || 1, 2),
      width: size.width, height: size.height,
    };

    const bg = resolveBackground(node);
    if (bg) return ms.domToBlob(node, Object.assign({}, opts, { backgroundColor: bg }));

    const backdrop = findBackdropAncestor(node);
    if (!backdrop) return ms.domToBlob(node, Object.assign({}, opts, { backgroundColor: '#ffffff' }));

    // Render the backdrop, then crop to the element within it — so a heading
    // sitting on a gradient or a hero image is shown on that backdrop rather
    // than dropped onto flat white.
    const canvas = await ms.domToCanvas(backdrop, { scale: opts.scale });
    const scale = opts.scale;
    const er = node.getBoundingClientRect();
    const ar = backdrop.getBoundingClientRect();
    const crop = document.createElement('canvas');
    crop.width = Math.max(1, Math.round(size.width * scale));
    crop.height = Math.max(1, Math.round(size.height * scale));
    crop.getContext('2d').drawImage(
      canvas,
      (er.left - ar.left) * scale, (er.top - ar.top) * scale,
      size.width * scale, size.height * scale,
      0, 0, crop.width, crop.height,
    );
    return new Promise((resolve) => crop.toBlob(resolve, 'image/png'));
  }

  // ---------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------

  function sendEvent(payload) {
    return fetch(BASE + '/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ token: TOKEN }, payload)),
    }).then(async (res) => {
      if (res.ok) return res.json();
      const body = await res.json().catch(() => ({}));
      // The server has never heard of this session: this tab is carrying
      // state from another project that shared the port. Drop it rather than
      // wedging behind a session that can never resolve.
      if (body.error === 'unknown_session') {
        clearSavedSession();
        setState(pickActive ? 'PICKING' : 'IDLE');
        toast('That change belonged to a different project; state cleared.');
        return null;
      }
      throw new Error(body.error || ('HTTP ' + res.status));
    });
  }

  async function submitChange() {
    const comment = commentInput.value.trim();
    if (!comment || !selectedElement) return;

    const node = selectedElement;
    const sessionId = id8();
    currentSessionId = sessionId;
    pickedAnchorElement = node;

    const payload = {
      type: 'change',
      id: sessionId,
      comment: comment,
      pageUrl: location.pathname,
      element: extractContext(node),
    };

    composeEl.style.display = 'none';
    setState('WORKING');
    saveSession();

    let screenshotPath = null;
    try {
      const blob = await captureElement(node);
      // Persist the capture geometry the moment it exists. The reload that
      // follows the agent's edit can arrive before any later state change
      // would have saved it, and without it hold-to-compare cannot tell an
      // in-place restyle from a reflow.
      saveSession();
      if (blob) {
        const res = await fetch(
          BASE + '/shot?token=' + encodeURIComponent(TOKEN) + '&eventId=' + encodeURIComponent(sessionId),
          { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob },
        );
        if (res.ok) screenshotPath = (await res.json()).path;
      }
    } catch (err) {
      // A failed capture is not worth failing the request over; the comment
      // and the element context still describe the job.
      console.warn('[pinpoint] capture failed, sending without a screenshot:', err);
    }

    if (screenshotPath) payload.screenshotPath = screenshotPath;

    try {
      await sendEvent(payload);
    } catch (err) {
      setState(pickActive ? 'PICKING' : 'IDLE');
      toast('Could not reach Pinpoint: ' + err.message, 5000);
    }
  }

  function resolveChange(kind) {
    if (!currentSessionId) return;
    const sessionId = currentSessionId;
    reviewSide = 'after';
    reviewAnchorSignature = null;
    reviewEl.style.display = 'none';
    sendEvent({ type: kind, id: sessionId }).then(() => {
      toast(kind === 'accept' ? 'Kept.' : 'Reverted. Reload if the page does not update on its own.', 4000);
    }).catch((err) => {
      toast('Could not record that: ' + err.message, 5000);
    });
    currentSessionId = null;
    lastAppliedFile = null;
    clearSavedSession();
    setState(pickActive ? 'PICKING' : 'IDLE');
  }

  function exitSession() {
    sendEvent({ type: 'exit' }).catch(() => { /* leaving anyway */ });
    teardown();
  }

  function teardown() {
    hideHighlight();
    if (host && host.parentNode) host.parentNode.removeChild(host);
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('click', onClick, true);
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('resize', onViewportChange);
    if (eventSource) eventSource.close();
    // The picker puts a crosshair on the body. Exiting without putting it back
    // leaves the user's own page with Pinpoint's cursor until they reload —
    // the tool is gone but its fingerprint is not.
    restoreBodyCursor();
    window.__PINPOINT_ACTIVE__ = false;
  }

  // ---------------------------------------------------------------------
  // Status stream
  // ---------------------------------------------------------------------

  let eventSource = null;
  function connectStatusStream() {
    try {
      eventSource = new EventSource(BASE + '/sse?token=' + encodeURIComponent(TOKEN));
    } catch (err) {
      console.warn('[pinpoint] status stream unavailable:', err);
      return;
    }
    eventSource.onmessage = (e) => {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }

      if (msg.type === 'shutdown') {
        // The helper is going away; remove ourselves rather than linger as
        // dead chrome over the user's page.
        teardown();
        return;
      }

      if (msg.type === 'reload') {
        // Never yank the page out from under someone mid-sentence.
        if (state === 'COMPOSING' && commentInput.value.trim()) {
          toast('The page changed on disk. Send or cancel this comment to refresh.', 5000);
          return;
        }
        anchoredReload(msg.id || currentSessionId);
        return;
      }

      if (msg.type !== 'status') return;
      if (currentSessionId && msg.id !== currentSessionId) return;

      if (msg.phase === 'applied') {
        lastAppliedFile = msg.file || null;
        setState('REVIEW');
      } else if (msg.phase === 'failed') {
        setState(pickActive ? 'PICKING' : 'IDLE');
        currentSessionId = null;
        clearSavedSession();
        toast(msg.message || 'The change could not be applied.', 5000);
      }
    };
    eventSource.onerror = () => { /* EventSource reconnects on its own */ };
  }

  // ---------------------------------------------------------------------
  // Before / After toggle
  //
  // Flipping the side rewrites the working tree and reloads, so BOTH states
  // are the real page rendered by the real browser. An earlier attempt showed
  // the "before" as a screenshot pinned over the element; it could not reflow,
  // could not respond to the viewport, and sat misaligned the moment the edit
  // changed geometry. A true render has none of those failure modes.
  // ---------------------------------------------------------------------

  function setSide(side) {
    if (state !== 'REVIEW' || !currentSessionId || side === reviewSide) return;
    reviewSide = side;
    renderSideToggle();
    saveSession();
    fetch(BASE + '/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: TOKEN, id: currentSessionId, side: side }),
    }).catch((err) => {
      toast('Could not switch view: ' + err.message, 4000);
    });
    // The server answers with a reload push; the page comes back on that side.
  }

  function renderSideToggle() {
    if (!sideToggleEl) return;
    for (const btn of sideToggleEl.querySelectorAll('button')) {
      const active = btn.dataset.side === reviewSide;
      btn.style.background = active ? C.paper : 'transparent';
      btn.style.color = active ? C.ink : C.muted;
      btn.style.boxShadow = active ? '0 1px 2px rgba(20,22,26,0.12)' : 'none';
      btn.style.fontWeight = active ? '600' : '500';
      btn.setAttribute('aria-pressed', String(active));
    }
  }

  // ---------------------------------------------------------------------
  // Anchored reload
  //
  // A plain `location.reload()` drops the user at the top of the page having
  // lost the thing they were looking at. What makes a reload feel invisible is
  // restoring the picked element's OFFSET FROM THE TOP OF THE VIEWPORT, not
  // the scroll position: an edit that changes the height of anything above the
  // element (removing a line, rewrapping a heading) shifts every absolute
  // scroll value, so restoring scrollY lands you somewhere slightly wrong.
  // Restoring the element's viewport offset holds it visually still.
  // ---------------------------------------------------------------------

  const ANCHOR_KEY = 'pinpoint:anchor';

  /**
   * A description of an element good enough to re-find it in a freshly parsed
   * document. The child-index path is the primary key because it survives text
   * and attribute edits; the descriptive fields recover the element when the
   * edit changed the tree shape around it.
   */
  function elementSignature(node) {
    const path = [];
    let current = node;
    while (current && current.parentElement && path.length < 40) {
      path.unshift(Array.prototype.indexOf.call(current.parentElement.children, current));
      current = current.parentElement;
    }
    return {
      path: path,
      tag: node.tagName.toLowerCase(),
      id: node.id || null,
      classes: Array.from(node.classList).slice(0, 4),
      text: (node.textContent || '').trim().slice(0, 60),
    };
  }

  function findBySignature(sig) {
    if (!sig) return null;
    if (sig.id) {
      const byId = document.getElementById(sig.id);
      if (byId) return byId;
    }
    // Walk the recorded child-index path.
    let node = document.documentElement;
    for (const index of sig.path) {
      if (!node || !node.children || index >= node.children.length) { node = null; break; }
      node = node.children[index];
    }
    if (node && node.tagName && node.tagName.toLowerCase() === sig.tag) return node;

    // The tree shifted. Fall back to the most specific description we kept.
    const candidates = Array.from(document.getElementsByTagName(sig.tag));
    if (sig.text) {
      const byText = candidates.find((c) => (c.textContent || '').trim().slice(0, 60) === sig.text);
      if (byText) return byText;
    }
    if (sig.classes.length) {
      const byClass = candidates.find((c) => sig.classes.every((cls) => c.classList.contains(cls)));
      if (byClass) return byClass;
    }
    return null;
  }

  function anchoredReload(sessionId) {
    const anchor = selectedElement || pickedAnchorElement;
    try {
      sessionStorage.setItem(ANCHOR_KEY, JSON.stringify({
        project: PROJECT,
        id: sessionId || null,
        scrollY: window.scrollY,
        signature: anchor ? elementSignature(anchor) : null,
        // Where the element sat in the viewport when we left.
        viewportTop: anchor ? anchor.getBoundingClientRect().top : null,
      }));
    } catch (err) { /* private mode; the reload still happens, just unanchored */ }
    location.reload();
  }

  function restoreAnchor() {
    let anchor;
    try {
      anchor = JSON.parse(sessionStorage.getItem(ANCHOR_KEY) || 'null');
      sessionStorage.removeItem(ANCHOR_KEY);
    } catch { return; }
    if (!anchor || anchor.project !== PROJECT) return;

    const apply = () => {
      const node = findBySignature(anchor.signature);
      if (node && anchor.viewportTop !== null) {
        // Put the element back where the eye last saw it.
        const delta = node.getBoundingClientRect().top - anchor.viewportTop;
        window.scrollTo({ top: window.scrollY + delta, behavior: 'instant' });
        flashAnchor(node);
        return;
      }
      // The element is gone — a removal, or a rewrite that changed its shape.
      // Absolute scroll is the honest fallback.
      window.scrollTo({ top: anchor.scrollY, behavior: 'instant' });
    };

    // Frameworks that render client-side (this page included) have no DOM to
    // search on first paint. Retry briefly rather than giving up instantly.
    let attempts = 0;
    const tick = () => {
      attempts++;
      if (findBySignature(anchor.signature) || attempts > 30) { apply(); return; }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  /** A brief outline so the eye finds what just changed. */
  function flashAnchor(node) {
    const r = node.getBoundingClientRect();
    const flash = el('div', {
      position: 'fixed', pointerEvents: 'none', zIndex: '3',
      top: r.top + 'px', left: r.left + 'px', width: r.width + 'px', height: r.height + 'px',
      border: '2px solid ' + C.accent, borderRadius: '2px', background: C.accentSoft,
      opacity: '1', transition: 'opacity 900ms ease 400ms',
    });
    root.appendChild(flash);
    requestAnimationFrame(() => { flash.style.opacity = '0'; });
    setTimeout(() => { if (flash.parentNode) flash.remove(); }, 1600);
  }

  // ---------------------------------------------------------------------
  // Session persistence
  //
  // A change usually causes the page to reload (HMR or a manual refresh), so
  // the review bar must survive that. localStorage is keyed by ORIGIN, and
  // two projects routinely share a localhost port over time — the saved
  // record carries the project root so a foreign leftover is recognisable.
  // ---------------------------------------------------------------------

  function saveSession() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        project: PROJECT, id: currentSessionId, state: state,
        file: lastAppliedFile, at: Date.now(),
        side: reviewSide,
        signature: pickedAnchorElement ? elementSignature(pickedAnchorElement) : reviewAnchorSignature,
      }));
    } catch (err) { /* private mode; the loop still works within this page life */ }
  }

  function clearSavedSession() {
    try { localStorage.removeItem(STORAGE_KEY); } catch (err) { /* nothing to clear */ }
  }

  /**
   * Re-derive state from the server rather than trusting the saved record.
   * The saved state is only a pointer to WHICH session to ask about: an edit
   * that reloads the page destroys the document holding the SSE connection,
   * so the "applied" push is routinely missed. The journal always knows.
   */
  async function restoreSession() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { return; }
    if (!saved || saved.project !== PROJECT || !saved.id) return;
    // A record nobody finished should not resurrect a review bar hours later.
    if (Date.now() - saved.at > 60 * 60 * 1000) { clearSavedSession(); return; }

    let session = null;
    let reachedServer = false;
    try {
      const res = await fetch(BASE + '/session?token=' + encodeURIComponent(TOKEN) + '&id=' + encodeURIComponent(saved.id));
      reachedServer = true;
      if (res.ok) session = await res.json();
      else if (res.status === 404) {
        // The server has no record of this session: it belongs to a wiped
        // state dir or another project that shared the port. Reviving it
        // would strand the user on a bar that can never resolve.
        clearSavedSession();
        return;
      }
    } catch (err) { /* helper unreachable; fall through to the saved state */ }

    if (session && session.terminal) { clearSavedSession(); return; }

    currentSessionId = saved.id;
    reviewAnchorSignature = saved.signature || null;
    if (session && session.phase === 'applied') {
      lastAppliedFile = session.file || saved.file || null;
      // The server owns the truth about which side the working tree is on —
      // it is the thing that wrote the file. Trusting the saved value could
      // label a Before render as After.
      reviewSide = session.side || saved.side || 'after';
      setState('REVIEW');
      return;
    }
    if (session && (session.phase === 'requested' || session.phase === 'picked_up')) {
      setState('WORKING');
      return;
    }
    // No server answer: trust the saved state so a briefly-unreachable helper
    // does not silently drop a change the user is waiting on.
    if (!session && (saved.state === 'WORKING' || saved.state === 'REVIEW')) {
      lastAppliedFile = saved.file || null;
      setState(saved.state);
    }
  }

  // ---------------------------------------------------------------------
  // State machine
  // ---------------------------------------------------------------------

  function setState(next) {
    state = next;
    composeEl.style.display = next === 'COMPOSING' ? 'block' : 'none';
    reviewEl.style.display = next === 'REVIEW' ? 'flex' : 'none';
    barEl.style.display = (next === 'REVIEW') ? 'none' : 'flex';

    if (next === 'IDLE' || next === 'WORKING' || next === 'REVIEW') hideHighlight();

    // The working row and the normal controls are separate children that swap
    // visibility. Rebuilding the bar's contents instead would tear the Pick
    // button out of the DOM, which breaks anything holding a reference to it.
    const working = next === 'WORKING';
    barEl.style.display = (next === 'REVIEW') ? 'none' : 'flex';
    controlsEl.style.display = working ? 'none' : 'contents';
    workingEl.style.display = working ? 'flex' : 'none';
    barEl.style.padding = working ? '8px 12px' : '5px';

    if (next === 'REVIEW') {
      const text = reviewEl.querySelector('#pp-review-text');
      if (text) {
        text.textContent = lastAppliedFile
          ? 'Applied to ' + lastAppliedFile
          : 'Change applied';
      }
      renderSideToggle();
    }

    // Persist the states that must outlive a page reload. An applied change
    // usually triggers one, and the user must come back to a review bar
    // rather than to nothing.
    if (next === 'WORKING' || next === 'REVIEW') saveSession();

    if (next === 'PICKING') setBodyCursor('crosshair');
    else restoreBodyCursor();
  }

  // ---------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------

  function init() {
    buildChrome();
    // Capture phase everywhere: the host page must not see picking gestures.
    document.addEventListener('mousemove', onMouseMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('resize', onViewportChange);
    connectStatusStream();
    restoreAnchor();
    setState(state);
    // restoreSession is async (it reconciles against the server's journal);
    // re-arm picking only after it has decided what state we are in, or the
    // flag would race the review bar.
    restoreSession().then(restorePickMode, restorePickMode);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
