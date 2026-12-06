import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.dirname(path.dirname(SCRIPT_DIR));

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css"];
const INDEX_FILES = ["index.ts", "index.tsx", "index.mts", "index.js", "index.jsx"];
const IGNORED_DIRS = new Set(["node_modules", "dist", "coverage", "test-results", ".git", "__pycache__"]);

// Global/foundation files whose changes must fail-closed to full WebUI suites.
const GLOBAL_WEBUI_FILES = new Set([
  "webui/package.json",
  "webui/bun.lock",
  "webui/vite.config.ts",
  "webui/playwright.config.ts",
  "webui/tsconfig.json",
  "webui/tsconfig.build.json",
  "webui/tsconfig.browser.json",
  "webui/tailwind.config.js",
  "webui/postcss.config.js",
  "webui/eslint.config.js",
  "webui/index.html",
  "webui/gallery.html",
  "webui/src/globals.css",
  "webui/src/tests/setup.ts",
  "webui/browser/fixture.html",
  "webui/browser/fixture.tsx",
  "scripts/check_client_import_boundaries.mjs",
  "scripts/check_client_import_boundaries.test.mjs",
]);

const GLOBAL_WEBUI_PREFIXES = [
  "webui/src/i18n/",
  "webui/scripts/",
  "packages/client-events/",
  "nanobot/webui/",
  "nanobot/channels/websocket/",
  "nanobot/command/locales/",
  ".github/workflows/",
];

const STARTUP_SKELETON_CSS = [
  "webui/src/components/content-column.css",
  "webui/src/components/settings/shared/catalog-layout.css",
  "webui/src/components/startup-skeleton.css",
  "webui/src/components/conversation-placeholders.css",
  "webui/src/components/startup-conversation.css",
  "webui/src/components/startup-management.css",
];

const WEBKIT_RESIZE_SPEC = "browser/welcome-resize.spec.ts";

let cachedTs = null;
function loadTypescript(repoRoot) {
  if (cachedTs) return cachedTs;
  const webuiPkg = path.join(repoRoot, "webui", "package.json");
  const fallbackPkg = path.join(DEFAULT_REPO_ROOT, "webui", "package.json");
  const pkgPath = existsSync(webuiPkg) ? webuiPkg : fallbackPkg;
  cachedTs = createRequire(pkgPath)("typescript");
  return cachedTs;
}

function toPosix(value) {
  return value.replaceAll("\\", "/").replace(/^\.\//, "");
}

function walkFiles(dir, repoRoot, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, repoRoot, out);
    } else if (entry.isFile()) {
      out.push(toPosix(path.relative(repoRoot, full)));
    }
  }
}

export function isUnitTestFile(relPath) {
  return (
    /^webui\/src\/.+\.(?:test|spec)\.(?:ts|tsx)$/.test(relPath)
    || /^nanobot\/channels\/[^/]+\/tests\/webui\/.+\.(?:test|spec)\.(?:ts|tsx)$/.test(relPath)
  );
}

export function isBrowserSpecFile(relPath) {
  return /^webui\/browser\/.+\.spec\.ts$/.test(relPath);
}

export function isProductionWebuiSource(relPath) {
  if (isUnitTestFile(relPath) || isBrowserSpecFile(relPath)) return false;
  if (relPath.endsWith(".d.ts") || relPath.startsWith("webui/src/tests/") || relPath.startsWith("webui/src/dev/")) {
    return false;
  }
  return (
    (/^webui\/src\/.+\.(?:ts|tsx|js|jsx|css)$/.test(relPath))
    || (/^nanobot\/channels\/[^/]+\/webui\/.+\.(?:ts|tsx|js|jsx|css)$/.test(relPath))
  );
}

