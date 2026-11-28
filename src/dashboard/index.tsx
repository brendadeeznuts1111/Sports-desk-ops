import React from "react";
import { createRoot } from "react-dom/client";
import "@sportsdesk-ops/ui/styles/tokens.css";
import "@sportsdesk-ops/ui/styles/reset.css";
import { App } from "./App.tsx";
import { installQuickSearch } from "./quick_search_wire.ts";

const container = document.getElementById("root");
if (container) {
  const root = createRoot(container);
  root.render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
}

void installQuickSearch();
