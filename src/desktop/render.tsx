import { StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { PlatformProvider } from "@/platform/platform";
import { desktopPlatform } from "./platform";
import { DesktopAuthProvider } from "./desktop-auth-provider";
import { installDesktopDiagnostics } from "./diagnostics";

export function renderDesktop(view: ReactNode) {
  installDesktopDiagnostics();
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <PlatformProvider platform={desktopPlatform}>
        <DesktopAuthProvider>{view}</DesktopAuthProvider>
      </PlatformProvider>
    </StrictMode>,
  );
}
