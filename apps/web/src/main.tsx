import "@fontsource-variable/inter/index.css";
import "@fontsource-variable/work-sans/index.css";
import "./styles/tokens.css";
import "./styles/base.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { arrive } from "./api/client";
import { ErrorBoundary } from "./components/ErrorBoundary";

// Sign-in may have left a token in the address bar. It is taken out before anything is drawn.
const arrival = arrive();

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element.");

createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App arrival={arrival} />
    </ErrorBoundary>
  </StrictMode>,
);
