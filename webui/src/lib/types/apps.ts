interface AppPackageRef {
  manager: string;
  name?: string;
}

interface AppCapability {
  type: "cli" | "mcp" | "skill" | string;
  entry_point?: string;
  package?: AppPackageRef;
  path?: string;
  transport?: string;
  command?: string;
  args?: string[];
  url?: string;
  fields?: Array<{
    name: string;
    target?: string;
    required?: boolean;
    secret?: boolean;
    env_var?: string | null;
  }>;
}

interface AppPlan {
  supported: boolean;
  strategy?: string;
  managed_paths?: string[];
  verification?: string[];
}

interface AppTrust {
  registry: string;
  level: string;
  review_status: string;
}

interface AppPresentation {
  display_name: string;
  description: string;
  category: string;
  logo_url?: string | null;
  brand_color?: string | null;
}

export interface AppManifest extends AppPresentation {
  schema: "agent-app.v1" | string;
  id: string;
  version?: string;
  source: string;
  docs_url?: string | null;
  capabilities: AppCapability[];
  install: AppPlan;
  remove: AppPlan;
  trust: AppTrust;
}

export interface AppListing extends AppPresentation {
  name: string;
  requires: string;
  install_supported: boolean;
  installed: boolean;
  available: boolean;
  manifest?: AppManifest;
}

export interface CliAppInfo extends AppListing {
  source: string;
  entry_point: string;
  status: "installed" | "missing" | "available" | "unsupported" | "not_installed" | string;
  skill_installed: boolean;
}

export interface AppInstallResult {
  ok: boolean;
  message: string;
  installed?: boolean;
  removed?: boolean;
  verification?: string[];
  verification_failed?: string[];
}

export interface CliAppsPayload {
  apps: CliAppInfo[];
  installed_count: number;
  catalog_updated_at?: string | null;
  catalog_refresh_pending?: boolean;
  last_action?: AppInstallResult & {
    output?: string | null;
    still_available?: boolean;
  };
}
