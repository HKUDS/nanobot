import { Glob } from "bun";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const UI_PACKAGES = ["svelte", "@sveltejs", "bits-ui", "@lucide/svelte", "$app", "@opentui"];
const APP_VIEWS = ["app/src/lib/components", "app/src/routes"];
const TUI_VIEWS = ["tui/src/app", "tui/src/views", "tui/src/rendering", "tui/src/composer", "tui/src/menus"];
const GENERATED = ["app/src/lib/paraglide"];

function slash(value) {
  return value.replaceAll("\\", "/");
}

function within(value, prefix) {
  if (process.platform === "win32") {
    value = value.toLowerCase();
    prefix = prefix.toLowerCase();
  }
  return value === prefix || value.startsWith(`${prefix}/`);
}

function channelUi(value) {
  return /^nanobot\/channels\/[^/]+\/webui\//.test(process.platform === "win32" ? value.toLowerCase() : value);
}

function sourcePath(root, file) {
  return slash(path.relative(root, file));
}

function uiPackage(specifier) {
  return UI_PACKAGES.some((prefix) => within(specifier, prefix));
}

// TypeScript 7, which app/ uses, has no parser API. Both projects are read with the TUI's compiler.
export function loadCompiler() {
  return createRequire(path.join(REPO_ROOT, "tui/package.json"))("typescript");
}

