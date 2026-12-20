export interface TextRange { start: number; end: number }

/** Common prefix/suffix identify one edit. A native selection and caret disambiguate repeated text. */
export function changedTextRange(before: string, after: string, selection?: TextRange, caret?: number) {
  const prefix = Math.min(before.length, after.length, selection?.start ?? Infinity, caret ?? Infinity);
  let start = 0;
  while (start < prefix && before[start] === after[start]) start++;
  let end = before.length;
  let nextEnd = after.length;
  const oldLimit = Math.max(start, selection?.end ?? 0);
  const newLimit = Math.max(start, caret ?? 0);
  while (end > oldLimit && nextEnd > newLimit && before[end - 1] === after[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  return { start, end, nextEnd };
}

/** A snapshot can change away from the caret. Anchor its tail only if it actually survived the edit. */
export function snapshotEditRange(before: string, after: string, caret: number) {
  const tail = after.slice(caret);
  return tail && before !== after && before.endsWith(tail)
    ? changedTextRange(before.slice(0, -tail.length), after.slice(0, caret))
    : changedTextRange(before, after);
}

/** Carry a pre-edit caret across a replacement. Without one, leave it after the inserted text. */
export function replaceTextRange(value: string, { start, end }: TextRange, text: string, caret?: number) {
  const after = start + text.length;
  const cursor = caret === undefined ? after : caret <= start ? caret : caret >= end ? caret + after - end : after;
  return { value: value.slice(0, start) + text + value.slice(end), cursor };
}
