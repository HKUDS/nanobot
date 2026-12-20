import ReactDOM from "react-dom/client";
import { LazyMotion, MotionConfig } from "motion/react";

import App from "./App";
import { loadMotionFeatures } from "./components/ui/motion-primitives";
import { TooltipProvider } from "./components/ui/tooltip-primitives";
import "./globals.css";
import i18n, { initializeI18n } from "./i18n";
import { prefetchInitialBootstrap } from "./lib/bootstrap-prefetch";
import { installFocusModality } from "./lib/focus-modality";
import { initializePairReturn } from "./lib/remote-pair-return";

// `crypto.randomUUID` is only defined in secure contexts (HTTPS or localhost).
// LAN access over plain HTTP leaves it undefined, which crashes components that
// generate client-side message IDs. Shim a v4-ish fallback so call sites stay
// uniform across secure and non-secure contexts.
if (typeof globalThis.crypto !== "undefined" && !("randomUUID" in globalThis.crypto)) {
  Object.defineProperty(globalThis.crypto, "randomUUID", {
    value: () =>
      "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === "x" ? r : (r & 0x3) | 0x8;
        return v.toString(16);
      }),
    configurable: true,
  });
}

const root = document.getElementById("root");
if (!root) throw new Error("root element missing");

installFocusModality();
initializePairReturn();
window.addEventListener("hashchange", initializePairReturn);

async function renderWebui(container: HTMLElement) {
  prefetchInitialBootstrap();
  // The critical skeleton paints immediately; React must wait for the full stylesheet.
  const styles = [...document.querySelectorAll<HTMLLinkElement>("link[data-app-stylesheet]")]
    .map((link) => new Promise<void>((resolve, reject) => {
      const ready = () => { link.media = "all"; resolve(); };
      link.addEventListener("load", ready, { once: true });
      link.addEventListener("error", () => reject(new Error("Failed to load the WebUI stylesheet")), { once: true });
      link.media = "print";
      link.rel = "stylesheet";
      if (link.sheet) ready();
    }));
  await Promise.all([initializeI18n(), ...styles]);
  /* StrictMode disabled: dev double-invokes state updaters; delta accumulation must stay pure — see useNanobotStream. */
  ReactDOM.createRoot(container).render(
    <LazyMotion features={loadMotionFeatures}>
      <MotionConfig reducedMotion="user">
        <TooltipProvider><App /></TooltipProvider>
      </MotionConfig>
    </LazyMotion>,
  );
}

function renderStartupFailure(container: HTMLElement, error: unknown) {
  const heading = i18n?.isInitialized ? i18n.t("app.loading.failed") : "This page couldn’t be loaded.";
  const reloadLabel = i18n?.isInitialized ? i18n.t("app.loading.reloadPage") : "Reload page";
  const detail = error instanceof Error ? error.message : String(error ?? "");

  const main = document.createElement("main");
  main.style.cssText = "display:flex;height:100%;width:100%;align-items:center;justify-content:center;padding:1rem;box-sizing:border-box;text-align:center;";

  const box = document.createElement("div");
  box.setAttribute("role", "alert");
  box.style.cssText = "display:flex;max-width:28rem;flex-direction:column;align-items:center;gap:0.75rem;";

  const title = document.createElement("p");
  title.textContent = heading;
  title.style.cssText = "margin:0;font-size:1.125rem;font-weight:600;";
  box.appendChild(title);

  if (detail) {
    const message = document.createElement("p");
    message.textContent = detail;
    message.style.cssText = "margin:0;font-size:0.875rem;opacity:0.75;overflow-wrap:anywhere;";
    box.appendChild(message);
  }

  const button = document.createElement("button");
  button.type = "button";
  button.textContent = reloadLabel;
  button.style.cssText = "margin-top:0.5rem;padding:0.5rem 1.25rem;border-radius:9999px;border:1px solid currentColor;background:transparent;color:inherit;font:inherit;font-size:0.875rem;font-weight:500;cursor:pointer;";
  button.addEventListener("click", () => window.location.reload());
  box.appendChild(button);

  main.appendChild(box);
  container.replaceChildren(main);
}

void renderWebui(root).catch((error: unknown) => {
  renderStartupFailure(root, error);
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker
      .register("/sw.js", {
        updateViaCache: "none",
      })
      .catch(() => {
        // Service workers are progressive enhancement; registration failures
        // (unsupported proxies, blocked storage) must not break the app.
      });
  });
}
