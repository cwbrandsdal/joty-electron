// Headless IPC tests for desktop admission coordination across electron/main.cjs,
// electron/preload.cjs, and electron/capture-relay.cjs. Uses synthetic mocks only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createMainPreloadHarness } = require("../scripts/fixtures/ipc-harness.cjs");

function createAdmissionHarness(
  t,
  initialUser = { id: "alice", email: "a@example.com" },
  { encryptionAvailable = false } = {},
) {
  let authOnStateChange = null;
  let currentAuth = initialUser
    ? { status: "signed-in", user: initialUser, error: null }
    : { status: "signed-out", user: null, error: null };

  class FakeAuthManager {
    constructor({ onStateChange }) {
      authOnStateChange = onStateChange;
    }
    initialize() {}
    onResume() {}
    cancelPendingSignIn() {}
    getState() {
      return currentAuth;
    }
    async getAccessToken() {
      return { token: currentAuth.user ? `tok-${currentAuth.user.id}` : null };
    }
    async signOut() {
      currentAuth = { status: "signed-out", user: null, error: null };
      authOnStateChange(currentAuth);
    }
  }

  const env = createMainPreloadHarness(t, {
    encryptionAvailable,
    userDataPrefix: "joty-admission-ipc-",
    overrides: {
      "./auth.cjs": { AuthManager: FakeAuthManager },
      "./screen-clip.cjs": {
        screenClip: async () => ({ png: Buffer.from([137, 80, 78, 71]) }),
      },
      "./ocr.cjs": { runOcr: async () => "recognized text" },
    },
  });

  return {
    ...env,
    emitAuth(next) {
      currentAuth = next;
      authOnStateChange(next);
    },
  };
}

test("a slow main load cannot postpone a warmup scheduled after admission", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const env = createAdmissionHarness(t);
  await new Promise((resolve) => setImmediate(resolve));
  const main = env.getMain();
  await env.invokeMain("joty:capture-listen", "alice");
  t.mock.timers.tick(1);
  assert.equal(env.getCapture(), undefined, "a pending profile cannot start an early warmup");

  await env.invokeMain("joty:auth-set-admission", "alice", { status: "admitted" });
  await env.invokeMain("joty:capture-listen", "alice");
  // A late load after logout would schedule the slower signed-out warmup.
  env.emitAuth({ status: "signed-out", user: null, error: null });
  main.webContents.emit("did-finish-load");
  t.mock.timers.tick(1);
  assert.equal(env.getCapture().isVisible(), false);
});

