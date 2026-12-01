// Errors for people: a reader's own refusal (SODA stops with the same message, e.g. a SpatialData table that
// annotates a labels image) is shown as it is; anything else is a bug and is shown with "this should not happen".
const BUILTIN = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'AggregateError']);

/** { kind: 'cancelled' | 'refused' | 'bug', name, message, stack } of a thrown value */
export function explainError(e) {
  const name = (e && e.constructor && e.constructor.name) || (e && e.name) || 'Error';
  const message = String((e && e.message) || e || 'unknown error');
  if ((e && e.name === 'AbortError') || name === 'AbortError') return { kind: 'cancelled', name, message: 'Cancelled.' };
  if ((e && e.name === 'QuotaExceededError') || /no space available|quota ?exceeded|ENOSPC|not enough space/i.test(message)) {
    return { kind: 'space', name, message: 'The temporary space ran out (the browser storage for big tables, or the disk). '
      + 'Free some disk space, or use a computer with more, and start again.', detail: message };
  }
  if (!BUILTIN.has(name) && name !== 'DOMException') return { kind: 'refused', name, message: message.replace(/^\[[\w-]+\]\s*/, '') };
  return { kind: 'bug', name, message, stack: e && e.stack ? String(e.stack) : '' };
}
