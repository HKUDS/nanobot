import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { analyzeWebuiImpact, buildWebuiGraph } from "./ci-impact.mjs";

function writeRepoFile(root, rel, content) {
  const full = path.join(root, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function createSampleWebuiRepo() {
  const root = mkdtempSync(path.join(tmpdir(), "nanobot-webui-impact-"));

  // Chain A -> B -> C -> unit test + browser fixture
  writeRepoFile(root, "webui/src/lib/modA.ts", "export const A = 1;\n");
  writeRepoFile(root, "webui/src/lib/modB.ts", 'import { A } from "@/lib/modA";\nexport const B = A + 1;\n');
  writeRepoFile(root, "webui/src/components/CompC.tsx", 'import { B } from "@/lib/modB";\nexport const CompC = () => B;\n');
  writeRepoFile(root, "webui/src/components/Unrelated.tsx", "export const Unrelated = () => 0;\n");
  writeRepoFile(root, "webui/src/components/Untested.tsx", "export const Untested = () => 99;\n");
  writeRepoFile(
    root,
    "webui/src/components/TypeOnlyUser.tsx",
    'import type { A } from "@/lib/modA";\nexport const fn = (x: typeof A) => x;\n',
  );

  // Entrypoints & channel registry with brace glob
  writeRepoFile(root, "webui/src/globals.css", "body { margin: 0; }\n");
  writeRepoFile(root, "webui/src/main.tsx", 'import { CompC } from "@/components/CompC";\nconsole.log(CompC);\n');
  writeRepoFile(
    root,
    "webui/src/channel-plugins/registry.ts",
    'export const mods = import.meta.glob("../../../nanobot/channels/*/webui/index.{ts,tsx}", { eager: true });\n',
  );
  writeRepoFile(root, "nanobot/channels/discord/webui/index.ts", "export default { id: 'discord' };\n");

  // Unit tests (plus unrelated ones so fan-out stays < 50%)
  writeRepoFile(root, "webui/src/tests/comp-c.test.tsx", 'import { CompC } from "@/components/CompC";\nexport const x = CompC;\n');
  writeRepoFile(root, "webui/src/tests/mocked-a.test.ts", 'vi.mock("@/lib/modA", () => ({ A: 2 }));\n');
  writeRepoFile(root, "webui/src/tests/type-only.test.ts", 'import { fn } from "@/components/TypeOnlyUser";\nexport const y = fn;\n');
  writeRepoFile(
    root,
    "webui/src/tests/channel-registry.test.ts",
    'import { mods } from "@/channel-plugins/registry";\nexport const z = mods;\n',
  );
  for (let i = 0; i < 8; i += 1) {
    writeRepoFile(
      root,
      `webui/src/tests/unrelated-${i}.test.ts`,
      'import { Unrelated } from "@/components/Unrelated";\nexport const u = Unrelated;\n',
    );
  }

  // Browser fixture router + isolated specs + full-app spec
  writeRepoFile(
    root,
    "webui/browser/fixture.tsx",
    `import "../src/globals.css";
async function loadFixture(fixtureCase: string | null) {
  switch (fixtureCase) {
    case "comp-c": {
      const { CompCFixture } = await import("./comp-c-fixture");
      return CompCFixture;
    }
    case "unrelated": {
      const { UnrelatedFixture } = await import("./unrelated-fixture");
      return UnrelatedFixture;
    }
    default: {
      const { DefaultFixture } = await import("./default-fixture");
      return DefaultFixture;
    }
  }
}
export { loadFixture };
`,
  );
  writeRepoFile(root, "webui/browser/comp-c-fixture.tsx", 'import { CompC } from "@/components/CompC";\nexport const CompCFixture = CompC;\n');
  writeRepoFile(root, "webui/browser/unrelated-fixture.tsx", 'import { Unrelated } from "@/components/Unrelated";\nexport const UnrelatedFixture = Unrelated;\n');
  writeRepoFile(root, "webui/browser/default-fixture.tsx", 'import { Unrelated } from "@/components/Unrelated";\nexport const DefaultFixture = Unrelated;\n');

  writeRepoFile(root, "webui/browser/comp-c.spec.ts", 'await page.goto("/browser/fixture.html?case=comp-c");\n');
  writeRepoFile(root, "webui/browser/app-shell.spec.ts", 'await page.goto("/#/chat/1");\n');
  for (let i = 0; i < 6; i += 1) {
    writeRepoFile(root, `webui/browser/unrelated-${i}.spec.ts`, 'await page.goto("/browser/fixture.html?case=unrelated");\n');
  }
  writeRepoFile(root, "webui/browser/welcome-resize.spec.ts", 'await page.goto("/browser/fixture.html?case=unrelated");\n');

  return root;
}

test("transitive A -> B -> C selects direct, mocked, and fixture-mapped browser specs", () => {
  const root = createSampleWebuiRepo();
  try {
    const graph = buildWebuiGraph(root);
    const res = analyzeWebuiImpact({ repoRoot: root, changedFiles: ["webui/src/lib/modA.ts"], graph });
    expect(res.unit_mode).toBe("affected");
    expect(res.browser_mode).toBe("affected");
    expect(res.unit_tests).toContain("src/tests/comp-c.test.tsx");
    expect(res.unit_tests).toContain("src/tests/mocked-a.test.ts");
    expect(res.unit_tests).not.toContain("src/tests/type-only.test.ts");
    expect(res.unit_tests).not.toContain("src/tests/unrelated-0.test.ts");
    expect(res.browser_specs).toContain("browser/comp-c.spec.ts");
    expect(res.browser_specs).toContain("browser/app-shell.spec.ts");
    expect(res.browser_specs).not.toContain("browser/unrelated-0.spec.ts");
    expect(res.run_webkit_resize).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("brace-expanded import.meta.glob links channel webui plugin to registry tests", () => {
  const root = createSampleWebuiRepo();
  try {
    const graph = buildWebuiGraph(root);
    const res = analyzeWebuiImpact({
      repoRoot: root,
      changedFiles: ["nanobot/channels/discord/webui/index.ts"],
      graph,
    });
    expect(res.unit_mode).toBe("affected");
    expect(res.unit_tests).toContain("src/tests/channel-registry.test.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("browser-spec-only edit skips unit tests and runs only that spec", () => {
  const root = createSampleWebuiRepo();
  try {
    const graph = buildWebuiGraph(root);
    const res = analyzeWebuiImpact({
      repoRoot: root,
      changedFiles: ["webui/browser/welcome-resize.spec.ts"],
      graph,
    });
    expect(res.unit_mode).toBe("affected");
    expect(res.unit_tests).toEqual([]);
    expect(res.browser_mode).toBe("affected");
    expect(res.browser_specs).toEqual(["browser/welcome-resize.spec.ts"]);
    expect(res.run_webkit_resize).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fail-closed fallbacks trigger full suites for global, untested, deleted, or non-PR changes", () => {
  const root = createSampleWebuiRepo();
  try {
    const graph = buildWebuiGraph(root);
    const cases = [
      { event: "push", changedFiles: ["webui/src/lib/modA.ts"] },
      { forceFull: true, changedFiles: ["webui/src/lib/modA.ts"] },
      { changedFiles: [] },
      { changedFiles: ["webui/src/globals.css"] },
      { changedFiles: ["webui/package.json"] },
      { changedFiles: ["webui/src/tests/setup.ts"] },
      { changedFiles: ["webui/src/i18n/locales/en/common.json"] },
      { changedFiles: ["webui/src/components/Untested.tsx"] },
      { changedFiles: ["webui/src/components/Deleted.tsx"] },
      { changedFiles: ["packages/client-events/events.ts"] },
      { changedFiles: ["packages/client-core/client-run-ledger.ts"] },
      { changedFiles: ["desktop/windows/App.cs"] },
      { changedFiles: ["nanobot/webui/server.py"] },
    ];
    for (const opts of cases) {
      const res = analyzeWebuiImpact({ repoRoot: root, graph, ...opts });
      expect(res.unit_mode).toBe("full");
      expect(res.browser_mode).toBe("full");
      expect(res.run_webkit_resize).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-WebUI python test changes do not trigger WebUI full fallback", () => {
  const root = createSampleWebuiRepo();
  try {
    const graph = buildWebuiGraph(root);
    const res = analyzeWebuiImpact({
      repoRoot: root,
      changedFiles: ["nanobot/channels/websocket/tests/test_ws.py", "nanobot/channels/discord/runtime.py"],
      graph,
    });
    expect(res.unit_mode).toBe("affected");
    expect(res.browser_mode).toBe("affected");
    expect(res.unit_tests).toEqual([]);
    expect(res.browser_specs).toEqual([]);
    expect(res.run_webkit_resize).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
