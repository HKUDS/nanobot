import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EM_DASH = "\u2014";
const MIDDLE_DOT_SEPARATOR_RE = /(?:\s\u00b7|\u00b7\s|^\s*\u00b7\s*$)/;

function collectJsonFiles(dir) {
  const results = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectJsonFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".json")) results.push(full);
  }
  return results;
}

function collectCopyViolations(value, keyPath, out) {
  if (typeof value === "string") {
    if (value.includes(EM_DASH)) {
      out.push({ key: keyPath, value, reason: `em-dash ("${EM_DASH}")` });
    }
    if (MIDDLE_DOT_SEPARATOR_RE.test(value)) {
      out.push({ key: keyPath, value, reason: 'middle-dot separator ("·")' });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectCopyViolations(item, `${keyPath}[${index}]`, out));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      collectCopyViolations(nested, keyPath ? `${keyPath}.${key}` : key, out);
    }
  }
}

export function findLocaleCopyViolations(repoRoot) {
  const roots = [path.join(repoRoot, "webui", "src", "i18n", "locales")];
  const channelsDir = path.join(repoRoot, "nanobot", "channels");
  try {
    for (const entry of readdirSync(channelsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        roots.push(path.join(channelsDir, entry.name, "webui", "locales"));
      }
    }
  } catch {
    // Optional channel plugin directory.
  }

  const jsonFiles = roots.flatMap((root) => collectJsonFiles(root));
  const paletteFile = path.join(repoRoot, "nanobot", "command", "locales", "palette.json");
  if (existsSync(paletteFile)) {
    jsonFiles.push(paletteFile);
  }

  const violations = [];
  for (const file of jsonFiles) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const matches = [];
    collectCopyViolations(parsed, "", matches);
    for (const match of matches) {
      violations.push({
        file: path.relative(repoRoot, file).replaceAll("\\", "/"),
        key: match.key,
        value: match.value,
        reason: match.reason,
      });
    }
  }
  for (const relPath of ["webui/index.html", "webui/gallery.html"]) {
    const htmlPath = path.join(repoRoot, ...relPath.split("/"));
    try {
      readFileSync(htmlPath, "utf8").split("\n").forEach((line, index) => {
        if (line.includes(EM_DASH)) {
          violations.push({
            file: relPath,
            key: `line ${index + 1}`,
            value: line.trim(),
            reason: `em-dash ("${EM_DASH}")`,
          });
        }
        if (MIDDLE_DOT_SEPARATOR_RE.test(line)) {
          violations.push({
            file: relPath,
            key: `line ${index + 1}`,
            value: line.trim(),
            reason: 'middle-dot separator ("·")',
          });
        }
      });
    } catch {
      // Optional entry file.
    }
  }
  return violations;
}

if (import.meta.main) {
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
  const violations = findLocaleCopyViolations(repoRoot);
  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(
        `${violation.file} (${violation.key}): Do not use ${violation.reason} in locale copy: ${JSON.stringify(violation.value)}`,
      );
    }
    process.exit(1);
  }
}