function isWebuiRelevantPath(relPath) {
  if (isGlobalWebuiTrigger(relPath)) return true;
  if (relPath.startsWith("webui/")) return true;
  if (/^nanobot\/channels\/[^/]+\/(?:webui|tests\/webui)\//.test(relPath)) return true;
  return false;
}

function isGlobalWebuiTrigger(relPath) {
  if (GLOBAL_WEBUI_FILES.has(relPath)) return true;
  if (relPath.startsWith("nanobot/channels/websocket/tests/")) return false;
  return GLOBAL_WEBUI_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function isIgnorableDocPath(relPath) {
  return relPath.endsWith(".md") || relPath.endsWith(".txt") || relPath === "webui/test-timings.json";
}

function toWebuiRelative(relPath) {
  if (relPath.startsWith("webui/")) return relPath.slice("webui/".length);
  return `../${relPath}`;
}

function globToRegExp(pattern) {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close > i) {
        const alts = pattern.slice(i + 1, close).split(",").map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&"));
        out += `(?:${alts.join("|")})`;
        i = close + 1;
      } else {
        out += "\\{";
        i += 1;
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
      i += 1;
    } else {
      out += ch;
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out);
}

function resolveSpecifier(fromRelPath, rawSpecifier, fileSet) {
  if (!rawSpecifier) return null;
  const specifier = rawSpecifier.split(/[?#]/, 1)[0];
  if (!specifier) return null;

  let candidateBase;
  if (specifier.startsWith("@/")) {
    candidateBase = `webui/src/${specifier.slice(2)}`;
  } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
    candidateBase = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), specifier)));
  } else if (specifier.startsWith("/browser/") || specifier.startsWith("/src/")) {
    candidateBase = `webui${specifier}`;
  } else {
    return null;
  }

  if (fileSet.has(candidateBase)) return candidateBase;
  for (const ext of RESOLVE_EXTENSIONS) {
    if (fileSet.has(candidateBase + ext)) return candidateBase + ext;
  }
  for (const idx of INDEX_FILES) {
    const joined = `${candidateBase}/${idx}`;
    if (fileSet.has(joined)) return joined;
  }
  return null;
}

function resolveGlobPatterns(fromRelPath, patterns, allFiles) {
  const positive = [];
  const negative = [];
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const isNeg = raw.startsWith("!");
    const pat = isNeg ? raw.slice(1) : raw;
    let normalized;
    if (pat.startsWith("@/")) {
      normalized = `webui/src/${pat.slice(2)}`;
    } else if (pat.startsWith("./") || pat.startsWith("../")) {
      normalized = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), pat)));
    } else if (pat.startsWith("/")) {
      normalized = `webui${pat}`;
    } else {
      continue;
    }
    (isNeg ? negative : positive).push(globToRegExp(normalized));
  }
  if (!positive.length) return [];
  const matches = [];
  for (const file of allFiles) {
    if (positive.some((re) => re.test(file)) && !negative.some((re) => re.test(file))) {
      matches.push(file);
    }
  }
  return matches;
}

function stringLiteralText(ts, node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function isPureTypeImport(ts, node) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return false; // side-effect import: import "./foo.css"
    if (clause.isTypeOnly) return true;
    if (clause.name) return false;
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
      return bindings.elements.every((el) => el.isTypeOnly);
    }
    return false;
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true;
    if (node.exportClause && ts.isNamedExports(node.exportClause) && node.exportClause.elements.length > 0) {
      return node.exportClause.elements.every((el) => el.isTypeOnly);
    }
    return false;
  }
  return false;
}

function parseCodeDependencies(ts, relPath, sourceText, fileSet, allFiles) {
  const deps = new Set();
  const isFixtureRouter = relPath === "webui/browser/fixture.tsx";
  const tree = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);

  function addSpec(specifier) {
    const resolved = resolveSpecifier(relPath, specifier, fileSet);
    if (resolved) deps.add(resolved);
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (!isPureTypeImport(ts, node)) {
        addSpec(stringLiteralText(ts, node.moduleSpecifier));
      }
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      // Dynamic import("...") — skip inside fixture.tsx's switch (handled per-case)
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && !isFixtureRouter) {
        addSpec(stringLiteralText(ts, node.arguments[0]));
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        addSpec(stringLiteralText(ts, node.arguments[0]));
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        const obj = node.expression.expression;
        const prop = node.expression.name.text;
        // vi.mock / vi.doMock / vi.unmock / vi.importActual / vi.importMock
        if (
          ts.isIdentifier(obj)
          && obj.text === "vi"
          && ["mock", "doMock", "unmock", "importActual", "importMock"].includes(prop)
        ) {
          addSpec(stringLiteralText(ts, node.arguments[0]));
        }
        // import.meta.glob(...)
        if (
          prop === "glob"
          && ts.isMetaProperty(obj)
          && obj.keywordToken === ts.SyntaxKind.ImportKeyword
        ) {
          const arg = node.arguments[0];
          const elems = ts.isArrayLiteralExpression(arg) ? arg.elements : [arg];
          const patterns = elems.map((el) => stringLiteralText(ts, el)).filter(Boolean);
          for (const target of resolveGlobPatterns(relPath, patterns, allFiles)) {
            deps.add(target);
          }
        }
      }
    } else if (
      ts.isNewExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "URL"
      && node.arguments
      && node.arguments.length >= 2
    ) {
      // new URL("./pele.worker.ts", import.meta.url)
      addSpec(stringLiteralText(ts, node.arguments[0]));
    }
    ts.forEachChild(node, visit);
  }

  visit(tree);
  return deps;
}

