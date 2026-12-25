import type { CliAppsPayload } from "../types";
import { readEndpoint, type WebUIMutationTransport, mutation, PACKAGE_MUTATION_TIMEOUT_MS } from "./transport";

export const fetchCliApps = /*#__PURE__*/ readEndpoint<CliAppsPayload>("/api/settings/cli-apps");
export const fetchInstalledCliApps = /*#__PURE__*/ readEndpoint<CliAppsPayload>("/api/settings/cli-apps?installed_only=1");

export async function runCliAppAction(
  transport: WebUIMutationTransport,
  action: "install" | "update" | "uninstall" | "test",
  name: string,
): Promise<CliAppsPayload> {
  const installs = action === "install" || action === "update";
  return mutation(transport, `settings.cli_app.${action}`, { name }, installs ? PACKAGE_MUTATION_TIMEOUT_MS : undefined);
}
