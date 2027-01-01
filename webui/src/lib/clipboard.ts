export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Some WebViews expose the Clipboard API but reject writes outside secure contexts.
  }

  if (typeof document.execCommand !== "function") return false;
  const selection = typeof window !== "undefined" ? window.getSelection() : null;
  const savedRanges = selection && !selection.isCollapsed && selection.rangeCount
    ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange())
    : [];
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.readOnly = true;
  textarea.style.cssText = "position: fixed; top: -9999px; left: -9999px; opacity: 0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
    if (savedRanges.length && selection) {
      try {
        selection.removeAllRanges();
        for (const range of savedRanges) selection.addRange(range);
      } catch {
        // Ignore if the original DOM nodes were detached while copying.
      }
    }
  }
}