test("main process gates capture relay, capture clip/ocr, and sealed storage on admission", async (t) => {
  const env = createAdmissionHarness(
    t,
    { id: "alice", email: "a@example.com" },
    { encryptionAvailable: true },
  );
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const mainWin = env.getMain();
  assert.ok(mainWin);
  await env.invokeFrom(mainWin, "joty:capture-show");
  const captureWin = env.getCapture();
  assert.ok(captureWin);

  const mainApi = env.loadPreloadFor("main");
  const captureApi = env.loadPreloadFor("capture");
  assert.equal(captureApi.auth.setAdmission, undefined);

  // 1. Pending startup: admission is null; capture relay, clip/ocr from capture, and sealed fail closed.
  const initialCaptureState = await captureApi.auth.getState();
  assert.equal(initialCaptureState.user.id, "alice");
  assert.equal(initialCaptureState.admission, null);
  // The main renderer needs a token for admission. Capture only needs
  // one for an attachment after the main window has been admitted.
  assert.equal((await mainApi.auth.getAccessToken("alice")).token, "tok-alice");
  await assert.rejects(captureApi.auth.getAccessToken("alice"), /Open the main Joty window/);
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:capture-request", "alice", { kind: "context" }),
    /Open the main Joty window first/,
  );
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:screen-clip"),
    /Open the main Joty window first/,
  );
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:ocr", new Uint8Array([1, 2, 3])),
    /Open the main Joty window first/,
  );
  await assert.rejects(
    () => env.invokeFrom(mainWin, "joty:sealed-read", "alice", ""),
    /Sign in to the main Joty window first/,
  );
  await assert.rejects(
    () => env.invokeFrom(mainWin, "joty:sealed-write", "[]", "alice", ""),
    /Sign in to the main Joty window first/,
  );

  // Capture renderer cannot spoof admission directly via raw IPC.
  await assert.rejects(
    () =>
      env.invokeFrom(captureWin, "joty:auth-set-admission", "alice", {
        status: "admitted",
        error: null,
      }),
    /Untrusted request/,
  );

  // 2. Main reports denied (403) -> capture receives pushed denial; relay, clip/ocr, and sealed reject with refusal.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "denied",
    error: "You need an invitation to use Joty.",
  });
  assert.deepEqual(captureApi.auth.peekState().admission, {
    status: "denied",
    error: "You need an invitation to use Joty.",
  });
  await assert.rejects(captureApi.auth.getAccessToken("alice"), /You need an invitation/);
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:capture-request", "alice", { kind: "context" }),
    /You need an invitation to use Joty/,
  );
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:screen-clip"),
    /You need an invitation to use Joty/,
  );
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:ocr", new Uint8Array([1, 2, 3])),
    /You need an invitation to use Joty/,
  );
  await assert.rejects(
    () => env.invokeFrom(mainWin, "joty:sealed-read", "alice", ""),
    /You need an invitation to use Joty/,
  );

  // Stale owner report is ignored; malformed status throws.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "bob", {
    status: "admitted",
    error: null,
  });
  assert.equal(captureApi.auth.peekState().admission.status, "denied");
  await assert.rejects(
    () => env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", { status: "other" }),
    /Invalid admission state/,
  );

  // 3. Main reports admitted -> capture relay, capture clip/ocr, and sealed storage all unlock.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "admitted",
    error: null,
  });
  assert.deepEqual(captureApi.auth.peekState().admission, {
    status: "admitted",
    error: null,
  });
  assert.equal((await captureApi.auth.getAccessToken("alice")).token, "tok-alice");
  const offListen = mainApi.capture.listen("alice", async () => ({
    last: { id: "n1", title: "Alpha" },
    recent: [],
  }));
  await new Promise((r) => setImmediate(r));
  const ctx = await env.invokeFrom(captureWin, "joty:capture-request", "alice", {
    kind: "context",
  });
  assert.deepEqual(ctx, { last: { id: "n1", title: "Alpha" }, recent: [] });
  assert.equal(
    await env.invokeFrom(captureWin, "joty:ocr", new Uint8Array([137, 80, 78, 71])),
    "recognized text",
  );
  const clip = await env.invokeFrom(captureWin, "joty:screen-clip");
  assert.equal(clip.text, "recognized text");
  await env.invokeFrom(mainWin, "joty:sealed-write", '[{"id":"s1"}]', "alice", "");
  assert.equal(await env.invokeFrom(mainWin, "joty:sealed-read", "alice", ""), '[{"id":"s1"}]');
  offListen();
});

test("admission survives same-user refreshes and SPA navigation, but resets on reload, dying-page race, sign-out, and account switch", async (t) => {
  const env = createAdmissionHarness(t, { id: "alice", email: "a@example.com" });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const mainWin = env.getMain();
  await env.invokeFrom(mainWin, "joty:capture-show");
  const captureWin = env.getCapture();
  const captureApi = env.loadPreloadFor("capture");

  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "admitted",
    error: null,
  });
  assert.equal(captureApi.auth.peekState().admission.status, "admitted");

  // Same-user profile refresh preserves admission and updates capture user fields.
  env.emitAuth({
    status: "signed-in",
    user: { id: "alice", email: "alice-new@example.com", firstName: "Alice" },
    error: null,
  });
  assert.equal(captureApi.auth.peekState().user.email, "alice-new@example.com");
  assert.deepEqual(captureApi.auth.peekState().admission, {
    status: "admitted",
    error: null,
  });

  // Same-document SPA navigation preserves admission; full navigation resets it.
  mainWin.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
  assert.equal(captureApi.auth.peekState().admission.status, "admitted");
  const pending = env.invokeFrom(captureWin, "joty:auth-get-access-token", "alice");
  mainWin.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  await assert.rejects(pending, /Open the main Joty window/);
  assert.equal(captureApi.auth.peekState().admission, null);

  // Dying-page race: an IPC arriving between did-start-navigation and did-navigate is cleared on commit.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "admitted",
    error: null,
  });
  assert.equal(captureApi.auth.peekState().admission.status, "admitted");
  mainWin.webContents.emit("did-navigate");
  assert.equal(captureApi.auth.peekState().admission, null);
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:capture-request", "alice", { kind: "context" }),
    /Open the main Joty window first/,
  );

  // Account switch resets admission immediately for the next user.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "admitted",
    error: null,
  });
  env.emitAuth({
    status: "signed-in",
    user: { id: "bob", email: "b@example.com" },
    error: null,
  });
  assert.equal(captureApi.auth.peekState().user.id, "bob");
  assert.equal(captureApi.auth.peekState().admission, null);
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:capture-request", "bob", { kind: "context" }),
    /Open the main Joty window first/,
  );

  // Sign-out resets admission and rejects capture requests as signed out.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "bob", {
    status: "admitted",
    error: null,
  });
  assert.equal(captureApi.auth.peekState().admission.status, "admitted");
  env.emitAuth({ status: "signed-out", user: null, error: null });
  assert.equal(captureApi.auth.peekState().status, "signed-out");
  assert.equal(captureApi.auth.peekState().admission, null);
  await assert.rejects(
    () => env.invokeFrom(captureWin, "joty:capture-request", "bob", { kind: "context" }),
    /Sign in to the main Joty window first/,
  );
});

