export interface ComponentSource {
  path: string;
  name: string;
  group: string;
  exports: string[];
  usedBy: string[];
  source: string;
}

export const foundationPath = "webui/src/components/ui/";

export const STATIC_INVENTORY_FILE = "components-inventory.json";

export function normalizeGalleryBasePath(raw: string | undefined): string {
  const trimmed = (raw ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const collapsed = trimmed.replace(/^\/+|\/+$/g, "");
  return collapsed ? `/${collapsed}/` : "/";
}

export function galleryInventoryUrl(
  isDev: boolean = import.meta.env.DEV,
  baseUrl: string = import.meta.env.BASE_URL,
): string {
  if (isDev) return "/__nanobot_components";
  return `${normalizeGalleryBasePath(baseUrl)}${STATIC_INVENTORY_FILE}`;
}
