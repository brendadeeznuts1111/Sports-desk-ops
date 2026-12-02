import React from "react";
import { createRoot } from "react-dom/client";
import "@sportsdesk-ops/ui/styles/reset.css";
import { initTheme } from "@sportsdesk-ops/ui/theme";
import { App } from "./App.tsx";

// Apply a stored light/dark preference before first paint; no preference = dark default.
initTheme();

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}
