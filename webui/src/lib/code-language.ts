const LANGUAGE_ALIASES: Record<string, string> = {
  cjs: "javascript",
  dockerfile: "docker",
  htm: "markup",
  html: "markup",
  js: "javascript",
  md: "markdown",
  mts: "typescript",
  py: "python",
  rb: "ruby",
  sh: "bash",
  shell: "bash",
  svg: "markup",
  ts: "typescript",
  txt: "text",
  xml: "markup",
  yml: "yaml",
  zsh: "bash",
};

const FILE_NAME_LANGUAGES: Record<string, string> = {
  "cmakelists.txt": "cmake",
  dockerfile: "docker",
  gemfile: "ruby",
  makefile: "makefile",
  procfile: "ruby",
};

// Other extensions already normalize as language names or Markdown fence aliases.
const EXTENSION_LANGUAGES: Record<string, string> = {
  cc: "cpp",
  conf: "text",
  cs: "csharp",
  cts: "typescript",
  cxx: "cpp",
  env: "bash",
  h: "c",
  hpp: "cpp",
  jsonl: "json",
  kt: "kotlin",
  kts: "kotlin",
  mdx: "markdown",
  mjs: "javascript",
  ps1: "powershell",
  pyi: "python",
  rs: "rust",
};

export function normalizeCodeLanguage(language?: string | null): string {
  const normalized = language?.trim().toLowerCase();
  if (!normalized) return "text";
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

export function codeLanguageFromPath(path?: string | null): string {
  if (!path?.trim()) return "text";
  const normalizedPath = path
    .split("?", 1)[0]!
    .split("#", 1)[0]!
    .replace(/:\d+(?::\d+)?$/, "")
    .replace(/\\/g, "/");
  const name = normalizedPath.split("/").pop()?.toLowerCase() ?? "";
  if (!name) return "text";
  if (name.startsWith("dockerfile.")) return "docker";
  const namedLanguage = FILE_NAME_LANGUAGES[name];
  if (namedLanguage) return namedLanguage;
  const extension = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (!extension) return "text";
  return normalizeCodeLanguage(EXTENSION_LANGUAGES[extension] ?? extension);
}
