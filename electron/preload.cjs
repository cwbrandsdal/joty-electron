const { contextBridge, ipcRenderer, webUtils } = require("electron");

// Shared by the main window and the capture slip. Only Joty's own pages get
// the bridge (the main window also shows the hosted sign-in page); the main
// process checks every request's sender again.
const TRUSTED_ORIGINS = new Set(["app://joty", "http://127.0.0.1:39173"]);

function arg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

/** invoke() with the "Error invoking remote method" noise removed. */
function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args).catch((error) => {
    const message = String(error?.message ?? error).replace(
      /^Error invoking remote method '[^']+': (?:Error: )?/,
      "",
    );
    throw new Error(message);
  });
}

const newId = () =>
  globalThis.crypto?.randomUUID?.() ??
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

const fileWatches = new Map();
function onFileWatchEvent(_event, message) {
  const entry = message && fileWatches.get(message.watchId);
  if (!entry) return;
  if (typeof message.seq === "number" && message.seq > entry.lastSeq) {
    entry.lastSeq = message.seq;
  }
  entry.callback(message.event);
}
function removeFileWatch(watchId) {
  const entry = fileWatches.get(watchId);
  if (!entry) return null;
  fileWatches.delete(watchId);
  if (fileWatches.size === 0) {
    ipcRenderer.removeListener("joty:files-watch-event", onFileWatchEvent);
  }
  return entry;
}

let captureVisible = false;
let pendingAuthState = null;
function getAuthState() {
  if (!pendingAuthState) {
    const req = invoke("joty:auth-get-state").finally(() => {
      if (pendingAuthState === req) pendingAuthState = null;
    });
    pendingAuthState = req;
  }
  return pendingAuthState;
}
const api = {
  version: arg("joty-version") ?? "",
  /** "main" or "capture". */
  window: arg("joty-window") ?? "main",

  // --- File sheets ---
  files: {
    pick: () => invoke("joty:files-pick"),
    open: (path) => invoke("joty:files-open", path),
    write: (path, text, opts) => invoke("joty:files-write", path, text, opts),
    /** Follow a file; returns an unsubscribe function. */
    watch: (path, callback) => {
      const watchId = newId();
      if (fileWatches.size === 0) {
        ipcRenderer.on("joty:files-watch-event", onFileWatchEvent);
      }
      fileWatches.set(watchId, { callback, lastSeq: 0 });
      invoke("joty:files-watch", watchId, path).catch(() => {
        removeFileWatch(watchId);
      });
      return () => {
        const entry = removeFileWatch(watchId);
        if (entry) invoke("joty:files-unwatch", watchId, entry.lastSeq).catch(() => {});
      };
    },
    recent: () => invoke("joty:files-recent"),
    reveal: (path) => void invoke("joty:files-reveal", path).catch(() => {}),
    /** Paths to open from the command line, Open with, a second instance or a drop. */
    onOpenRequest: (callback) => {
      const off = subscribe("joty:files-open-request", callback);
      invoke("joty:files-take-open-requests")
        .then((queued) => {
          if (queued?.length) callback(queued);
        })
        .catch(() => {});
      return off;
    },
    /** The disk path of a dropped File (empty when it has none). */
    pathForFile: (file) => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return "";
      }
    },
    /** Open dropped paths that are text files as file sheets; returns those accepted. */
    openDropped: (paths) => invoke("joty:files-dropped", paths),
  },

  // --- Run blocks ---
  run: {
    available: () => invoke("joty:run-available"),
    /** Start a run; events arrive in order; returns cancel(). */
    start: (req, callback) => {
      const runId = newId();
      let done = false;
      const listener = (_event, message) => {
        if (message?.runId !== runId) return;
        for (const event of message.events) {
          if (done) break;
          callback(event);
          if (event.type === "exit") {
            done = true;
            ipcRenderer.removeListener("joty:run-events", listener);
          }
        }
      };
      ipcRenderer.on("joty:run-events", listener);
      invoke("joty:run-start", runId, req).catch((error) => {
        if (done) return;
        done = true;
        ipcRenderer.removeListener("joty:run-events", listener);
        callback({ type: "error", message: error.message });
        callback({ type: "exit", code: -1, ms: 0 });
      });
      return () => {
        if (!done) invoke("joty:run-cancel", runId).catch(() => {});
      };
    },
  },

  // --- Sealed sheets (OS key store) ---
  sealed: {
    hasLegacy: () => invoke("joty:sealed-has-legacy"),
    read: (owner, namespace) => invoke("joty:sealed-read", owner, namespace),
    write: (payload, owner, namespace) => invoke("joty:sealed-write", payload, owner, namespace),
  },

  // --- Clipboard for secrets (kept out of clipboard history, cleared later) ---
  clipboard: {
    writeSecret: (text, clearAfterMs) => invoke("joty:clipboard-write-secret", text, clearAfterMs),
  },

  // --- Frameless window chrome ---
  windowChrome: {
    /** Width of the native caption buttons in DIPs (the fallback when WCO is absent). */
    controlsWidth: Number(arg("joty-controls-width")) || 0,
    setColors: (colors) => invoke("joty:window-set-colors", colors),
    setMaterial: (material) => invoke("joty:window-set-material", material),
  },

  // --- Screen clip and OCR ---
  screenClip: () => invoke("joty:screen-clip"),
  ocr: (png) => invoke("joty:ocr", png),

  // --- Desktop preferences ---
  prefs: {
    get: () => invoke("joty:prefs-get"),
    set: (patch) => invoke("joty:prefs-set", patch),
  },

  // --- Capture slip ---
  capture: {
    /** The slip has jotted (or was dismissed): hide it. */
    done: () => invoke("joty:capture-done"),
    close: () => invoke("joty:capture-done"),
    /** Show the slip (from the main window). */
    show: () => invoke("joty:capture-show"),
    /** The slip is being shown: reset and focus the input. */
    onShow: (callback) => {
      // A cold launch may deliver the hotkey before the page mounts.
      if (captureVisible) callback();
      return subscribe("joty:capture-show", callback);
    },
    onHide: (callback) => subscribe("joty:capture-hide", callback),
    request: (owner, action) => invoke("joty:capture-request", owner, action),
    listen: (owner, handle) => {
      const off = subscribe("joty:capture-work", async ({ id, request }) => {
        let result = null;
        try {
          result = await handle(request);
        } catch {
          // Nothing about a failed request (possibly a note) belongs in IPC errors or logs.
        }
        void invoke("joty:capture-reply", id, result).catch(() => {});
      });
      void invoke("joty:capture-listen", owner).catch(() => {});
      return () => {
        off();
        void invoke("joty:capture-listen", null).catch(() => {});
      };
    },
  },

  openExternal: (url) => invoke("joty:open-external", url),

  // --- Authentication (owned by the main process; see electron/auth.cjs) ---
  auth: {
    getState: getAuthState,
    getAccessToken: (owner) => invoke("joty:auth-get-access-token", owner),
    setAdmission: (owner, state) => invoke("joty:auth-set-admission", owner, state),
    signIn: (returnTo) => invoke("joty:auth-sign-in", returnTo),
    signOut: () => invoke("joty:auth-sign-out"),
    onState: (callback) => subscribe("joty:auth-state", callback),
  },

  // --- Diagnostics ---
  /** Append a line to the main-process log file (no secrets, no note text). */
  log: (level, message) => invoke("joty:log", level, message),
  /** Build a diagnostics report, copy it to the clipboard, and return its size. */
  copyDiagnostics: () => invoke("joty:copy-diagnostics"),

  // --- Auto-update ---
  getAppUpdateState: () => invoke("joty:get-app-update-state"),
  checkForAppUpdates: () => invoke("joty:check-for-app-updates"),
  downloadAppUpdate: () => invoke("joty:download-app-update"),
  installAppUpdate: () => invoke("joty:install-app-update"),
  onAppUpdateState: (callback) => subscribe("joty:app-update-state", callback),

  // --- Tray / deep-link actions forwarded to the renderer ---
  onMenuAction: (callback) => subscribe("joty:menu-action", callback),
  /** Deep link: main asks the renderer to open a specific note id. */
  onOpenNote: (callback) => subscribe("joty:open-note", callback),

  // --- Older settings shape (kept for older renderers) ---
  getSettings: () => invoke("joty:get-settings"),
  updateSettings: (partial) => invoke("joty:update-settings", partial),

  // --- Export / print ---
  printNoteToPdf: () => invoke("joty:print-note-pdf"),

  // --- Older quick-capture contract ---
  isQuickCapture: () => invoke("joty:is-quick-capture"),
  closeQuickCapture: () => invoke("joty:close-quick-capture"),
};

