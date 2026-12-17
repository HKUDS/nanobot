import type { CliAppsPayload } from "../types";
import {
  readEndpoint, type WebUIMutationTransport, mutation, PACKAGE_MUTATION_TIMEOUT_MS,
  API_MUTATION_TIMEOUT_MS,
} from "./transport";

export const fetchCliApps = readEndpoint<CliAppsPayload>("/api/settings/cli-apps");
export const fetchInstalledCliApps = readEndpoint<CliAppsPayload>("/api/settings/cli-apps?installed_only=1");

export async function runCliAppAction(
  transport: WebUIMutationTransport,
  action: "install" | "update" | "uninstall" | "test",
  name: string,
): Promise<CliAppsPayload> {
  return mutation<CliAppsPayload>(
    transport,
    `settings.cli_app.${action}`,
    { name },
    action === "install" || action === "update"
      ? PACKAGE_MUTATION_TIMEOUT_MS
      : API_MUTATION_TIMEOUT_MS,
  );
}
