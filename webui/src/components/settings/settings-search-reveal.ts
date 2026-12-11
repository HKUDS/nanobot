const FOCUSABLE_SELECTOR = [
  'input:not([type="hidden"]):not(:disabled)',
  "button:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "a[href]",
  '[role="switch"]:not([aria-disabled="true"])',
  '[role="combobox"]:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isVisibleTarget(node: HTMLElement): boolean {
  return !node.closest('[hidden], [inert], [aria-hidden="true"]');
}

function findVisibleTarget(id: string | undefined): HTMLElement | null {
  if (!id) return null;
  const byId = document.getElementById(id);
  if (byId instanceof HTMLElement && isVisibleTarget(byId)) return byId;

  const matches = document.querySelectorAll<HTMLElement>("[data-settings-target]");
  for (const node of matches) {
    if (node.dataset.settingsTarget === id && isVisibleTarget(node)) {
      return node;
    }
  }
  return null;
}

export function clearSettingsSearchHighlights(): void {
  for (const node of document.querySelectorAll<HTMLElement>("[data-settings-search-highlight]")) {
    node.removeAttribute("data-settings-search-highlight");
  }
}

export function revealSettingsSearchTarget(
  targetId: string | undefined,
  fallbackTargetId?: string,
  allowFallback = true,
): HTMLElement | null {
  const element =
    findVisibleTarget(targetId) ??
    (allowFallback ? findVisibleTarget(fallbackTargetId) : null);
  if (!element) return null;

  clearSettingsSearchHighlights();

  const highlightHost =
    element.closest<HTMLElement>(
      ".settings-row, .appearance-reading-card, .background-settings-row, [data-settings-highlight-host]",
    ) ?? element;

  highlightHost.setAttribute("data-settings-search-highlight", "true");
  highlightHost.scrollIntoView?.({ block: "center" });

  const control = element.matches(FOCUSABLE_SELECTOR)
    ? element
    : (highlightHost.querySelector<HTMLElement>(".settings-control") ?? highlightHost).querySelector<HTMLElement>(
        FOCUSABLE_SELECTOR,
      );
  control?.focus({ preventScroll: true });

  return highlightHost;
}
