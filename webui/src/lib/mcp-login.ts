export type McpLoginRequest = { name: string; popup: Window | null };

// Reserve the window in the click handler, before loading the settings view.
export function openMcpLoginWindow(url = "about:blank"): Window | null {
  try {
    const popup = window.open(url, "nanobot-mcp-oauth", "popup,width=560,height=720,resizable=yes,scrollbars=yes");
    if (popup) popup.opener = null;
    return popup;
  } catch {
    return null;
  }
}
