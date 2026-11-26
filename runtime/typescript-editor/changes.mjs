// Excerpts cross the JSON boundary. Widen a cut between surrogate halves.
export function textSlice(text, start, end) {
  const low = (at) => {
    const code = text.charCodeAt(at);
    return code >= 0xdc00 && code <= 0xdfff;
  };
  return text.slice(low(start) ? start - 1 : start, low(end) ? end + 1 : end);
}
// Compute the single changed span of one syntax edit. Diagnostic positions are
// private UTF-16 offsets. Walk changes backwards to identify surviving errors.
export function difference(before, after) {
  let start = 0;
  while (
    start < before.length &&
    start < after.length &&
    before[start] === after[start]
  )
    start++;
  let oldEnd = before.length,
    newEnd = after.length;
  while (
    oldEnd > start &&
    newEnd > start &&
    before[oldEnd - 1] === after[newEnd - 1]
  ) {
    oldEnd--;
    newEnd--;
  }
  return { start, oldEnd, newEnd };
}
function key(d, start, end) {
  return JSON.stringify([d.module, d.code, d.message, start, end]);
}
export function newDiagnostics(previous, current, changes) {
  const seen = new Set(previous.map((d) => key(d, d.start, d.end)));
  return current.filter((d) => {
    let { start, end } = d;
    const edits = changes.get(d.module) ?? [];
    for (let i = edits.length - 1; i >= 0; i--) {
      const edit = edits[i];
      if (end <= edit.start) continue;
      if (start < edit.newEnd) return true;
      const delta = edit.oldEnd - edit.newEnd;
      start += delta;
      end += delta;
    }
    return !seen.has(key(d, start, end));
  });
}
export function excerpt(before, after) {
  const { start, oldEnd, newEnd } = difference(before, after);
  const contextStart = Math.max(0, start - 35);
  return {
    before: textSlice(before, contextStart, Math.min(start + 220, oldEnd + 35)),
    after: textSlice(after, contextStart, Math.min(start + 220, newEnd + 35)),
    truncated: oldEnd - start > 220 || newEnd - start > 220,
  };
}
