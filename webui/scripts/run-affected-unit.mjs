import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "impact-file": { type: "string" },
  },
});

if (!values["impact-file"]) {
  throw new Error("Missing required --impact-file argument");
}

const impact = JSON.parse(readFileSync(values["impact-file"], "utf8"));
const resultsPath = path.resolve("test-results/unit/results.json");
const coverageSummaryPath = path.resolve("coverage/coverage-summary.json");
mkdirSync(path.dirname(resultsPath), { recursive: true });
mkdirSync(path.dirname(coverageSummaryPath), { recursive: true });

if (impact.unit_mode !== "affected") {
  console.log("WebUI TIA mode is full; running full unit test suite with coverage thresholds");
  const full = spawnSync(
    "bun",
    ["run", "test:coverage", "--reporter=default", "--reporter=json", "--outputFile.json=test-results/unit/results.json"],
    { stdio: "inherit" },
  );
  if (full.error) throw full.error;
  process.exit(full.status ?? 1);
}

const unitTests = Array.isArray(impact.unit_tests) ? impact.unit_tests : [];
const summary = {
  mode: "affected",
  reason: impact.reason ?? "affected WebUI unit tests",
  selected_unit_count: unitTests.length,
  total_unit_tests: impact.total_unit_tests ?? unitTests.length,
  unit_tests: unitTests,
};

if (unitTests.length === 0) {
  console.log("WebUI TIA (affected): 0 affected unit test files (skipped cleanly)");
  writeFileSync(
    resultsPath,
    `${JSON.stringify({
      numTotalTestSuites: 0,
      numPassedTestSuites: 0,
      numFailedTestSuites: 0,
      numTotalTests: 0,
      numPassedTests: 0,
      numFailedTests: 0,
      success: true,
      testResults: [],
    }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(coverageSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  process.exit(0);
}

console.log(`WebUI TIA (affected): running ${unitTests.length}/${impact.total_unit_tests} unit test file(s)`);
const result = spawnSync(
  "bun",
  [
    "run",
    "test",
    "--",
    "--reporter=default",
    "--reporter=json",
    "--outputFile.json=test-results/unit/results.json",
    ...unitTests,
  ],
  { stdio: "inherit" },
);
if (result.error) throw result.error;
writeFileSync(coverageSummaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
process.exit(result.status ?? 1);
