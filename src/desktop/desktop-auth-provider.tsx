import { startTransition, useEffect, useMemo, useState } from "react";
import { ApiNetworkError, setTokenProvider } from "@/api/client";
import { JotyAuthProvider, type JotyAuthState } from "@/auth/joty-auth";
import { checkWorkspaceAccess, selectAdmittedProfile } from "@/auth/workspace-access";
import { getSafeAuthReturnTo } from "@/lib/auth-return";
import { reloadSafely } from "@/lib/app-reload";
import { profileMatches, stopProfileRequests } from "@/lib/storage-profile";
import { installSyncDiagnostics } from "./diagnostics";
import type { DesktopAdmissionState, DesktopAuthState } from "./electron-api";

const sameAdmission = (
  a: DesktopAdmissionState | null | undefined,
  b: DesktopAdmissionState | null | undefined,
) => (a?.status ?? null) === (b?.status ?? null) && (a?.error ?? null) === (b?.error ?? null);

const sameAuth = (a: DesktopAuthState | null, b: DesktopAuthState) =>
  !!a &&
  a.status === b.status &&
  a.error === b.error &&
  a.user?.id === b.user?.id &&
  a.user?.email === b.user?.email &&
  a.user?.firstName === b.user?.firstName &&
  a.user?.lastName === b.user?.lastName &&
  a.user?.profilePictureUrl === b.user?.profilePictureUrl &&
  sameAdmission(a.admission, b.admission);

const NO_BRIDGE: DesktopAuthState = {
  status: "signed-out",
  user: null,
  error: "The desktop bridge is unavailable; sign-in is not possible in this window.",
};

/**
 * The main process keeps the refresh token. This adapter mirrors its session
 * over IPC and requests short-lived access tokens for the API client.
 * The main window verifies admission before claiming storage, starting sync diagnostics, or
 * unlocking the capture slip.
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

    let disposed = false;
    let generation = 0;
    let owner: string | undefined;
    let latestAuth: DesktopAuthState | null = null;
    let admissionPhase: "idle" | "checking" | "done" = "idle";
    let admissionResult: DesktopAdmissionState | null = null;

    const onPageHide = () => {
      disposed = true;
    };
    window.addEventListener("pagehide", onPageHide);

    setTokenProvider(async () => {
      const id = owner;
      if (!id) return "";
      if (disposed) throw new TypeError("The signed-in account changed");
      let result: { token: string | null; transient?: boolean };
      try {
        result = await bridge.getAccessToken(id);
      } catch (error) {
        if (
          disposed ||
          owner !== id ||
          /^The signed-in account changed\.?$/.test(error instanceof Error ? error.message : "")
        ) {
          if (desktop.window === "main") stopProfileRequests();
          throw new TypeError("The signed-in account changed");
        }
        throw error;
      }
      if (disposed || owner !== id) {
        if (desktop.window === "main") stopProfileRequests();
        throw new TypeError("The signed-in account changed");
      }
      if (result.token) return result.token;
      if (result.transient) {
        // Session intact but no usable token right now (offline / WorkOS
        // unreachable). ApiNetworkError tells admission this is a confirmed
        // outage rather than a malformed reply or account switch.
        throw new ApiNetworkError("Can't reach the sign-in service");
      }
      return "";
    });

    const commitMain = (next: DesktopAuthState, transition: boolean) => {
      const apply = () => setState((prev) => (sameAuth(prev, next) ? prev : next));
      if (transition) startTransition(apply);
      else apply();
    };

    const deny = (id: string, error: string) => {
      if (desktop.window !== "main" || disposed || owner !== id || !latestAuth) return;
      const denied: DesktopAdmissionState = {
        status: "denied",
        error: error || "Joty access could not be checked. Try again.",
      };
      admissionResult = denied;
      admissionPhase = "done";
      // The main process ignores reports for an obsolete owner. A refusal
      // for the current identity must also release a waiting capture slip.
      void desktop.auth.setAdmission(id, denied).catch(() => {});
      commitMain({ ...latestAuth, admission: denied }, false);
    };

    const verifyMainAdmission = async (id: string) => {
      if (desktop.window !== "main") return;
      const access = await checkWorkspaceAccess(id);
      if (disposed || owner !== id) return;
      if (access.status === "denied") return deny(id, access.error);

      const selected = await selectAdmittedProfile(id, access.online, desktop.sealed.hasLegacy);
      if (disposed || owner !== id) return;
      if (!selected || !profileMatches(id)) {
        void reloadSafely();
        return;
      }
      const ok: DesktopAdmissionState = { status: "admitted", error: null };
      await desktop.auth.setAdmission(id, ok);
      if (disposed || owner !== id) return;
      if (!profileMatches(id)) {
        void reloadSafely();
        return;
      }
      installSyncDiagnostics(desktop);
      admissionResult = ok;
      admissionPhase = "done";
      // Keep the loading screen while the lazy notes route resolves. A
      // synchronous reveal would mount a second Suspense fallback first.
      if (latestAuth) commitMain({ ...latestAuth, admission: ok }, true);
    };

    const accept = async (next: DesktopAuthState) => {
      generation++;
      const id = next.status === "signed-in" ? next.user?.id : undefined;
      if (desktop.window === "main" && owner && id !== owner) {
        // Stores and subscriptions belong to one account for the lifetime
        // of this renderer. Rescue local edits before dropping them.
        disposed = true;
        stopProfileRequests();
        void reloadSafely();
        return;
      }
      owner = id;
      latestAuth = next;
      if (id && desktop.window === "main") {
        if (admissionPhase === "idle") {
          admissionPhase = "checking";
          setState(null);
          void verifyMainAdmission(id).catch(() =>
            deny(id, "Joty could not open this workspace. Try again."),
          );
        } else if (admissionPhase === "done" && admissionResult) {
          commitMain({ ...next, admission: admissionResult }, false);
        }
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
            if (!disposed && generation === 0) void accept(initial);
          },
          () => {
            if (disposed || generation !== 0) return;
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

    return () => {
      disposed = true;
      generation++;
      owner = undefined;
      window.removeEventListener("pagehide", onPageHide);
      unsubscribe();
      setTokenProvider(null);
    };
  }, []);

  const value = useMemo<JotyAuthState>(() => {
    const signedIn = state?.status === "signed-in" && !!state.user;
    const admission = signedIn ? (state.admission ?? null) : null;
    return {
      user: state?.user ?? null,
      isLoading: state === null,
      authError: state?.error ?? null,
      accessError:
        admission?.status === "denied"
          ? admission.error || "Joty access could not be checked. Try again."
          : null,
      admitted: signedIn ? admission?.status === "admitted" : undefined,
      signIn(returnTo?: string) {
        if (window.joty?.window === "main")
          return window.joty.auth.signIn(getSafeAuthReturnTo(returnTo) ?? "/notes");
      },
      signOut() {
        if (window.joty?.window === "main") return window.joty.auth.signOut();
      },
    };
  }, [state]);

  return <JotyAuthProvider value={value}>{children}</JotyAuthProvider>;
}
