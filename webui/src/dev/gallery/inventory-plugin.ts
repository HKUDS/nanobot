import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { Plugin } from "vite";

import { foundationPath, type ComponentSource } from "./inventory";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (["tests", "dev", "locales"].includes(entry.name)) return [];
    const file = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : /\.tsx?$/.test(entry.name) ? [file] : [];
  });
}

function groupFor(file: string): string {
  if (file.startsWith("nanobot/channels/")) return `Channels / ${file.split("/")[2]}`;
  if (file.startsWith(foundationPath)) return "Foundations";
  if (file.includes("/settings/shared/")) return "Settings / shared";
  if (file.includes("/settings/")) return "Settings";
  if (file.includes("/thread/")) return "Conversation";
  if (file.includes("/remote/")) return "Hosts";
  if (file.includes("/workbench/")) return "Workbench";
  if (file.includes("/icons/")) return "Icons";
  return "Shared views & shell";
}

function toPosix(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
    } else if (ch === "?") {
      regex += "[^/]";
    } else if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close !== -1) {
        const alternatives = pattern
          .slice(i + 1, close)
          .split(",")
          .map((alt) => alt.replace(/[.+^$()|[\]\\]/g, "\\$&"));
        regex += `(?:${alternatives.join("|")})`;
        i = close;
      } else {
        regex += "\\{";
      }
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

function isImportMetaProperty(node: ts.Expression, property: string): boolean {
  return ts.isPropertyAccessExpression(node)
    && node.name.text === property
    && ts.isMetaProperty(node.expression)
    && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
}

export function componentInventory(repo: string): ComponentSource[] {
  const frontend = path.join(repo, "webui/src");
  const channels = path.join(repo, "nanobot/channels");
  const channelRoots = readdirSync(channels, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const directory = path.join(channels, entry.name);
      return readdirSync(directory, { withFileTypes: true })
        .filter((child) => child.isDirectory() && child.name === "webui")
        .map(() => path.join(directory, "webui"));
    });
  const files = [...sourceFiles(frontend), ...channelRoots.flatMap(sourceFiles)];
  const relative = (file: string) => toPosix(path.relative(repo, file));
  const sources = new Map(files.map((file) => [file, ts.createSourceFile(
    file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true,
  )]));
  const posixFiles = [...sources.keys()].map((candidate) => [candidate, toPosix(candidate)] as const);
  const usedBy = new Map<string, Set<string>>();

  for (const [file, source] of sources) {
    const addConsumer = (resolved: string) => {
      if (resolved === file) return;
      const consumers = usedBy.get(resolved) ?? new Set<string>();
      consumers.add(relative(file));
      usedBy.set(resolved, consumers);
    };
    const recordImport = (specifier: string) => {
      const clean = specifier.split(/[?#]/, 1)[0] ?? specifier;
      const rawTarget = clean.startsWith("@/") ? path.join(frontend, clean.slice(2))
        : clean.startsWith(".") ? path.resolve(path.dirname(file), clean) : undefined;
      if (!rawTarget) return;
      const target = rawTarget.replace(/\.tsx?$/, "");
      const resolved = [
        rawTarget,
        target,
        `${target}.tsx`,
        `${target}.ts`,
        path.join(target, "index.tsx"),
        path.join(target, "index.ts"),
      ].find((candidate) => sources.has(candidate));
      if (!resolved) return;
      addConsumer(resolved);
    };
    const resolveGlobPattern = (pattern: string): RegExp | null => {
      const target = pattern.startsWith("@/") ? path.join(frontend, pattern.slice(2))
        : pattern.startsWith(".") ? path.resolve(path.dirname(file), pattern)
        : pattern.startsWith("/") ? path.join(repo, "webui", pattern.slice(1)) : undefined;
      return target ? globToRegExp(toPosix(target)) : null;
    };
    const recordGlob = (patterns: string[]) => {
      const include: RegExp[] = [];
      const exclude: RegExp[] = [];
      for (const raw of patterns) {
        const negated = raw.startsWith("!");
        const compiled = resolveGlobPattern(negated ? raw.slice(1) : raw);
        if (!compiled) continue;
        (negated ? exclude : include).push(compiled);
      }
      if (include.length === 0) return;
      for (const [candidate, posixPath] of posixFiles) {
        if (include.some((re) => re.test(posixPath)) && !exclude.some((re) => re.test(posixPath))) {
          addConsumer(candidate);
        }
      }
    };
    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
        && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        recordImport(node.moduleSpecifier.text);
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
        recordImport(node.arguments[0].text);
      } else if (ts.isCallExpression(node) && isImportMetaProperty(node.expression, "glob") && node.arguments[0]) {
        const arg = node.arguments[0];
        if (ts.isStringLiteral(arg)) {
          recordGlob([arg.text]);
        } else if (ts.isArrayLiteralExpression(arg)) {
          const patterns = arg.elements.filter(ts.isStringLiteral).map((element) => element.text);
          if (patterns.length > 0) recordGlob(patterns);
        }
      } else if (ts.isNewExpression(node)
        && ts.isIdentifier(node.expression) && node.expression.text === "URL"
        && node.arguments && node.arguments.length >= 2
        && ts.isStringLiteral(node.arguments[0])
        && isImportMetaProperty(node.arguments[1], "url")) {
        recordImport(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  const componentsRoot = path.join(frontend, "components") + path.sep;
  const iconsRoot = path.join(frontend, "icons") + path.sep;

  return [...sources].flatMap(([file, source]) => {
    const isFrontendComponent = file.endsWith(".tsx")
      && (file.startsWith(componentsRoot) || file.startsWith(iconsRoot));
    const isChannelFile = channelRoots.some((root) => file.startsWith(root + path.sep)
      && (file.endsWith(".tsx") || file === path.join(root, "index.ts")));
    if (!isFrontendComponent && !isChannelFile) return [];

    const names = new Set<string>();
    for (const statement of source.statements) {
      if (ts.isExportAssignment(statement) && !statement.isExportEquals) names.add("default");
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly
        && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
        for (const item of statement.exportClause.elements) {
          if (!item.isTypeOnly) names.add(item.name.text);
        }
      }
      const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
      const exported = modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
      if (!exported) continue;
      if (modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
        names.add("default");
        continue;
      }
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
        names.add(statement.name.text);
      }
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
        }
      }
    }
    if (isFrontendComponent && !(names.has("default") || [...names].some((name) => /^[A-Z]/.test(name)))) {
      return [];
    }
    const id = relative(file);
    return [{
      path: id,
      name: path.basename(file).replace(/\.tsx?$/, ""),
      group: groupFor(id),
      exports: [...names].sort(),
      usedBy: [...(usedBy.get(file) ?? [])].sort(),
      source: source.text,
    }];
  }).sort((a, b) => a.path.localeCompare(b.path));
}

