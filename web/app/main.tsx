// Entry point: fonts, tokens, styles, then the shell.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/bricolage-grotesque/500.css";
import "./tokens.css";
import "./app.css";
import { App } from "./App.tsx";
import { initStore } from "./store.ts";

const container = document.getElementById("root");
if (container === null) throw new Error("Missing #root element");

initStore();

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
