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

  for (const node of document.querySelectorAll<HTMLElement>("[data-settings-target]")) {
    if (node.dataset.settingsTarget === id && isVisibleTarget(node)) {
      return node;
    }
  }
  return null;
}

const HIGHLIGHT_ATTR = "data-settings-search-highlight";
const HIGHLIGHT_DURATION_MS = 2000;

let activeHighlight: { element: HTMLElement; timer: number } | null = null;

export function clearSettingsSearchHighlight(): void {
  if (!activeHighlight) return;
  window.clearTimeout(activeHighlight.timer);
  activeHighlight.element.removeAttribute(HIGHLIGHT_ATTR);
  activeHighlight = null;
}

function highlightSearchTarget(host: HTMLElement): void {
  clearSettingsSearchHighlight();
  void host.offsetWidth;
  host.setAttribute(HIGHLIGHT_ATTR, "true");
  const timer = window.setTimeout(() => {
    host.removeAttribute(HIGHLIGHT_ATTR);
    if (activeHighlight?.element === host) activeHighlight = null;
  }, HIGHLIGHT_DURATION_MS);
  activeHighlight = { element: host, timer };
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

  const rowHost =
    element.closest<HTMLElement>(
      ".settings-row, .appearance-reading-card, [data-settings-highlight-host]",
    ) ?? element;

  rowHost.scrollIntoView?.({ block: "center" });
  highlightSearchTarget(rowHost);

  const control = element.matches(FOCUSABLE_SELECTOR)
    ? element
    : (rowHost.querySelector<HTMLElement>(".settings-control") ?? rowHost).querySelector<HTMLElement>(
        FOCUSABLE_SELECTOR,
      );
  control?.focus({ preventScroll: true });

  return rowHost;
}
