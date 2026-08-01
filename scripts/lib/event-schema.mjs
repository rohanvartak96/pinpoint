/**
 * The wire contract between the browser overlay, the helper server, and the
 * session journal. It lives in one file so a type cannot be accepted by the
 * server without the journal and the poll bridge agreeing on its shape.
 *
 *   change   browser→agent  { id, comment, pageUrl, element, screenshotPath? }
 *   accept   browser→agent  { id }
 *   discard  browser→agent  { id }
 *   exit     browser→agent  { }
 *
 * `status` travels the other way (agent→browser over SSE) and is not an event
 * in this sense: it is never queued, journaled, or replied to.
 */

/** Types the browser may POST to /events. */
export const EVENT_TYPES = Object.freeze(['change', 'accept', 'discard', 'exit']);

/** Types that open a session; anything else must reference a known one. */
export const SESSION_OPENING_TYPES = Object.freeze(new Set(['change']));

/** Types that close a session. */
export const SESSION_CLOSING_TYPES = Object.freeze(new Set(['accept', 'discard']));

/** Types the agent must `--reply` to before polling again. */
export const TYPES_NEEDING_REPLY = Object.freeze(new Set(['change']));

/** Phases the agent pushes to the browser over SSE. */
export const STATUS_PHASES = Object.freeze(['working', 'applied', 'failed']);

const ID_PATTERN = /^[a-z0-9]{8}$/;

/**
 * Validate an inbound event. Returns an error string, or null when valid.
 * Deliberately strict about ids: they name journal files and snapshot
 * directories, so anything path-shaped must never get through.
 */
export function validateEvent(msg) {
  if (!msg || typeof msg !== 'object') return 'event must be an object';
  if (!EVENT_TYPES.includes(msg.type)) {
    return `unknown event type: ${JSON.stringify(msg.type)}`;
  }
  if (msg.type !== 'exit') {
    if (typeof msg.id !== 'string' || !ID_PATTERN.test(msg.id)) {
      return `${msg.type}: id must be 8 lowercase alphanumeric characters`;
    }
  }
  if (msg.type === 'change') {
    if (typeof msg.comment !== 'string' || msg.comment.trim() === '') {
      return 'change: comment must be a non-empty string';
    }
    if (msg.comment.length > 2000) return 'change: comment exceeds 2000 characters';
    if (!msg.element || typeof msg.element !== 'object') {
      return 'change: element context is required';
    }
    if (typeof msg.element.tagName !== 'string' || !msg.element.tagName) {
      return 'change: element.tagName is required';
    }
    if (msg.screenshotPath !== undefined && typeof msg.screenshotPath !== 'string') {
      return 'change: screenshotPath must be a string when present';
    }
  }
  return null;
}

/** Strip anything not on the contract before journaling or queueing. */
export function normalizeEvent(msg) {
  const base = { type: msg.type };
  if (msg.id) base.id = msg.id;
  if (msg.type === 'change') {
    base.comment = msg.comment.trim();
    base.pageUrl = typeof msg.pageUrl === 'string' ? msg.pageUrl : null;
    base.element = msg.element;
    if (msg.screenshotPath) base.screenshotPath = msg.screenshotPath;
  }
  return base;
}

export function isValidStatusPhase(phase) {
  return STATUS_PHASES.includes(phase);
}