function parseCssDependencies(relPath, sourceText, fileSet) {
  const deps = new Set();
  const re = /@import\s+(?:url\()?["']([^"']+)["']\)?/g;
  for (const match of sourceText.matchAll(re)) {
    const resolved = resolveSpecifier(relPath, match[1], fileSet);
    if (resolved) deps.add(resolved);
  }
  return deps;
}

function parseFixtureRouter(ts, repoRoot, fileSet) {
  const relPath = "webui/browser/fixture.tsx";
  const fullPath = path.join(repoRoot, relPath);
  if (!existsSync(fullPath)) {
    return { commonDeps: new Set(), caseDeps: new Map() };
  }
  const sourceText = readFileSync(fullPath, "utf8");
  const tree = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);
  const commonDeps = new Set();
  const withClientDeps = new Set();
  const caseDeps = new Map();

  function collectImportsInSubtree(subtree, targetSet) {
    let callsWithClient = false;
    function walk(node) {
      if (ts.isCallExpression(node) && node.arguments.length > 0) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          const spec = stringLiteralText(ts, node.arguments[0]);
          const resolved = resolveSpecifier(relPath, spec, fileSet);
          if (resolved) targetSet.add(resolved);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "withClient") {
          callsWithClient = true;
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(subtree);
    return callsWithClient;
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && !isPureTypeImport(ts, node)) {
      const resolved = resolveSpecifier(relPath, stringLiteralText(ts, node.moduleSpecifier), fileSet);
      if (resolved) commonDeps.add(resolved);
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === "withClient") {
      collectImportsInSubtree(node, withClientDeps);
    }
    if (ts.isSwitchStatement(node)) {
      for (const clause of node.caseBlock.clauses) {
        const deps = new Set();
        const usesClient = collectImportsInSubtree(clause, deps);
        if (usesClient) {
          for (const d of withClientDeps) deps.add(d);
        }
        if (ts.isCaseClause(clause)) {
          const caseName = stringLiteralText(ts, clause.expression);
          if (caseName) caseDeps.set(caseName, deps);
        } else {
          caseDeps.set("__default__", deps);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(tree);
  // Ensure withClientDeps are attached even if switch appeared before withClient (defensive)
  for (const [, deps] of caseDeps) {
    if (deps.has("__WITH_CLIENT__")) {
      deps.delete("__WITH_CLIENT__");
      for (const d of withClientDeps) deps.add(d);
    }
  }
  return { commonDeps, caseDeps };
}

function extractBrowserSpecRoutes(specRelPath, helperTexts, fixtureRouter, fileSet) {
  const deps = new Set();
  const combined = helperTexts.join("\n");
  let matchedAnyRoute = false;

  // 1. /browser/fixture.html?case=<name>
  const cases = new Set();
  for (const m of combined.matchAll(/case=([a-z0-9-]+)/g)) {
    cases.add(m[1]);
  }
  for (const caseName of cases) {
    matchedAnyRoute = true;
    const mapped = fixtureRouter.caseDeps.get(caseName);
    if (mapped && mapped.size > 0) {
      for (const d of mapped) deps.add(d);
      for (const d of fixtureRouter.commonDeps) deps.add(d);
    } else {
      // Unknown fixture case — fail-closed by attaching full app + all fixtures
      if (fileSet.has("webui/src/main.tsx")) deps.add("webui/src/main.tsx");
      for (const [, dSet] of fixtureRouter.caseDeps) {
        for (const d of dSet) deps.add(d);
      }
    }
  }

  // 2. /browser/fixture.html without ?case= (uses default case: tall-dialog-fixture)
  if (/\/browser\/fixture\.html(?![?]|`\?case=|\?case=)/.test(combined) || /\/browser\/fixture\.html\?(?!case=)/.test(combined)) {
    matchedAnyRoute = true;
    const defaultDeps = fixtureRouter.caseDeps.get("__default__");
    if (defaultDeps) {
      for (const d of defaultDeps) deps.add(d);
    }
    for (const d of fixtureRouter.commonDeps) deps.add(d);
  }

  // 3. Dedicated HTML fixtures
  if (combined.includes("context-graph.html")) {
    matchedAnyRoute = true;
    if (fileSet.has("webui/browser/context-graph-fixture.tsx")) deps.add("webui/browser/context-graph-fixture.tsx");
  }
  if (combined.includes("overlay-focus.html")) {
    matchedAnyRoute = true;
    if (fileSet.has("webui/browser/overlay-focus-fixture.tsx")) deps.add("webui/browser/overlay-focus-fixture.tsx");
  }
  if (combined.includes("brand-mark.html")) {
    matchedAnyRoute = true;
    if (fileSet.has("webui/browser/brand-mark.html")) deps.add("webui/browser/brand-mark.html");
  }

  // 4. /gallery.html#component=<encoded> vs general /gallery.html
  const galleryComponents = [...combined.matchAll(/gallery\.html#component=([^'"`\s&]+)/g)];
  if (galleryComponents.length > 0) {
    matchedAnyRoute = true;
    for (const m of galleryComponents) {
      const decoded = decodeURIComponent(m[1]);
      if (fileSet.has(decoded)) deps.add(decoded);
    }
    if (fileSet.has("webui/src/dev/gallery/main.tsx")) deps.add("webui/src/dev/gallery/main.tsx");
  } else if (combined.includes("gallery.html")) {
    matchedAnyRoute = true;
    if (fileSet.has("webui/src/dev/gallery/main.tsx")) deps.add("webui/src/dev/gallery/main.tsx");
  }

  // 5. Root / hash app navigation (/, /#/..., /?...)
  if (/goto\([^)]*['"`]\/(?!browser\/|gallery\.html)/.test(combined)) {
    matchedAnyRoute = true;
    if (fileSet.has("webui/src/main.tsx")) deps.add("webui/src/main.tsx");
  }

  // Fail-closed: if we couldn't identify any route for a spec, connect it to main app entry
  if (!matchedAnyRoute && fileSet.has("webui/src/main.tsx")) {
    deps.add("webui/src/main.tsx");
  }

  return deps;
}

export function buildWebuiGraph(repoRoot) {
  const ts = loadTypescript(repoRoot);
  const allFiles = [];
  walkFiles(path.join(repoRoot, "webui", "src"), repoRoot, allFiles);
  walkFiles(path.join(repoRoot, "webui", "browser"), repoRoot, allFiles);
  walkFiles(path.join(repoRoot, "packages", "client-events"), repoRoot, allFiles);
  walkFiles(path.join(repoRoot, "nanobot", "command", "locales"), repoRoot, allFiles);

  const channelsDir = path.join(repoRoot, "nanobot", "channels");
  if (existsSync(channelsDir)) {
    for (const entry of readdirSync(channelsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      walkFiles(path.join(channelsDir, entry.name, "webui"), repoRoot, allFiles);
      walkFiles(path.join(channelsDir, entry.name, "tests", "webui"), repoRoot, allFiles);
    }
  }

  allFiles.sort();
  const fileSet = new Set(allFiles);
  const unitTests = allFiles.filter(isUnitTestFile);
  const browserSpecs = allFiles.filter(isBrowserSpecFile);

  const forwardDeps = new Map();
  const reverseDeps = new Map();
  const textCache = new Map();

  function addEdge(importer, dependency) {
    if (importer === dependency) return;
    if (!forwardDeps.has(importer)) forwardDeps.set(importer, new Set());
    forwardDeps.get(importer).add(dependency);
    if (!reverseDeps.has(dependency)) reverseDeps.set(dependency, new Set());
    reverseDeps.get(dependency).add(importer);
  }

  for (const relPath of allFiles) {
    const ext = path.posix.extname(relPath);
    if (!CODE_EXTENSIONS.has(ext) && ext !== ".css") continue;
    const full = path.join(repoRoot, relPath);
    const sourceText = readFileSync(full, "utf8");
    if (relPath.startsWith("webui/browser/")) textCache.set(relPath, sourceText);

    const deps = ext === ".css"
      ? parseCssDependencies(relPath, sourceText, fileSet)
      : parseCodeDependencies(ts, relPath, sourceText, fileSet, allFiles);
    for (const dep of deps) {
      addEdge(relPath, dep);
    }
  }

  // Startup skeleton CSS files are inlined by webui/vite.config.ts into index.html
  if (fileSet.has("webui/src/main.tsx")) {
    for (const css of STARTUP_SKELETON_CSS) {
      if (fileSet.has(css)) addEdge("webui/src/main.tsx", css);
    }
  }

  // Connect Playwright specs to their fixture cases / HTML entries / app entrypoints
  const fixtureRouter = parseFixtureRouter(ts, repoRoot, fileSet);
  for (const spec of browserSpecs) {
    // Collect spec text + directly imported browser helper texts
    const helperTexts = [textCache.get(spec) ?? ""];
    for (const dep of forwardDeps.get(spec) ?? []) {
      if (dep.startsWith("webui/browser/") && textCache.has(dep)) {
        helperTexts.push(textCache.get(dep));
      }
    }
    const routeDeps = extractBrowserSpecRoutes(spec, helperTexts, fixtureRouter, fileSet);
    for (const dep of routeDeps) {
      addEdge(spec, dep);
    }
  }

  return {
    allFiles,
    fileSet,
    unitTests,
    browserSpecs,
    forwardDeps,
    reverseDeps,
  };
}

export function analyzeWebuiImpact({
  repoRoot = DEFAULT_REPO_ROOT,
  changedFiles = [],
  event = "pull_request",
  forceFull = false,
  maxUnitRatio = 0.5,
  maxBrowserRatio = 0.5,
  graph = null,
}) {
  const g = graph ?? buildWebuiGraph(repoRoot);
  const allUnitRelative = g.unitTests.map(toWebuiRelative).sort();
  const allBrowserRelative = g.browserSpecs.map(toWebuiRelative).sort();

  const fullResult = (reason) => ({
    unit_mode: "full",
    browser_mode: "full",
    reason,
    unit_tests: allUnitRelative,
    browser_specs: allBrowserRelative,
    run_webkit_resize: true,
    total_unit_tests: allUnitRelative.length,
    total_browser_specs: allBrowserRelative.length,
    selected_unit_count: allUnitRelative.length,
    selected_browser_count: allBrowserRelative.length,
    traces: {},
  });

  if (forceFull) return fullResult("force_full requested");
  if (event !== "pull_request") return fullResult(`event=${event} requires full suite`);

  const normalized = [...new Set(changedFiles.map(toPosix).filter(Boolean))].sort();
  if (!normalized.length) return fullResult("no changed files provided");

  const relevant = normalized.filter((f) => isWebuiRelevantPath(f) && !isIgnorableDocPath(f));
  if (!relevant.length) {
    return {
      unit_mode: "affected",
      browser_mode: "affected",
      reason: "no WebUI-relevant files changed",
      unit_tests: [],
      browser_specs: [],
      run_webkit_resize: false,
      total_unit_tests: allUnitRelative.length,
      total_browser_specs: allBrowserRelative.length,
      selected_unit_count: 0,
      selected_browser_count: 0,
      traces: {},
    };
  }

  // Fail-closed on global/foundation files
  for (const file of relevant) {
    if (isGlobalWebuiTrigger(file)) {
      return fullResult(`global WebUI foundation file changed: ${file}`);
    }
  }

  // Fail-closed on unmapped files under webui/ or channel webui/
  const seeds = [];
  for (const file of relevant) {
    if (g.fileSet.has(file)) {
      seeds.push(file);
    } else if (!existsSync(path.join(repoRoot, file))) {
      // Deleted file — we don't know its prior dependents safely without base graph
      return fullResult(`deleted WebUI file requires full suite: ${file}`);
    } else {
      return fullResult(`unmapped WebUI file requires full suite: ${file}`);
    }
  }

  const unitTestSet = new Set(g.unitTests);
  const browserSpecSet = new Set(g.browserSpecs);

  const selectedUnit = new Set();
  const selectedBrowser = new Set();
  const traces = {};

  for (const seed of seeds) {
    const visited = new Set([seed]);
    const queue = [seed];
    const seedUnits = new Set();
    const seedBrowsers = new Set();

    while (queue.length > 0) {
      const current = queue.shift();
      if (unitTestSet.has(current)) seedUnits.add(current);
      if (browserSpecSet.has(current)) seedBrowsers.add(current);
      for (const dependent of g.reverseDeps.get(current) ?? []) {
        if (!visited.has(dependent)) {
          visited.add(dependent);
          queue.push(dependent);
        }
      }
    }

    // Fail-closed: a changed production WebUI source with 0 affected tests must not silently skip CI
    if (isProductionWebuiSource(seed) && seedUnits.size === 0 && seedBrowsers.size === 0) {
      return fullResult(`changed production WebUI file has 0 mapped tests: ${seed}`);
    }

    for (const u of seedUnits) selectedUnit.add(u);
    for (const b of seedBrowsers) selectedBrowser.add(b);
    traces[seed] = {
      unit_tests: [...seedUnits].map(toWebuiRelative).sort(),
      browser_specs: [...seedBrowsers].map(toWebuiRelative).sort(),
    };
  }

  const unitList = [...selectedUnit].map(toWebuiRelative).sort();
  const browserList = [...selectedBrowser].map(toWebuiRelative).sort();

  const unitRatio = allUnitRelative.length > 0 ? unitList.length / allUnitRelative.length : 0;
  const browserRatio = allBrowserRelative.length > 0 ? browserList.length / allBrowserRelative.length : 0;

  const unitMode = unitRatio > maxUnitRatio ? "full" : "affected";
  const browserMode = browserRatio > maxBrowserRatio ? "full" : "affected";
  const finalUnits = unitMode === "full" ? allUnitRelative : unitList;
  const finalBrowsers = browserMode === "full" ? allBrowserRelative : browserList;

  const reasons = [];
  if (unitMode === "full") {
    reasons.push(`unit fan-out ${unitList.length}/${allUnitRelative.length} (${(unitRatio * 100).toFixed(1)}%) > ${(maxUnitRatio * 100).toFixed(0)}%`);
  }
  if (browserMode === "full") {
    reasons.push(`browser fan-out ${browserList.length}/${allBrowserRelative.length} (${(browserRatio * 100).toFixed(1)}%) > ${(maxBrowserRatio * 100).toFixed(0)}%`);
  }

  return {
    unit_mode: unitMode,
    browser_mode: browserMode,
    reason: reasons.length ? reasons.join("; ") : "affected WebUI tests selected via TypeScript AST graph",
    unit_tests: finalUnits,
    browser_specs: finalBrowsers,
    run_webkit_resize: browserMode === "full" || finalBrowsers.includes(WEBKIT_RESIZE_SPEC),
    total_unit_tests: allUnitRelative.length,
    total_browser_specs: allBrowserRelative.length,
    selected_unit_count: finalUnits.length,
    selected_browser_count: finalBrowsers.length,
    traces,
  };
}

function readChangedFilesFromGit(repoRoot, base, head) {
  const output = execFileSync("git", ["diff", "--name-only", `${base}...${head}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function main() {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: DEFAULT_REPO_ROOT },
      event: { type: "string", default: "pull_request" },
      "force-full": { type: "boolean", default: false },
      base: { type: "string" },
      head: { type: "string", default: "HEAD" },
      "changed-file": { type: "string", multiple: true, default: [] },
      "changed-files-json": { type: "string" },
      "max-unit-ratio": { type: "string", default: "0.5" },
      "max-browser-ratio": { type: "string", default: "0.5" },
      output: { type: "string" },
      format: { type: "string", default: "json" },
    },
  });

  const repoRoot = path.resolve(values.root);
  let changedFiles = [...values["changed-file"]];
  if (values["changed-files-json"] && existsSync(values["changed-files-json"]) && statSync(values["changed-files-json"]).size > 0) {
    const parsed = JSON.parse(readFileSync(values["changed-files-json"], "utf8"));
    if (Array.isArray(parsed)) changedFiles.push(...parsed);
  }
  if (!changedFiles.length && values.base) {
    changedFiles = readChangedFilesFromGit(repoRoot, values.base, values.head);
  }

  const result = analyzeWebuiImpact({
    repoRoot,
    changedFiles,
    event: values.event,
    forceFull: values["force-full"],
    maxUnitRatio: Number(values["max-unit-ratio"]),
    maxBrowserRatio: Number(values["max-browser-ratio"]),
  });

  if (values.output) {
    writeFileSync(values.output, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }

  if (values.format === "github-output") {
    const lines = [
      `unit_mode=${result.unit_mode}`,
      `browser_mode=${result.browser_mode}`,
      `run_webkit_resize=${String(result.run_webkit_resize)}`,
      `selected_unit_count=${result.selected_unit_count}`,
      `total_unit_tests=${result.total_unit_tests}`,
      `selected_browser_count=${result.selected_browser_count}`,
      `total_browser_specs=${result.total_browser_specs}`,
      `reason=${String(result.reason).replace(/[\r\n]+/g, " ")}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
}

if (import.meta.main) {
  main();
}
