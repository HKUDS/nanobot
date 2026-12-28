import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postcss from "postcss";

const TOP_LEVEL_KEYBOARD_GATE_RE =
  /(?:(?::root|html)\s*:not\(\s*\[data-focus-modality\s*=\s*(?:["']?pointer["']?)\s*\]\s*\)|\[data-focus-modality\s*=\s*(?:["']?keyboard["']?)\s*\])/i;
const EXPLICIT_A11Y_MEDIA_RE = /(?:forced-colors\s*:\s*active|prefers-contrast\s*:\s*more)/i;
const FOCUS_PSEUDO_RE = /:focus(?:-visible|-within)?\b/i;
const DIRECT_FOCUS_PSEUDO_RE = /:focus(?:-visible)?(?![a-z0-9_-])/i;
const APPLY_FOCUS_RING_TOKEN_RE = /^(?:outline(?:$|-(?!none\b|0\b|offset\b))|ring(?:$|-(?!0\b|none\b)))/;
const REQUIRED_EXCLUDED_NON_TEXT_INPUT_TYPES = [
  "button",
  "submit",
  "reset",
  "checkbox",
  "radio",
  "range",
  "file",
  "color",
  "image",
];
const EXPLICIT_TEXT_INPUT_TYPES = new Set([
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
  "date",
  "month",
  "week",
  "time",
  "datetime-local",
]);

function stripEscapesAndQuotes(text) {
  return text
    .replace(/\\./g, "")
    .replace(/["'](?:\\.|[^"'\\])*["']/g, '""');
}

function splitTopLevelCommas(text) {
  const parts = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const segment = text.slice(start, i).trim();
      if (segment) parts.push(segment);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function findMatchingParen(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

export function isSelectorGatedOnKeyboardModality(selector) {
  let topLevel = "";
  const whereOrIsArgs = [];
  let quote = null;
  let bracketDepth = 0;

  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      topLevel += ch;
      if (ch === "\\" && i + 1 < selector.length) {
        i += 1;
        topLevel += selector[i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < selector.length) {
      topLevel += ch + selector[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      topLevel += ch;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      topLevel += ch;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      topLevel += ch;
      continue;
    }
    if (bracketDepth === 0 && ch === "(") {
      const closeIndex = findMatchingParen(selector, i);
      if (/:(?:where|is)$/i.test(topLevel)) {
        whereOrIsArgs.push(selector.slice(i + 1, closeIndex));
        topLevel += "()";
      } else if (/(?::root|html)\s*:not$/i.test(topLevel)) {
        topLevel += selector.slice(i, closeIndex + 1);
      } else {
        topLevel += "()";
      }
      i = closeIndex;
      continue;
    }
    topLevel += ch;
  }

  if (TOP_LEVEL_KEYBOARD_GATE_RE.test(topLevel)) return true;

  for (const arg of whereOrIsArgs) {
    const branches = splitTopLevelCommas(arg);
    if (branches.length > 0 && branches.every((branch) => isSelectorGatedOnKeyboardModality(branch))) {
      return true;
    }
  }

  return false;
}

function extractSubjectCompound(selector) {
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  let lastSplit = -1;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && /[\s>+~]/.test(ch)) {
      lastSplit = i;
    }
  }
  return selector.slice(lastSplit + 1).trim();
}

function parseCompoundParts(compound) {
  let typeName = "";
  let pos = 0;
  const typeMatch = /^[a-z][a-z0-9-]*/i.exec(compound);
  if (typeMatch) {
    typeName = typeMatch[0].toLowerCase();
    pos = typeMatch[0].length;
  }

  const attrs = [];
  const pseudos = [];
  let topLevelText = compound.slice(0, pos);
  let quote = null;

  for (let i = pos; i < compound.length; i += 1) {
    const ch = compound[i];
    if (quote) {
      topLevelText += ch;
      if (ch === "\\" && i + 1 < compound.length) {
        i += 1;
        topLevelText += compound[i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < compound.length) {
      topLevelText += ch + compound[i + 1];
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      topLevelText += ch;
      continue;
    }
    if (ch === "[") {
      let end = i + 1;
      let attrQuote = null;
      for (; end < compound.length; end += 1) {
        const ach = compound[end];
        if (attrQuote) {
          if (ach === "\\") {
            end += 1;
            continue;
          }
          if (ach === attrQuote) attrQuote = null;
          continue;
        }
        if (ach === "\\") {
          end += 1;
          continue;
        }
        if (ach === '"' || ach === "'") {
          attrQuote = ach;
          continue;
        }
        if (ach === "]") break;
      }
      attrs.push(compound.slice(i, end + 1));
      topLevelText += "[]";
      i = end;
      continue;
    }
    if (ch === "(") {
      const closeIndex = findMatchingParen(compound, i);
      const pseudoMatch = /:([a-z-]+)$/i.exec(topLevelText);
      if (pseudoMatch) {
        pseudos.push({
          name: pseudoMatch[1].toLowerCase(),
          arg: compound.slice(i + 1, closeIndex),
        });
      }
      topLevelText += "()";
      i = closeIndex;
      continue;
    }
    topLevelText += ch;
  }

  const hasDirectFocusPseudo = DIRECT_FOCUS_PSEUDO_RE.test(stripEscapesAndQuotes(topLevelText));
  return { typeName, attrs, pseudos, hasDirectFocusPseudo };
}

function isStrictTextEntryCompound(compound, allowKeyboardBranch) {
  if (!compound) return false;
  const { typeName, attrs, pseudos } = parseCompoundParts(compound);

  if (typeName === "textarea") return true;

  const hasContentEditable = attrs.some((attr) =>
    /^\[\s*contenteditable(?:\s*=\s*(?:["']?(?:true|plaintext-only|)["']?))?(?:\s+[is])?\s*\]$/i.test(attr),
  );
  const hasContentEditableFalse = attrs.some((attr) =>
    /^\[\s*contenteditable\s*=\s*["']?false["']?(?:\s+[is])?\s*\]$/i.test(attr),
  );
  if (hasContentEditable && !hasContentEditableFalse) return true;

  if (typeName === "input") {
    const hasExplicitTextType = attrs.some((attr) => {
      const match = /^\[\s*type\s*=\s*["']?([a-z-]+)["']?(?:\s+[is])?\s*\]$/i.exec(attr);
      return Boolean(match && EXPLICIT_TEXT_INPUT_TYPES.has(match[1].toLowerCase()));
    });
    if (hasExplicitTextType) return true;

    const excludedTypes = new Set();
    for (const pseudo of pseudos) {
      if (pseudo.name !== "not") continue;
      for (const item of splitTopLevelCommas(pseudo.arg)) {
        const match = /^\[\s*type\s*=\s*["']?([a-z-]+)["']?(?:\s+[is])?\s*\]$/i.exec(item);
        if (match) excludedTypes.add(match[1].toLowerCase());
      }
    }
    if (REQUIRED_EXCLUDED_NON_TEXT_INPUT_TYPES.every((type) => excludedTypes.has(type))) {
      return true;
    }
  }

  for (const pseudo of pseudos) {
    if (pseudo.name === "where" || pseudo.name === "is") {
      const branches = splitTopLevelCommas(pseudo.arg);
      if (
        branches.length > 0
        && branches.every((branch) =>
          (allowKeyboardBranch && isSelectorGatedOnKeyboardModality(branch))
          || isStrictTextEntryFocusSelector(branch, allowKeyboardBranch),
        )
      ) {
        return true;
      }
    }
    if (pseudo.name === "has") {
      const branches = splitTopLevelCommas(pseudo.arg);
      if (
        branches.length > 0
        && branches.every((branch) => {
          const innerSubject = extractSubjectCompound(branch);
          const innerParts = parseCompoundParts(innerSubject);
          return innerParts.hasDirectFocusPseudo && isStrictTextEntryCompound(innerSubject, false);
        })
      ) {
        return true;
      }
    }
  }

  return false;
}

export function isStrictTextEntryFocusSelector(selector, allowKeyboardBranch = true) {
  const subject = extractSubjectCompound(selector);
  return isStrictTextEntryCompound(subject, allowKeyboardBranch);
}

function isInsideExplicitA11yMedia(node) {
  let current = node.parent;
  while (current) {
    if (current.type === "atrule" && current.name.toLowerCase() === "media") {
      const branches = splitTopLevelCommas(current.params);
      if (branches.length > 0 && branches.every((branch) => EXPLICIT_A11Y_MEDIA_RE.test(branch))) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

function isClearingOutlineValue(rawValue) {
  const value = rawValue.replace(/!important$/i, "").trim().toLowerCase();
  return (
    value === "none"
    || /^0(?:[a-z%]+)?$/.test(value)
    || /\bnone\b/.test(value)
    || /\btransparent\b/.test(value)
    || /^0(?:[a-z%]+)?\s/.test(value)
  );
}

function isZeroBoxShadow(rawValue, rule) {
  const value = rawValue.replace(/!important$/i, "").trim().toLowerCase();
  if (value === "none" || /^0(?:[a-z%]+)?\s+0(?:[a-z%]+)?\s+#0000$/.test(value)) return true;
  if (!value.includes("var(--tw-ring-shadow")) return false;
  return (rule.nodes ?? []).some(
    (node) => node.type === "decl"
      && node.prop.toLowerCase() === "--tw-ring-shadow"
      && /calc\(\s*0(?:px)?\s*\+/.test(node.value.toLowerCase()),
  );
}

function findFocusRingReason(rule) {
  for (const child of rule.nodes ?? []) {
    if (child.type === "decl") {
      const prop = child.prop.toLowerCase();
      const value = child.value.replace(/!important$/i, "").trim().toLowerCase();
      if (prop === "outline" && !isClearingOutlineValue(child.value)) {
        return `outline (${child.value.trim()}) paints a focus ring without keyboard modality or explicit accessibility gating`;
      }
      if (prop === "outline-style" && value !== "none") {
        return `outline-style (${child.value.trim()}) paints a focus ring without keyboard modality or explicit accessibility gating`;
      }
      if (prop === "outline-width" && !/^0(?:[a-z%]+)?$/.test(value)) {
        return `outline-width (${child.value.trim()}) paints a focus ring without keyboard modality or explicit accessibility gating`;
      }
      if (prop === "box-shadow" && !isZeroBoxShadow(child.value, rule)) {
        return "box-shadow paints a focus ring without keyboard modality or explicit accessibility gating";
      }
    } else if (child.type === "atrule" && child.name.toLowerCase() === "apply") {
      const tokens = child.params.trim().split(/\s+/).filter(Boolean);
      const offending = tokens.find((token) => APPLY_FOCUS_RING_TOKEN_RE.test(token));
      if (offending) {
        return `@apply ${offending} paints a focus ring without keyboard modality or explicit accessibility gating`;
      }
    }
  }
  return null;
}

export function findCssFocusModalityViolations(cssText, filePath = "<css>") {
  const root = postcss.parse(cssText, { from: filePath });
  const violations = [];

  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && /keyframes$/i.test(rule.parent.name)) return;
    if (isInsideExplicitA11yMedia(rule)) return;

    const reason = findFocusRingReason(rule);
    if (!reason) return;

    for (const selector of splitTopLevelCommas(rule.selector)) {
      if (!FOCUS_PSEUDO_RE.test(stripEscapesAndQuotes(selector))) continue;
      if (isSelectorGatedOnKeyboardModality(selector) || isStrictTextEntryFocusSelector(selector)) continue;
      violations.push({
        file: filePath,
        line: rule.source?.start?.line ?? 1,
        selector,
        reason,
      });
    }
  });

  return violations;
}

function collectCssFiles(dir, skipDirs = new Set()) {
  const results = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      results.push(...collectCssFiles(path.join(dir, entry.name), skipDirs));
    } else if (entry.isFile() && entry.name.endsWith(".css")) {
      results.push(path.join(dir, entry.name));
    }
  }
  return results;
}

export function findRepoFocusModalityViolations(repoRoot) {
  const roots = [
    { dir: path.join(repoRoot, "webui", "src"), skip: new Set(["tests", "dev"]) },
  ];
  const channelsDir = path.join(repoRoot, "nanobot", "channels");
  try {
    for (const entry of readdirSync(channelsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        roots.push({ dir: path.join(channelsDir, entry.name, "webui"), skip: new Set(["tests"]) });
      }
    }
  } catch {
    // Optional channel plugin directory.
  }

  const violations = [];
  for (const { dir, skip } of roots) {
    for (const file of collectCssFiles(dir, skip).sort()) {
      const relative = path.relative(repoRoot, file).replaceAll("\\", "/");
      violations.push(...findCssFocusModalityViolations(readFileSync(file, "utf8"), relative));
    }
  }
  return violations;
}

function findDistFocusModalityViolations(distDir) {
  const files = collectCssFiles(distDir).sort();
  if (files.length === 0) {
    throw new Error(`No compiled CSS assets found under ${distDir}`);
  }
  const violations = [];
  for (const file of files) {
    const relative = path.relative(distDir, file).replaceAll("\\", "/");
    violations.push(...findCssFocusModalityViolations(readFileSync(file, "utf8"), relative));
  }
  return violations;
}

const isEntrypoint = Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const distIndex = process.argv.indexOf("--dist");
  const violations = distIndex >= 0
    ? findDistFocusModalityViolations(path.resolve(process.argv[distIndex + 1] ?? ""))
    : findRepoFocusModalityViolations(fileURLToPath(new URL("../../", import.meta.url)));

  if (violations.length > 0) {
    for (const violation of violations) {
      console.error(`${violation.file}:${violation.line}: ${violation.reason}\n  selector: ${violation.selector}`);
    }
    process.exit(1);
  }
}
