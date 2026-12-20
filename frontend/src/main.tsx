import React from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/fraunces/index.css";
import "@fontsource-variable/noto-serif-sc/index.css";
import "@fontsource-variable/noto-sans-sc/index.css";
import "./index.css";
import "./design-v2.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

// Keep long-lived tabs in sync with new deployments: compare the asset referenced by the
// latest index.html with the bundle currently loaded and refresh once when they differ.
let refreshingBuild = false;
function canAutoRefresh() {
  if (document.visibilityState !== "visible") return false;
  const active = document.activeElement as HTMLElement | null;
  if (active && (["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName) || active.isContentEditable)) return false;
  // Never reload while a draft/signing form has unsaved work or an active error/flow.
  if (document.querySelector(".builder-page .save-pill:not(.saved)")) return false;
  if (document.querySelector(".builder-page .builder-alert")) return false;
  if (document.querySelector(".signing-shell, .sign-gate-card, .consent-card")) return false;
  if (document.querySelector(".modal-backdrop, .modal-mask, [role='dialog']")) return false;
  return true;
}
async function checkForNewBuild() {
  if (refreshingBuild || !canAutoRefresh()) return;
  try {
    const res = await fetch("/index.html", { cache: "no-store" });
    if (!res.ok) return;
    const html = await res.text();
    const match = html.match(/assets\/index-[A-Za-z0-9_-]+\.js/);
    if (!match) return;
    const loaded = Array.from(document.scripts).some((node) => node.src.includes(match[0]));
    if (!loaded) {
      refreshingBuild = true;
      window.location.reload();
    }
  } catch {
    /* ignore transient network errors */
  }
}
window.setInterval(() => void checkForNewBuild(), 30000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void checkForNewBuild();
});
void checkForNewBuild();
