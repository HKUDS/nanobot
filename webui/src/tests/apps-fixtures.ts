// Test inputs specify the gateway's readiness and grouping, not the UI's interpretation.
export function cliCard<T extends { name: string }>(app: T, ready = true, plugin?: unknown) {
  return { id: `cli:${app.name}`, kind: "cli", ready, app, plugin } as const;
}

export function mcpCard<T extends { name: string }>(preset: T, ready = false) {
  return { id: `mcp:${preset.name}`, kind: "mcp", ready, preset } as const;
}

export function pluginCard<T extends { name: string }>(preset: T, ready = false) {
  return { id: `plugin:${preset.name}`, kind: "plugin", ready, preset } as const;
}