test("deep links gate workspace actions on admission and self-origin while joty://capture stays gated", async (t) => {
  const env = createAdmissionHarness(t, { id: "alice", email: "a@example.com" });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const mainWin = env.getMain();
  const workspaceEvents = () =>
    env.mainSent.filter(
      ({ channel }) => channel === "joty:open-note" || channel === "joty:menu-action",
    );

  // Pending admission: joty://note and joty://new focus main without emitting workspace IPC.
  env.app.emit("second-instance", {}, ["electron.exe", "joty://note/note-1"], process.cwd());
  env.app.emit("open-url", { preventDefault() {} }, "joty://new");
  assert.equal(mainWin.isVisible(), true);
  assert.equal(workspaceEvents().length, 0);

  // Denied admission: workspace deep links stay blocked; joty://capture opens gated capture window.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "denied",
    error: "Invitation required.",
  });
  env.app.emit("second-instance", {}, ["electron.exe", "joty://note/note-2"], process.cwd());
  env.app.emit("open-url", { preventDefault() {} }, "joty://new");
  assert.equal(workspaceEvents().length, 0);

  env.app.emit("second-instance", {}, ["electron.exe", "joty://capture"], process.cwd());
  const captureWin = env.getCapture();
  assert.ok(captureWin);
  const captureApi = env.loadPreloadFor("capture");
  assert.deepEqual((await captureApi.auth.getState()).admission, {
    status: "denied",
    error: "Invitation required.",
  });

  // Admitted on Joty origin: joty://note and joty://new deliver workspace events.
  await env.invokeFrom(mainWin, "joty:auth-set-admission", "alice", {
    status: "admitted",
    error: null,
  });
  env.app.emit("second-instance", {}, ["electron.exe", "joty://note/note-3"], process.cwd());
  env.app.emit("open-url", { preventDefault() {} }, "joty://new");
  assert.deepEqual(workspaceEvents(), [
    { channel: "joty:open-note", payload: "note-3" },
    { channel: "joty:menu-action", payload: "new-note" },
  ]);

  // If main is on an external auth page, workspace deep links must never leak into it.
  env.mainSent.length = 0;
  mainWin.webContents.url = "https://example.authkit.app/sign-in";
  env.app.emit("second-instance", {}, ["electron.exe", "joty://note/note-4"], process.cwd());
  env.app.emit("open-url", { preventDefault() {} }, "joty://new");
  assert.equal(workspaceEvents().length, 0);
});

test("joty://capture recreates a hidden main window when signed in without a live main window", async (t) => {
  const env = createAdmissionHarness(t, { id: "alice", email: "a@example.com" });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));

  const firstMain = env.getMain();
  firstMain.destroy();
  assert.equal(env.getMain(), undefined);

  env.app.emit("open-url", { preventDefault() {} }, "joty://capture");
  await new Promise((r) => setImmediate(r));
  const recreatedMain = env.getMain();
  assert.ok(recreatedMain, "expected hidden main window to recreate for admission");
  assert.equal(recreatedMain.isVisible(), false);
  assert.ok(env.getCapture(), "expected capture window to open");
});
