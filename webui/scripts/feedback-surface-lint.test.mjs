import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const eslint = new ESLint({
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  overrideConfigFile: "webui/eslint.config.js",
});

async function lintSyntaxErrors(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages
    .filter((message) => message.ruleId === "no-restricted-syntax")
    .map((message) => ({ line: message.line, message: message.message }));
}

test("rejects custom alert/status banners and amber warning bars in business components", async () => {
  for (const filePath of [
    "webui/src/components/thread/ExampleBanner.tsx",
    "nanobot/channels/example/webui/ExampleBanner.tsx",
  ]) {
    const errors = await lintSyntaxErrors(`
      export function Example({ disconnected }: { disconnected: boolean }) {
        return (
          <>
            <div role="alert" className="rounded-control border border-destructive/30 bg-destructive/10 px-3 py-2 text-destructive">
              No model configured
            </div>
            <div role={disconnected ? "status" : undefined} className="fixed top-3 inset-x-0 bg-background px-3 py-2">
              Disconnected
            </div>
            <div className="rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-amber-700">
              Model missing
            </div>
            <section className={\`rounded-lg bg-amber-500/10 p-4\`}>
              Warning bar
            </section>
          </>
        );
      }
    `, filePath);

    expect(errors.map((entry) => entry.line)).toEqual([5, 8, 11, 14]);
    for (const entry of errors) {
      expect(entry.message).toContain("@/components/ui/toast");
      expect(entry.message).toContain('inline <p role="alert">');
    }
  }
});

test("allows shared Toast primitives, inline field validation, status dots, and nested error boundaries", async () => {
  for (const filePath of [
    "webui/src/components/thread/ExampleValid.tsx",
    "nanobot/channels/example/webui/ExampleValid.tsx",
  ]) {
    const errors = await lintSyntaxErrors(`
      import { PersistentToast, useToast } from "@/components/ui/toast";

      export function ExampleValid({ error, onRetry }: { error?: string; onRetry: () => void }) {
        const showToast = useToast();
        return (
          <>
            <button type="button" onClick={() => showToast?.({ tone: "error", message: "Failed" })}>
              Save
            </button>
            <PersistentToast tone="error" message="Disconnected" action={{ label: "Retry", run: onRetry }} />
            {error ? <p role="alert" className="text-xs leading-5 text-destructive">{error}</p> : null}
            <span role="status" className="sr-only">Saved</span>
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500/75" aria-hidden />
            <Button className="border border-amber-500/40 bg-amber-500/15 text-amber-700">Send</Button>
            <SurfaceErrorBoundary fallback={<p role="alert" className="text-destructive">Failed</p>} className="bg-background" />
          </>
        );
      }
    `, filePath);

    expect(errors).toEqual([]);
  }
});

test("exempts the shared toast primitive itself while keeping focus-intent checks active", async () => {
  const errors = await lintSyntaxErrors(`
    export function ToastCard({ button }: { button: HTMLButtonElement }) {
      button.matches(":focus-visible");
      return <div role="alert" className="rounded-full border bg-background px-3 py-1">Toast</div>;
    }
  `, "webui/src/components/ui/toast.tsx");

  expect(errors.map((entry) => entry.line)).toEqual([3]);
  expect(errors[0].message).toContain(":focus-visible");
});
