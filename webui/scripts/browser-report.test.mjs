import { expect, test } from "bun:test";
import path from "node:path";
import {
  browserTests,
  collectFlakyBrowserTests,
  formatFlakyBrowserSummary,
  verifyBrowserShard,
} from "./browser-report.mjs";

const root = path.resolve("webui-fixture");
const spec = (id, file) => ({ id, file, tests: [{ projectId: "chromium" }] });
function report(specs) {
  return { config: { rootDir: path.join(root, "browser") }, suites: [{ suites: [{ specs }] }] };
}

const specs = [spec("first", "nested/first.spec.ts"), spec("second", "second.spec.ts")];
const expected = [
  { file: "browser/nested/first.spec.ts", id: "first:chromium" },
  { file: "browser/second.spec.ts", id: "second:chromium" },
];

test("native nested reports retain file and project identities in discovery and execution", () => {
  expect(browserTests(report(specs), root)).toEqual(expected);
  expect(() => verifyBrowserShard(report([...specs].reverse()), expected, root)).not.toThrow();
});

test("an empty or partially filtered browser shard cannot pass", () => {
  expect(() => verifyBrowserShard(report([]), expected, root)).toThrow("differs");
  expect(() => verifyBrowserShard(report(specs.slice(0, 1)), expected, root)).toThrow("differs");
});

test("running a test twice cannot replace another planned test", () => {
  expect(() => verifyBrowserShard(report([specs[0], specs[0]]), expected, root)).toThrow("differs");
});

test("clean single-attempt passes produce no flaky entries", () => {
  const cleanReport = report([
    {
      id: "first",
      file: "nested/first.spec.ts",
      title: "renders cleanly",
      tests: [{ projectId: "chromium", status: "expected", results: [{ status: "passed" }] }],
    },
    {
      id: "second",
      file: "second.spec.ts",
      title: "handles input",
      tests: [{ projectId: "chromium", status: "expected", results: [{ status: "passed" }] }],
    },
  ]);

  expect(() => verifyBrowserShard(cleanReport, expected, root)).not.toThrow();
  expect(collectFlakyBrowserTests(cleanReport, root)).toEqual([]);
});

test("detects flaky retries while keeping shard verification passing", () => {
  const flakyReport = {
    config: { rootDir: path.join(root, "browser") },
    suites: [
      {
        title: "nested/first.spec.ts",
        file: "nested/first.spec.ts",
        suites: [
          {
            title: "touch graph",
            file: "nested/first.spec.ts",
            specs: [
              {
                id: "first",
                file: "nested/first.spec.ts",
                title: "settles after retry",
                tests: [
                  {
                    projectId: "chromium",
                    status: "flaky",
                    results: [
                      {
                        status: "failed",
                        error: { message: "Expected < 250\nReceived: 280" },
                        errors: [{ message: "Expected < 250\nReceived: 280" }],
                      },
                      { status: "passed", errors: [] },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        title: "second.spec.ts",
        file: "second.spec.ts",
        specs: [
          {
            id: "second",
            file: "second.spec.ts",
            title: "recovers after timeout",
            tests: [
              {
                projectId: "chromium",
                results: [
                  { status: "timedOut", error: { message: "Test timeout of 30000ms exceeded." } },
                  { status: "passed" },
                ],
              },
            ],
          },
        ],
      },
    ],
  };

  expect(() => verifyBrowserShard(flakyReport, expected, root)).not.toThrow();
  const flaky = collectFlakyBrowserTests(flakyReport, root);
  expect(flaky).toEqual([
    {
      file: "browser/nested/first.spec.ts",
      title: "touch graph > settles after retry",
      attempts: 2,
      errors: ["Expected < 250\nReceived: 280"],
    },
    {
      file: "browser/second.spec.ts",
      title: "recovers after timeout",
      attempts: 2,
      errors: ["Test timeout of 30000ms exceeded."],
    },
  ]);

  const summary = formatFlakyBrowserSummary(flaky, "shard 1/4");
  expect(summary).toContain("### Flaky browser tests (shard 1/4)");
  expect(summary).toContain("| `browser/nested/first.spec.ts` | touch graph > settles after retry | 2 | `Expected < 250` |");
  expect(summary).toContain("| `browser/second.spec.ts` | recovers after timeout | 2 | `Test timeout of 30000ms exceeded.` |");
});

test("does not classify consistently failing tests as flaky", () => {
  const failedReport = report([
    {
      id: "first",
      file: "nested/first.spec.ts",
      title: "hard failure",
      tests: [
        {
          projectId: "chromium",
          status: "unexpected",
          results: [
            { status: "failed", error: { message: "boom 1" } },
            { status: "failed", error: { message: "boom 2" } },
          ],
        },
      ],
    },
  ]);

  expect(collectFlakyBrowserTests(failedReport, root)).toEqual([]);
});
