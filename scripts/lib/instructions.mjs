/**
 * Builds the `_instructions` string attached to every event the poll bridge
 * hands the agent.
 *
 * Borrowed from impeccable's live mode, and for the same reason: a reference
 * doc read once at session start decays across a long session, while an
 * instruction computed against THIS event carries the real id, the real paths,
 * and the real next command. When the two disagree, this wins.
 */

export function instructionsForEvent(event, ctx) {
  const { scriptsPath, projectRoot } = ctx;
  const reply = (id, rest) => `node ${scriptsPath}/pinpoint-poll.mjs --reply ${id} ${rest}`;

  switch (event?.type) {
    case 'change':
      return changeInstructions(event, { scriptsPath, projectRoot, reply });
    case 'accept':
      return `The user kept the change. The poll bridge already dropped the snapshot; the edit is now permanent and unmanaged. Nothing to do. Poll again.`;
    case 'discard':
      return discardInstructions(event, { scriptsPath });
    case 'timeout':
      return 'No event arrived. Poll again immediately.';
    case 'exit':
      return `Session over. Kill any background poll, then run node ${scriptsPath}/pinpoint-server.mjs stop (stops the helper and removes the injected script tag).`;
    default:
      return undefined;
  }
}

function changeInstructions(event, { scriptsPath, reply }) {
  const id = event.id;
  const steps = [];

  if (event.screenshotPath) {
    steps.push(`Read the screenshot first: ${event.screenshotPath}. It is the picked element as the user actually sees it; the comment refers to what is in that image.`);
  }

  steps.push(`The user's comment is the whole brief: "${event.comment}". Do exactly what it asks to the picked element, and nothing else. Do not redesign neighbouring elements, do not "improve" what was not mentioned.`);

  if (event.locate?.confident) {
    steps.push(`Source resolved with high confidence: ${event.locate.best.file}:${event.locate.best.line}. Verify the line matches element.outerHTML before editing.`);
  } else if (event.locate?.candidates?.length) {
    const list = event.locate.candidates
      .slice(0, 5)
      .map((c) => `${c.file}:${c.line} (${c.reason})`)
      .join(', ');
    steps.push(`Source is ambiguous; candidates: ${list}. Pick the right one using element.outerHTML, element.parentContext, and pageUrl (${event.pageUrl || 'unknown'}). Never edit a generated file: the next build wipes it.`);
  } else {
    steps.push(`Source was not located automatically${event.locate?.error ? ` (${event.locate.error})` : ''}. Find it from element.outerHTML, element.id, element.classes, and pageUrl (${event.pageUrl || 'unknown'}). Never edit a generated file (dist/, build/, .next/, out/, node_modules/): the next build wipes it.`);
  }

  steps.push(`Snapshot before you write, or the user cannot revert: node ${scriptsPath}/pinpoint-snapshot.mjs --id ${id} --file <path>. Then make the edit.`);

  steps.push(`When the edit is done: ${reply(id, 'done --file <project-root-relative path>')}. This flips the browser to review so the user can keep or revert it. If you cannot make the change, ${reply(id, 'error "short reason"')} instead so the bar resets. Then poll again.`);

  return steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
}

function discardInstructions(event, { scriptsPath }) {
  const restore = event._restore;
  if (restore?.ok) {
    return `The user reverted the change; ${restore.file} was restored from the snapshot. Nothing to do. Poll again.`;
  }
  if (restore?.error === 'file_changed_since_write') {
    return `Revert BLOCKED: ${restore.file} changed after Pinpoint wrote it, so the snapshot is no longer a safe revert target — restoring would destroy whatever edit landed in between. Do not restore it yourself. Show the user the difference and ask what they want: keep the current file, or restore ${restore.snapshotPath} over it. Then poll again.`;
  }
  return `The user reverted the change but the restore did not complete${restore?.error ? ` (${restore.error})` : ''}. Run node ${scriptsPath}/pinpoint-status.mjs, resolve it, then poll again.`;
}
