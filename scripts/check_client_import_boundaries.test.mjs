import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findViolations, loadCompiler } from "./check_client_import_boundaries.mjs";

const compiler = loadCompiler();
const script = fileURLToPath(new URL("./check_client_import_boundaries.mjs", import.meta.url));
const temporaryPrefix = path.resolve(os.tmpdir(), "nanobot-client-imports-");
let root;

function write(relative, source = "export {};\n") {
  const file = path.join(root, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, source);
  return file;
}

beforeEach(() => {
  root = path.resolve(mkdtempSync(temporaryPrefix));
  write("tui/tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: "." }, include: ["src"] }));
  write("app/package.json", JSON.stringify({ imports: { "#lib/*": "./src/lib/*" } }));
  for (const file of [
    "app/src/lib/api/model.ts", "app/src/lib/state/thread.svelte.ts", "app/src/lib/components/view.ts",
    "app/src/lib/utils/channel-pack.ts",
    "tui/src/client/api.ts", "tui/src/app/app.ts",
    "packages/client-events/notifications.ts", "packages/client-events/delivery.ts",
    "packages/client-core/ledger.ts",
    "nanobot/channels/example/webui/index.ts",
  ]) write(file);
});

afterEach(() => {
  if (!root.startsWith(temporaryPrefix)) throw new Error("Fixture root is outside the allocated temporary directory");
  rmSync(root, { recursive: true });
});

function inspect(relative, source) {
  return findViolations(compiler, root, path.join(root, relative), source, {
    baseUrl: path.join(root, "app"), paths: { "#lib/*": ["src/lib/*"] },
  }, relative.startsWith("tui/") ? "tui" : "app");
}

test.each([
  'import { View } from "#lib/components/view";',
  'import type { View } from "../components/view";',
  'import "#lib/components/view";',
  'export { View } from "#lib/components/view";',
  'export type { View } from "#lib/components/view";',
  'export * from "#lib/components/view";',
  'type View = import("#lib/components/view").View;',
  'function load() { return import("#lib/components/view"); }',
  'const load = () => import(`#lib/components/view`);',
  'const view = require("#lib/components/view");',
])("app library rejects a view dependency: %s", (source) => {
  expect(inspect("app/src/lib/api/model.ts", source)).toEqual([
    "app/src/lib/api/model.ts:1: [app-lib] must not import app/src/lib/components/view",
  ]);
});

test.skipIf(process.platform !== "win32")("checks Windows imports that differ in directory casing", () => {
  expect(existsSync(path.join(root, "app/src/lib/Components/View.ts"))).toBe(true);
  expect(inspect("app/src/lib/api/model.ts", 'import type { View } from "../Components/View";')).toEqual([
    "app/src/lib/api/model.ts:1: [app-lib] must not import app/src/lib/Components/View",
  ]);
});

test.each([
  ["packages/client-core/ledger.ts", 'import "../../app/src/lib/api/model";', "client-core"],
  ["packages/client-core/ledger.ts", 'import type { Snippet } from "svelte";', "client-core"],
  ["packages/client-events/notifications.ts", 'import "../../app/src/lib/components/view";', "shared-client-contracts"],
  ["packages/client-events/notifications.ts", 'import type { Snippet } from "svelte";', "shared-client-contracts"],
  ["tui/src/client/api.ts", 'export * from "../app/app";', "tui-client"],
  ["tui/src/client/api.ts", 'import type { TextRenderable } from "@opentui/core";', "tui-client"],
  ["app/src/lib/api/model.ts", 'import "../../../../tui/src/client/api";', "client-app-isolation"],
  ["tui/src/client/api.ts", 'import "../../../app/src/lib/api/model";', "client-app-isolation"],
  ["app/src/lib/utils/format.ts", 'import "../../routes/page";', "app-lib"],
  ["app/src/lib/api/model.ts", 'import type { Thread } from "#lib/state/thread.svelte.js";', "app-api"],
])("rejects the owning boundary in %s", (relative, source, rule) => {
  expect(inspect(relative, source)).toHaveLength(1);
  expect(inspect(relative, source)[0]).toContain(`[${rule}] must not import`);
});

test.each([
  ["packages/client-events/notifications.ts", 'import "./delivery";'],
  ["tui/src/client/api.ts", 'import "../../../packages/client-events/notifications";'],
  ["app/src/lib/api/model.ts", 'import "../../../../packages/client-events/notifications";'],
  ["app/src/lib/state/thread.svelte.ts", 'import "../api/model";'],
  ["app/src/lib/components/view.ts", 'import type { Snippet } from "svelte";'],
])("permits the shared contract or contribution interface in %s", (relative, source) => {
  expect(inspect(relative, source)).toEqual([]);
});

test("checks Vite glob dependencies using configured aliases and extension alternatives", () => {
  expect(inspect("app/src/lib/api/model.ts", 'import.meta.glob("#lib/components/*.{ts,svelte}", { eager: true });')).toEqual([
    "app/src/lib/api/model.ts:1: [app-lib] must not import app/src/lib/components/view.ts",
  ]);
});

test("respects Vite glob exclusions", () => {
  expect(inspect("app/src/lib/api/model.ts", 'import.meta.glob(["../components/*.{ts,svelte}", "!../components/**"]);')).toEqual([]);
});

test("permits reading channel packages through a Vite glob", () => {
  expect(inspect("app/src/lib/utils/channel-pack.ts", 'import.meta.glob("../../../../nanobot/channels/*/webui/index.ts", { eager: true });')).toEqual([]);
});

describe.each(["app", "tui"])("CLI for %s", (project) => {
function run() {
  return Bun.spawnSync([process.execPath, script, "--project", project, "--root", root], {
    cwd: root, stdout: "pipe", stderr: "pipe",
  });
}

test("CLI rejects a client violation with its source location", () => {
  const relative = project === "app" ? "app/src/lib/api/model.ts" : "tui/src/client/api.ts";
  const target = project === "app" ? "#lib/components/view" : "../app/app";
  write(relative, `export async function load() {\n  return import("${target}");\n}\n`);
  const result = run();
  expect(result.exitCode).toBe(1);
  const diagnostic = project === "app"
    ? "[app-lib] must not import app/src/lib/components/view"
    : "[tui-client] must not import tui/src/app/app";
  expect(new TextDecoder().decode(result.stderr).trim()).toBe(`${relative}:2: ${diagnostic}`);
});

test("CLI rejects a shared contract that acquires a UI dependency", () => {
  write("packages/client-events/notifications.ts", 'import type { Snippet } from "svelte";\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(new TextDecoder().decode(result.stderr)).toContain("packages/client-events/notifications.ts:1: [shared-client-contracts] must not import svelte");
});

test("ignores test modules in production source scans", () => {
  const relative = project === "app" ? "app/src/lib/api/model.test.ts" : "tui/src/client/api.test.ts";
  write(relative, 'import "../../../app/src/lib/components/view";\n');
  const result = run();
  expect(result.exitCode).toBe(0);
  expect(new TextDecoder().decode(result.stdout)).toContain(`Client import boundaries passed (${project},`);
});

test("checks the actual shared source directory rather than a fixture inventory", () => {
  write("packages/client-events/new-event.ts", 'export * from "../../tui/src/app/app";\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(new TextDecoder().decode(result.stderr)).toContain("new-event.ts:1: [shared-client-contracts]");
});

test("CLI detects a runtime cycle through a barrel re-export", () => {
  const directory = `${project}/src/${project === "app" ? "lib/state" : "app"}`;
  write(`${directory}/a.ts`, 'import { value } from "./barrel"; export const first = () => value;\n');
  write(`${directory}/barrel.ts`, 'export { value } from "./b";\n');
  write(`${directory}/b.ts`, 'import { first } from "./a"; export const value = () => first;\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  const diagnostic = new TextDecoder().decode(result.stderr);
  expect(diagnostic).toContain("[client-runtime-cycle]");
  for (const file of ["a.ts", "barrel.ts", "b.ts"]) expect(diagnostic).toContain(`${directory}/${file}`);
});

test("CLI permits erased type imports and deferred dynamic imports", () => {
  const directory = `${project}/src/${project === "app" ? "lib/state" : "app"}`;
  write(`${directory}/a.ts`, 'import { Item } from "./b"; export const first = (item: Item) => item;\n');
  write(`${directory}/b.ts`, 'import { first } from "./a"; export type Item = string; export const second = first;\n');
  write(`${directory}/lazy.ts`, 'export const load = () => import("./owner");\n');
  write(`${directory}/owner.ts`, 'import { load } from "./lazy"; export const owner = load;\n');
  write(`${project}/src/vite-env.d.ts`, 'declare module "virtual:example" { export const value: string; }\n');
  expect(run().exitCode).toBe(0);
});

test("CLI detects eager literal require cycles and permits function-local require", () => {
  const directory = `${project}/src/${project === "app" ? "lib/state" : "app"}`;
  write(`${directory}/a.ts`, 'export const first = require("./b");\n');
  write(`${directory}/b.ts`, 'export const second = require("./a");\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(new TextDecoder().decode(result.stderr)).toContain("[client-runtime-cycle]");
  write(`${directory}/a.ts`, 'export const first = () => require("./b");\n');
  expect(run().exitCode).toBe(0);
});

test.skipIf(project !== "app")("CLI detects an eager Vite glob cycle and permits its lazy form", () => {
  write("app/src/lib/utils/channel-pack.ts", 'export const packs = import.meta.glob("../../../../nanobot/channels/*/webui/index.ts", { "eager": true });\n');
  write("nanobot/channels/example/webui/index.ts", 'import { packs } from "../../../../app/src/lib/utils/channel-pack"; export default packs;\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(new TextDecoder().decode(result.stderr)).toContain("[client-runtime-cycle]");
  write("app/src/lib/utils/channel-pack.ts", 'export const packs = import.meta.glob("../../../../nanobot/channels/*/webui/index.ts");\n');
  expect(run().exitCode).toBe(0);
});

test.skipIf(project !== "app")("CLI reads the scripts of a component and reports their own lines", () => {
  write("app/src/lib/components/card.svelte", '<script lang="ts" generics="T extends Record<string, string>">\n  import "../../../../tui/src/client/api"\n</script>\n\n<p>import "tui"</p>\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(new TextDecoder().decode(result.stderr).trim()).toBe(
    "app/src/lib/components/card.svelte:2: [client-app-isolation] must not import tui/src/client/api",
  );
});

test.skipIf(project !== "app")("CLI permits components that render each other but not a cycle through a module", () => {
  write("app/src/lib/components/list.svelte", '<script lang="ts">\n  import Item from "./item.svelte"\n</script>\n<Item />\n');
  write("app/src/lib/components/item.svelte", '<script lang="ts">\n  import List from "./list.svelte"\n</script>\n<List />\n');
  expect(run().exitCode).toBe(0);
  write("app/src/lib/components/item.svelte", '<script lang="ts">\n  import { items } from "./items"\n</script>\n{items}\n');
  write("app/src/lib/components/items.ts", 'import Item from "./item.svelte"; export const items = [Item];\n');
  const result = run();
  expect(result.exitCode).toBe(1);
  expect(new TextDecoder().decode(result.stderr)).toContain("[client-runtime-cycle]");
});

test.skipIf(project !== "app")("CLI skips generated translations", () => {
  write("app/src/lib/paraglide/messages.ts", 'import "../../../../tui/src/client/api";\n');
  expect(run().exitCode).toBe(0);
});
});
