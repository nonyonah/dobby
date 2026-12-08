"use client";

import { useEffect } from "react";

const ORIGIN = "https://ent.riftlabs.xyz";
const SCRIPT_ID = "ent-support-widget-loader";

/**
 * Ent's feedback widget, the same one embedded on ent.riftlabs.xyz.
 *
 * The script owns its own launcher and panel, so this provider only mounts it
 * once. It follows the page's `data-theme` / `dark` class itself, which is why
 * the app's theme toggle needs no bridge here.
 */
export function EntFeedbackProvider({ children }: { children: React.ReactNode }) {
  useEffect(() => {
    if (document.getElementById("ent-feedback-widget") || document.getElementById(SCRIPT_ID)) return;

    const script = document.createElement("script");
    script.id = SCRIPT_ID;
    script.src = `${ORIGIN}/widget.js`;
    script.async = true;
    script.dataset.project = "rift-labs";
    script.dataset.board = "product";
    script.dataset.theme = "system";
    document.body.appendChild(script);

    return () => {
      script.remove();
      document.getElementById("ent-feedback-widget")?.remove();
    };
  }, []);

  return <>{children}</>;
}

/** Opens the Ent panel from app code (menu items, support buttons). */
export function openEntFeedback(): boolean {
  const button = document.querySelector<HTMLButtonElement>("#ent-feedback-widget > button");
  if (!button) return false;
  button.click();
  return true;
}