function captureBridge() {
  // Start the state request while the renderer parses its bundle. A pushed
  // state change always wins over an in-flight getState reply.
  const { getState, getAccessToken, onState } = api.auth;
  let state = null;
  let pushSeq = 0;
  let initialPending = null;
  onState((next) => {
    pushSeq++;
    state = next;
    initialPending = null;
  });
  const fetchState = () => {
    const seq = pushSeq;
    return getState().then((value) => {
      if (pushSeq === seq) state = value;
      return state;
    });
  };
  const initial = fetchState().finally(() => {
    if (initialPending === initial) initialPending = null;
  });
  initialPending = initial;
  void initial.catch(() => {});
  const sharedGetState = () => initialPending ?? fetchState();
  const { request, done, close, onShow, onHide } = api.capture;
  return {
    window: "capture",
    version: api.version,
    auth: { getState: sharedGetState, getAccessToken, onState, peekState: () => state },
    capture: { request, done, close, onShow, onHide },
    screenClip: api.screenClip,
    ocr: api.ocr,
    openExternal: api.openExternal,
    log: api.log,
    copyDiagnostics: api.copyDiagnostics,
    isQuickCapture: api.isQuickCapture,
  };
}

if (TRUSTED_ORIGINS.has(window.location.origin)) {
  contextBridge.exposeInMainWorld("joty", api.window === "capture" ? captureBridge() : api);
  // Also a DOM event, for pages that listen without the bridge's types.
  ipcRenderer.on("joty:capture-show", () => {
    captureVisible = true;
    window.dispatchEvent(new Event("joty:capture-show"));
  });
  ipcRenderer.on("joty:capture-hide", () => {
    captureVisible = false;
  });
}