export function componentGallery(repo: string): Plugin {
  const frontendRoot = path.resolve(repo, "webui/src");
  const channelsRoot = path.resolve(repo, "nanobot/channels");
  const isWatchedRoot = (resolved: string) =>
    resolved === frontendRoot
    || resolved.startsWith(frontendRoot + path.sep)
    || resolved === channelsRoot
    || resolved.startsWith(channelsRoot + path.sep);
  const isIgnoredSegment = (resolved: string) =>
    path.relative(repo, resolved).split(path.sep).some((segment) => (
      segment === "tests" || segment === "dev" || segment === "locales"
    ));

  return {
    name: "nanobot-component-gallery",
    apply: "serve",
    configureServer(server) {
      let cachedPayload: string | null = null;
      const invalidateFile = (file: string) => {
        const resolved = path.resolve(file);
        if (!/\.tsx?$/.test(resolved) || !isWatchedRoot(resolved) || isIgnoredSegment(resolved)) return;
        cachedPayload = null;
      };
      const invalidateDir = (directory: string) => {
        const resolved = path.resolve(directory);
        if (!isWatchedRoot(resolved) || isIgnoredSegment(resolved)) return;
        cachedPayload = null;
      };
      server.watcher.on("add", invalidateFile);
      server.watcher.on("change", invalidateFile);
      server.watcher.on("unlink", invalidateFile);
      server.watcher.on("addDir", invalidateDir);
      server.watcher.on("unlinkDir", invalidateDir);
      server.middlewares.use("/__nanobot_components", (_request, response) => {
        try {
          cachedPayload ??= JSON.stringify(componentInventory(repo));
          response.setHeader("Content-Type", "application/json; charset=utf-8");
          response.setHeader("Cache-Control", "no-store");
          response.end(cachedPayload);
        } catch (error) {
          server.config.logger.error(String(error));
          response.statusCode = 500;
          response.end("Could not read the component inventory.");
        }
      });
    },
  };
}
