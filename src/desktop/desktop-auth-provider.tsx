import { startTransition, useEffect, useMemo, useState } from "react";
import { setTokenProvider } from "@/api/client";
import { JotyAuthProvider, type JotyAuthState } from "@/auth/joty-auth";
import { getSafeAuthReturnTo } from "@/lib/auth-return";
import { reloadSafely } from "@/lib/app-reload";
import { selectStorageProfile, stopProfileRequests } from "@/lib/storage-profile";
import { installSyncDiagnostics } from "./diagnostics";
import type { DesktopAuthState } from "./electron-api";

const sameAuth = (a: DesktopAuthState | null, b: DesktopAuthState) =>
  !!a &&
  a.status === b.status &&
  a.error === b.error &&
  a.user?.id === b.user?.id &&
  a.user?.email === b.user?.email &&
  a.user?.firstName === b.user?.firstName &&
  a.user?.lastName === b.user?.lastName &&
  a.user?.profilePictureUrl === b.user?.profilePictureUrl;

const NO_BRIDGE: DesktopAuthState = {
  status: "signed-out",
  user: null,
  error: "The desktop bridge is unavailable; sign-in is not possible in this window.",
};

/**
 * Desktop auth adapter. The Electron main process owns the WorkOS session
 * (tokens never enter the renderer); this provider mirrors its state over IPC
 * and hands the API client a token getter.
 */
export function DesktopAuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<DesktopAuthState | null>(() => {
    const desktop = window.joty;
    if (!desktop?.auth) return NO_BRIDGE;
    return desktop.window === "capture" ? desktop.auth.peekState() : null;
  });

  useEffect(() => {
    const desktop = window.joty;
    const bridge = desktop?.auth;
    if (!desktop || !bridge) return;

    let generation = 0;
    let owner: string | undefined;
    const accept = async (next: DesktopAuthState) => {
      const sequence = ++generation;
      const id = next.user?.id;
      if (desktop.window === "main" && owner && id !== owner) {
        // Stores and subscriptions belong to one account for the lifetime
        // of this renderer. Rescue local edits before dropping them.
        stopProfileRequests();
        void reloadSafely();
        return;
      }
      owner = id;
      if (id && desktop.window === "main") {
        const selected = await selectStorageProfile(id, desktop.sealed.hasLegacy);
        if (generation !== sequence) return;
        if (!selected) {
          void reloadSafely();
          return;
        }
        installSyncDiagnostics(desktop);
        // Keep the loading screen while the lazy notes route resolves. A
        // synchronous reveal would mount a second Suspense fallback first.
        startTransition(() => setState((prev) => (sameAuth(prev, next) ? prev : next)));
        return;
      }
      setState((prev) => (sameAuth(prev, next) ? prev : next));
    };
    // An auth notification is newer than an outstanding initial IPC reply.
    const unsubscribe = bridge.onState(accept);
    // Read again after subscribing to include an account switch during mount.
    const snapshot = desktop.window === "capture" ? desktop.auth.peekState() : null;
    if (snapshot) void accept(snapshot);
    else {
      const loadInitial = (retry: boolean) => {
        void bridge.getState().then(
          (initial) => {
            if (generation === 0) void accept(initial);
          },
          () => {
            if (generation !== 0) return;
            if (retry) loadInitial(false);
            else
              setState(
                (prev) =>
                  prev ?? {
                    status: "signed-out",
                    user: null,
                    error: "Could not read desktop authentication state.",
                  },
              );
          },
        );
      };
      loadInitial(true);
    }

    setTokenProvider(async () => {
      const id = owner;
      if (!id) return "";
      let result: { token: string | null; transient?: boolean };
      try {
        result = await bridge.getAccessToken(id);
      } catch (error) {
        if (
          owner !== id ||
          /^The signed-in account changed\.?$/.test(error instanceof Error ? error.message : "")
        ) {
          throw new TypeError("The signed-in account changed");
        }
        throw error;
      }
      if (owner !== id) throw new TypeError("The signed-in account changed");
      if (result.token) return result.token;
      if (result.transient) {
        // Session intact but no usable token right now (offline / WorkOS
        // unreachable). A TypeError is what fetch itself throws when the
        // network is down, so the UI shows the connectivity message.
        throw new TypeError("Can't reach the sign-in service");
      }
      return "";
    });

    return () => {
      generation++;
      owner = undefined;
      unsubscribe();
      setTokenProvider(null);
    };
  }, []);

  const value = useMemo<JotyAuthState>(
    () => ({
      user: state?.user ?? null,
      isLoading: state === null,
      authError: state?.error ?? null,
      signIn(returnTo?: string) {
        if (window.joty?.window === "main")
          return window.joty.auth.signIn(getSafeAuthReturnTo(returnTo) ?? "/notes");
      },
      signOut() {
        if (window.joty?.window === "main") return window.joty.auth.signOut();
      },
    }),
    [state],
  );

  return <JotyAuthProvider value={value}>{children}</JotyAuthProvider>;
}