// Blank out everything but the scripts of a component, so that line numbers stay true.
function scriptSource(file, source) {
  if (!file.endsWith(".svelte")) return source;
  const blank = (text) => text.replace(/[^\n]/g, " ");
  let result = "";
  let end = 0;
  for (const match of source.matchAll(/(<script\b(?:"[^"]*"|'[^']*'|[^>"'])*>)([\s\S]*?)<\/script>/g)) {
    const start = match.index + match[1].length;
    result += blank(source.slice(end, start)) + match[2];
    end = start + match[2].length;
  }
  return result + blank(source.slice(end));
}

function readSource(file) {
  return scriptSource(file, readFileSync(file, "utf8"));
}

function parse(compiler, file, source) {
  const kind = file.endsWith(".svelte") ? compiler.ScriptKind.TS : undefined;
  return compiler.createSourceFile(file, source, compiler.ScriptTarget.Latest, true, kind);
}

function projectOptions(compiler, root, project) {
  if (project === "app") {
    // Its tsconfig extends one that SvelteKit generates. The aliases are package imports.
    const { imports = {} } = JSON.parse(readFileSync(path.join(root, project, "package.json"), "utf8"));
    return {
      baseUrl: path.join(root, project),
      paths: Object.fromEntries(Object.entries(imports).map(([alias, target]) => [alias, [target]])),
      target: compiler.ScriptTarget.ESNext,
      module: compiler.ModuleKind.ESNext,
      moduleResolution: compiler.ModuleResolutionKind.Bundler,
    };
  }
  const configPath = path.join(root, project, "tsconfig.json");
  const config = compiler.readConfigFile(configPath, compiler.sys.readFile);
  if (config.error) throw new Error(compiler.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = compiler.parseJsonConfigFileContent(config.config, compiler.sys, path.dirname(configPath));
  if (parsed.errors.length) {
    throw new Error(parsed.errors.map((error) => compiler.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
  }
  return parsed.options;
}

function targets(root, file, specifier, options, project) {
  if (specifier.startsWith(".")) return [path.resolve(path.dirname(file), specifier)];
  if (specifier.startsWith("/")) return [path.resolve(root, project, specifier.slice(1))];
  for (const [pattern, replacements] of Object.entries(options.paths ?? {})) {
    const wildcard = pattern.indexOf("*");
    const prefix = wildcard < 0 ? pattern : pattern.slice(0, wildcard);
    const suffix = wildcard < 0 ? "" : pattern.slice(wildcard + 1);
    if (wildcard < 0 ? specifier !== pattern : !specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const capture = wildcard < 0 ? "" : specifier.slice(prefix.length, specifier.length - suffix.length);
    const base = options.baseUrl ?? path.join(root, project);
    return replacements.map((replacement) => path.resolve(base, replacement.replace("*", capture)));
  }
  return [];
}

function stringValue(compiler, node) {
  return node && (compiler.isStringLiteral(node) || compiler.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : null;
}

function globTargets(compiler, argument, root, file, options, project) {
  const nodes = compiler.isArrayLiteralExpression(argument) ? argument.elements : [argument];
  const patterns = nodes.map((node) => stringValue(compiler, node));
  if (patterns.some((pattern) => pattern === null)) return [];
  const positive = [];
  const negative = [];
  for (const pattern of patterns) {
    const excluded = pattern.startsWith("!");
    for (const target of targets(root, file, excluded ? pattern.slice(1) : pattern, options, project)) {
      const relative = sourcePath(root, target);
      if (relative.startsWith("../")) throw new Error(`${sourcePath(root, file)}: glob resolves outside the repository`);
      (excluded ? negative : positive).push(new Glob(relative));
    }
  }
  const matches = new Set();
  for (const pattern of positive) {
    for (const match of pattern.scanSync({ cwd: root, onlyFiles: true })) {
      const relative = slash(match);
      if (!negative.some((excluded) => excluded.match(relative))) matches.add(relative);
    }
  }
  return [...matches];
}

export function findViolations(compiler, root, file, source, options, project) {
  const relative = sourcePath(root, file);
  const tree = parse(compiler, file, source);
  if (tree.parseDiagnostics.length) {
    const error = tree.parseDiagnostics[0];
    const line = tree.getLineAndCharacterOfPosition(error.start).line + 1;
    throw new Error(`${relative}:${line}: ${compiler.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  }
  const violations = [];
  const reported = new Set();

  function check(specifier, target, node) {
    const rules = [];
    const targetPath = target === null ? null : sourcePath(root, target);
    if (within(relative, "packages/client-core")
      && (uiPackage(specifier) || (targetPath !== null && !within(targetPath, "packages/client-core") && !within(targetPath, "packages/client-events")))) {
      rules.push("client-core");
    }
    if (within(relative, "packages/client-events")) {
      const commandCopy = relative === "packages/client-events/command-result.ts"
        && /^nanobot\/command\/locales\/[\w-]+\.json$/.test(targetPath ?? "");
      if ((targetPath !== null && !within(targetPath, "packages/client-events") && !commandCopy) || uiPackage(specifier)) {
        rules.push("shared-client-contracts");
      }
    }
    if (within(relative, "tui/src/client")) {
      if (TUI_VIEWS.some((prefix) => targetPath !== null && within(targetPath, prefix)) || uiPackage(specifier)) {
        rules.push("tui-client");
      }
    }
    if (["api", "state", "types", "utils"].some((name) => within(relative, `app/src/lib/${name}`))
      && APP_VIEWS.some((prefix) => targetPath !== null && within(targetPath, prefix))) {
      rules.push("app-lib");
    }
    if (["api", "types"].some((name) => within(relative, `app/src/lib/${name}`))
      && targetPath !== null && within(targetPath, "app/src/lib/state")) {
      rules.push("app-api");
    }
    if (targetPath !== null) {
      const appSource = within(relative, "app/src") || channelUi(relative);
      const tuiSource = within(relative, "tui/src");
      if ((appSource && within(targetPath, "tui"))
        || (tuiSource && (within(targetPath, "app") || channelUi(targetPath)))) {
        rules.push("client-app-isolation");
      }
    }
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    for (const rule of rules) {
      const message = `${relative}:${line}: [${rule}] must not import ${targetPath ?? specifier}`;
      if (!reported.has(message)) {
        reported.add(message);
        violations.push(message);
      }
    }
  }

  function add(specifier, node) {
    if (specifier === null) return;
    const resolved = targets(root, file, specifier, options, project);
    if (resolved.length) {
      for (const target of resolved) check(specifier, target, node);
    } else {
      check(specifier, null, node);
    }
  }

  function visit(node) {
    if (compiler.isImportDeclaration(node) || compiler.isExportDeclaration(node)) {
      add(stringValue(compiler, node.moduleSpecifier), node);
    } else if (compiler.isImportTypeNode(node) && compiler.isLiteralTypeNode(node.argument)) {
      add(stringValue(compiler, node.argument.literal), node);
    } else if (compiler.isImportEqualsDeclaration(node) && compiler.isExternalModuleReference(node.moduleReference)) {
      add(stringValue(compiler, node.moduleReference.expression), node);
    } else if (compiler.isCallExpression(node) && node.arguments.length) {
      if (node.expression.kind === compiler.SyntaxKind.ImportKeyword
        || (compiler.isIdentifier(node.expression) && node.expression.text === "require")) {
        add(stringValue(compiler, node.arguments[0]), node);
      } else if (compiler.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "glob"
        && compiler.isMetaProperty(node.expression.expression)
        && node.expression.expression.keywordToken === compiler.SyntaxKind.ImportKeyword) {
        for (const target of globTargets(compiler, node.arguments[0], root, file, options, project)) {
          check(target, path.join(root, target), node);
        }
      }
    }
    compiler.forEachChild(node, visit);
  }

  visit(tree);
  return violations;
}

function productionSources(directory, root) {
  const files = [];
  if (GENERATED.includes(sourcePath(root, directory))) return files;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !["tests", "__tests__"].includes(entry.name)) {
      files.push(...productionSources(path.join(directory, entry.name), root));
    } else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx|svelte)$/.test(entry.name) && !/\.(?:test|spec)\./.test(entry.name)) {
      files.push(path.join(directory, entry.name));
    }
  }
  return files;
}

function findRuntimeCycles(compiler, root, project, files, options) {
  files = files.filter((file) => !/\.d\.[cm]?ts$/.test(file));
  const key = (file) => process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
  const sources = new Map(files.map((file) => [key(file), file]));
  const graph = new Map(files.map((file) => [key(file), new Set()]));

  for (const file of files) {
    // A component is used by its template, which is not read here. Keep every import that is not a type.
    const component = file.endsWith(".svelte");
    const { outputText } = compiler.transpileModule(readSource(file), {
      fileName: component ? `${file}.ts` : file,
      compilerOptions: {
        ...options, noEmit: false, module: compiler.ModuleKind.ESNext, verbatimModuleSyntax: component,
      },
    });
    const tree = parse(compiler, file, outputText);
    const outgoing = graph.get(key(file));
    function add(specifier) {
      if (specifier === null) return;
      if (specifier.endsWith(".svelte")) {
        // Components may render each other: Svelte looks them up when it draws, not when it loads.
        if (component) return;
        for (const target of targets(root, file, specifier, options, project)) {
          if (sources.has(key(target))) outgoing.add(key(target));
        }
        return;
      }
      const resolved = compiler.resolveModuleName(specifier, file, options, compiler.sys).resolvedModule;
      if (resolved && sources.has(key(resolved.resolvedFileName))) outgoing.add(key(resolved.resolvedFileName));
    }
    function visit(node, deferred = false) {
      if (compiler.isImportDeclaration(node) || compiler.isExportDeclaration(node)) {
        add(stringValue(compiler, node.moduleSpecifier));
      } else if (!deferred && compiler.isCallExpression(node) && node.arguments.length
        && compiler.isIdentifier(node.expression) && node.expression.text === "require") {
        add(stringValue(compiler, node.arguments[0]));
      } else if (compiler.isCallExpression(node) && node.arguments.length > 1
        && compiler.isPropertyAccessExpression(node.expression) && node.expression.name.text === "glob"
        && compiler.isMetaProperty(node.expression.expression)
        && node.expression.expression.keywordToken === compiler.SyntaxKind.ImportKeyword) {
        const settings = node.arguments[1];
        const eager = compiler.isObjectLiteralExpression(settings) && settings.properties.some((property) =>
          compiler.isPropertyAssignment(property)
          && (compiler.isIdentifier(property.name) ? property.name.text : stringValue(compiler, property.name)) === "eager"
          && property.initializer.kind === compiler.SyntaxKind.TrueKeyword);
        if (eager) {
          for (const target of globTargets(compiler, node.arguments[0], root, file, options, project)) {
            const resolved = key(path.join(root, target));
            if (sources.has(resolved)) outgoing.add(resolved);
          }
        }
      }
      compiler.forEachChild(node, (child) => visit(child, deferred || compiler.isFunctionLike(node)));
    }
    visit(tree);
  }

  const visited = new Set();
  const active = new Map();
  const stack = [];
  const violations = [];
  function visit(file) {
    if (active.has(file)) {
      const cycle = [...stack.slice(active.get(file)), file].map((node) => sourcePath(root, sources.get(node)));
      violations.push(`${cycle[0]}: [client-runtime-cycle] eager dependencies form a cycle: ${cycle.join(" -> ")}`);
      return;
    }
    if (visited.has(file)) return;
    active.set(file, stack.length);
    stack.push(file);
    for (const target of [...graph.get(file)].sort()) visit(target);
    stack.pop();
    active.delete(file);
    visited.add(file);
  }
  for (const file of [...graph.keys()].sort()) visit(file);
  return violations;
}

function checkRepository(compiler, root, project) {
  const options = projectOptions(compiler, root, project);
  const files = [
    ...productionSources(path.join(root, project, "src"), root),
    ...productionSources(path.join(root, "packages/client-events"), root),
  ];
  if (project === "app") {
    files.push(...productionSources(path.join(root, "packages/client-core"), root));
    const channels = path.join(root, "nanobot/channels");
    for (const entry of readdirSync(channels, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const channelRoot = path.join(channels, entry.name);
      if (readdirSync(channelRoot).includes("webui")) files.push(...productionSources(path.join(channelRoot, "webui"), root));
    }
  }
  const violations = files.sort().flatMap((file) => findViolations(
    compiler, root, file, readSource(file), options, project,
  ));
  violations.push(...findRuntimeCycles(compiler, root, project, files, options));
  return { checked: files.length, violations };
}

function main() {
  const { values } = parseArgs({
    options: { project: { type: "string" }, root: { type: "string", default: REPO_ROOT } },
  });
  if (!["app", "tui"].includes(values.project)) throw new Error("--project must be app or tui");
  const root = path.resolve(values.root);
  const result = checkRepository(loadCompiler(), root, values.project);
  if (result.violations.length) {
    for (const violation of result.violations) console.error(violation);
    return 1;
  }
  console.log(`Client import boundaries passed (${values.project}, ${result.checked} files).`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
