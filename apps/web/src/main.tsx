import "@fontsource-variable/ibm-plex-sans";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "./styles/tokens.css";
import "./styles/themes.css";
import "./styles/shell.css";
import "./styles/orbital.css";
import "./styles/inspector.css";
import "./styles/command-center.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { publicReadOnlyMode } from "./api-origin.js";
import { PublicApp } from "./public/PublicApp.js";
import { AuthGate } from "./auth/AuthGate.js";
import { registerAppShell } from "./pwa/register.js";
import { startTheme } from "./theme.js";
import "./pwa/pwa.css";

startTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {publicReadOnlyMode ? <PublicApp /> : <AuthGate>
      <App />
    </AuthGate>}
  </StrictMode>,
);

if (!publicReadOnlyMode) registerAppShell();

import "./styles/applications.css";
import "./styles/agents.css";
import "./styles/apps.css";
import "./styles/tools.css";
import "./styles/health.css";
import "./styles/memory.css";
import "./styles/usage.css";
import "./styles/discover.css";
import "./styles/instructions.css";
import "./styles/settings.css";
import "./styles/mission-shell.css";
import "./styles/plus-menu.css";

import "./styles/standalone-shell.css";
import "./styles/mission-menu.css";
import "./styles/chat.css";
import "./styles/live-steps.css";
import "./styles/follow.css";
import "./styles/chapters.css";
import "./styles/composition.css";
import "./styles/shell-view.css";
import "./styles/calm-overview.css";
import "./styles/navigation.css";
import "./styles/public.css";
