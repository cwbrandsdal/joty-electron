// Unit tests for the main-process auth manager with WorkOS and Electron
// mocked. Run with `npm test` (node --test).
const { test, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Stand in for the `electron` module before auth.cjs requires it.
const electronPath = require.resolve("electron");
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`enc:${s}`),
      decryptString: (b) => b.toString().replace(/^enc:/, ""),
    },
    powerMonitor: { on() {} },
  },
};
const { AuthManager, normalizeReturnTo } = require("./auth.cjs");

function jwt(claims) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc(claims)}.sig`;
}

function tokenResponse({ refresh = "rt-2", lifetime = 300 } = {}) {
  const iat = Math.floor(Date.now() / 1000);
  return {
    access_token: jwt({ iat, exp: iat + lifetime, sid: "sess_1", sub: "user_1" }),
    refresh_token: refresh,
    user: { id: "user_1", email: "c@example.com", first_name: "C" },
  };
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

let tmp;
let states;
let manager;
const silent = { log() {}, info() {}, warn() {}, error() {} };

function createManager() {
  states = [];
  return new AuthManager({
    clientId: "client_test",
    callbackPort: 39179,
    userDataPath: tmp,
    openAuthUrl: () => {},
    onSignInFinished: () => {},
    onStateChange: (s) => states.push(s),
    logger: silent,
  });
}

function seedSession(overrides = {}) {
  fs.writeFileSync(
    path.join(tmp, "joty-auth.bin"),
    Buffer.from(
      "enc:" +
        JSON.stringify({
          refreshToken: "rt-1",
          accessToken: jwt({ iat: 1, exp: 2, sid: "sess_1" }),
          accessTokenExpiresAt: Date.now() - 60_000, // already expired
          user: { id: "user_1", email: "c@example.com" },
          organizationId: null,
          sessionId: "sess_1",
          ...overrides,
        }),
    ),
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "joty-auth-test-"));
  mock.timers.enable({ apis: ["setTimeout"] });
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("normalizeReturnTo only allows /notes routes", () => {
  assert.equal(normalizeReturnTo("/notes/abc?x=1"), "/notes/abc?x=1");
  assert.equal(normalizeReturnTo("/settings"), "/notes");
  assert.equal(normalizeReturnTo("https://evil.example/notes"), "/notes");
  assert.equal(normalizeReturnTo("//evil.example/notes"), "/notes");
  assert.equal(normalizeReturnTo(undefined), "/notes");
});

test("a stored session restores as signed-in without any network call", () => {
  seedSession({ accessTokenExpiresAt: Date.now() + 10 * 60_000 });
  const fetchMock = mock.method(globalThis, "fetch", async () => {
    throw new Error("must not be called");
  });
  manager = createManager();
  manager.initialize();

  assert.equal(manager.getState().status, "signed-in");
  assert.equal(manager.getState().user.email, "c@example.com");
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("getAccessToken returns the cached token while it is fresh", async () => {
  seedSession({ accessTokenExpiresAt: Date.now() + 10 * 60_000 });
  mock.method(globalThis, "fetch", async () => {
    throw new Error("must not be called");
  });
  manager = createManager();
  manager.initialize();

  const result = await manager.getAccessToken();
  assert.ok(result.token);
});

test("an expired token is refreshed, rotated, and persisted", async () => {
  seedSession();
  const calls = [];
  mock.method(globalThis, "fetch", async (url, init) => {
    calls.push(JSON.parse(init.body));
    return jsonResponse(200, tokenResponse({ refresh: "rt-2" }));
  });
  manager = createManager();
  manager.initialize();
  await manager.refresh(); // initialize() kicked one off; wait for it

  const result = await manager.getAccessToken();
  assert.ok(result.token);
  assert.equal(calls[0].grant_type, "refresh_token");
  assert.equal(calls[0].refresh_token, "rt-1");
  assert.equal(manager.session.refreshToken, "rt-2");

  const stored = JSON.parse(
    fs.readFileSync(path.join(tmp, "joty-auth.bin")).toString().replace(/^enc:/, ""),
  );
  assert.equal(stored.refreshToken, "rt-2");
});

test("invalid_grant is terminal: session cleared, file removed, signed-out with a message", async () => {
  seedSession();
  mock.method(globalThis, "fetch", async () =>
    jsonResponse(400, { error: "invalid_grant", error_description: "Session has expired." }),
  );
  manager = createManager();
  manager.initialize();
  await manager.refresh();

  assert.equal(manager.getState().status, "signed-out");
  assert.equal(manager.getState().error, "Session has expired.");
  assert.equal(manager.session, null);
  assert.equal(fs.existsSync(path.join(tmp, "joty-auth.bin")), false);
  assert.deepEqual(await manager.getAccessToken(), { token: null });
});

test("network errors and 5xx are transient: session kept, retried with backoff", async () => {
  seedSession();
  let attempt = 0;
  mock.method(globalThis, "fetch", async () => {
    attempt++;
    if (attempt === 1) throw new TypeError("fetch failed");
    if (attempt === 2) return jsonResponse(503, { error: "server_error" });
    return jsonResponse(200, tokenResponse());
  });
  manager = createManager();
  manager.initialize();
  await manager.refresh();

  assert.equal(manager.getState().status, "signed-in");
  assert.equal(manager.session.refreshToken, "rt-1");
  // No usable token right now, but the session is intact.
  assert.deepEqual(await manager.getAccessToken(), { token: null, transient: true });

  mock.timers.tick(1_000); // first retry (503)
  await Promise.resolve();
  await manager.refresh();
  assert.equal(manager.getState().status, "signed-in");

  mock.timers.tick(3_000); // second retry succeeds
  await Promise.resolve();
  await manager.refresh();
  assert.equal(attempt >= 3, true);
  assert.equal(manager.session.refreshToken, "rt-2");
  assert.ok((await manager.getAccessToken()).token);
});

test("429 keeps the session too", async () => {
  seedSession();
  mock.method(globalThis, "fetch", async () => jsonResponse(429, { error: "rate_limited" }));
  manager = createManager();
  manager.initialize();
  await manager.refresh();

  assert.equal(manager.getState().status, "signed-in");
  assert.equal(manager.session.refreshToken, "rt-1");
});

test("signOut clears the session and calls the WorkOS logout endpoint best-effort", async () => {
  seedSession({ accessTokenExpiresAt: Date.now() + 10 * 60_000 });
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({}) };
  });
  manager = createManager();
  manager.initialize();

  await manager.signOut();

  assert.equal(manager.getState().status, "signed-out");
  assert.equal(manager.getState().error, null);
  assert.ok(urls[0].includes("/user_management/sessions/logout"));
  assert.ok(urls[0].includes("session_id=sess_1"));
  assert.equal(fs.existsSync(path.join(tmp, "joty-auth.bin")), false);
});

test("signOut or account switch during refresh response.json() never resurrects or terminates another account", async () => {
  seedSession();
  let resolveOkJson;
  let resolveErrJson;
  let mode = "ok";
  mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("logout")) return jsonResponse(200, {});
    if (mode === "ok") {
      return { ok: true, status: 200, json: () => new Promise((r) => { resolveOkJson = r; }) };
    }
    return { ok: false, status: 400, json: () => new Promise((r) => { resolveErrJson = r; }) };
  });

  manager = createManager();
  manager.initialize();
  const pendingOk = manager.refresh();
  await Promise.resolve();
  await Promise.resolve();
  await manager.signOut();
  resolveOkJson(tokenResponse({ refresh: "rt-stale" }));
  assert.equal((await pendingOk).ok, false);
  assert.equal(manager.session, null);
  assert.equal(manager.getState().status, "signed-out");
  assert.equal(fs.existsSync(path.join(tmp, "joty-auth.bin")), false);

  // Switch to user_2 while user_1's 400 invalid_grant response.json() is pending
  mode = "err";
  seedSession();
  manager = createManager();
  manager.initialize();
  const pendingErr = manager.refresh();
  await Promise.resolve();
  await Promise.resolve();
  await manager.signOut();
  const iat = Math.floor(Date.now() / 1000);
  manager.applyAuthResponse({
    access_token: jwt({ iat, exp: iat + 300, sid: "sess_2", sub: "user_2" }),
    refresh_token: "rt-user2",
    user: { id: "user_2", email: "u2@example.com" },
  });
  resolveErrJson({ error: "invalid_grant", error_description: "user_1 expired" });
  await pendingErr;
  assert.equal(manager.getState().status, "signed-in");
  assert.equal(manager.getState().user.id, "user_2");
  assert.equal(manager.session.refreshToken, "rt-user2");
});

test("account switch isolates refreshPromise, clears post-signout retry timers, and prevents getAccessToken null crash", async () => {
  seedSession();
  let rejectAlice;
  let calls = 0;
  mock.method(globalThis, "fetch", async (url) => {
    if (String(url).includes("logout")) return jsonResponse(200, {});
    calls++;
    if (calls === 1) return new Promise((_r, rej) => { rejectAlice = rej; });
    const iat = Math.floor(Date.now() / 1000);
    return jsonResponse(200, {
      access_token: jwt({ iat, exp: iat + 300, sid: "sess_2", sub: "user_2" }),
      refresh_token: "rt-user2-rot",
      user: { id: "user_2", email: "u2@example.com" },
    });
  });

  manager = createManager();
  manager.initialize();
  const aliceP = manager.getAccessToken();
  await Promise.resolve();

  await manager.signOut();
  const iat = Math.floor(Date.now() / 1000);
  manager.applyAuthResponse({
    access_token: jwt({ iat, exp: iat + 300, sid: "sess_2", sub: "user_2" }),
    refresh_token: "rt-user2-1",
    user: { id: "user_2", email: "u2@example.com" },
  });
  manager.session.accessTokenExpiresAt = Date.now() - 10_000;

  const bobTok = await manager.getAccessToken();
  assert.ok(bobTok.token);
  assert.equal(manager.session.refreshToken, "rt-user2-rot");

  rejectAlice(new TypeError("network down"));
  assert.deepEqual(await aliceP, { token: null });
  assert.equal(manager.retryTimer, null);
});

test("applyAuthResponse clears stale retryTimer and superseded exchangeCode does not resurrect credentials", async () => {
  seedSession();
  let calls = 0;
  let resolveExchange;
  mock.method(globalThis, "fetch", async () => {
    calls++;
    if (calls === 1) return jsonResponse(503, {});
    return { ok: true, status: 200, json: () => new Promise((r) => { resolveExchange = r; }) };
  });

  manager = createManager();
  manager.initialize();
  await manager.refresh();
  assert.notEqual(manager.retryTimer, null);

  const iat = Math.floor(Date.now() / 1000);
  manager.applyAuthResponse({
    access_token: jwt({ iat, exp: iat + 300, sid: "sess_new", sub: "user_2" }),
    refresh_token: "rt-fresh",
    user: { id: "user_2", email: "u2@example.com" },
  });
  assert.equal(manager.retryTimer, null);
  mock.timers.tick(10_000);
  await Promise.resolve();
  assert.equal(calls, 1);

  const pending1 = { state: "s1", codeVerifier: "v1", returnTo: "/notes", server: { close() {} }, timeout: null };
  const pending2 = { state: "s2", codeVerifier: "v2", returnTo: "/notes", server: { close() {} }, timeout: null };
  manager.pending = pending1;
  const cb = manager.handleCallback({ url: "/auth/callback?state=s1&code=c1" }, { writeHead() {}, end() {} });
  await Promise.resolve();
  await Promise.resolve();
  manager.pending = pending2;
  resolveExchange(tokenResponse({ refresh: "rt-stale" }));
  await cb;
  assert.equal(manager.session.refreshToken, "rt-fresh");
  assert.equal(manager.pending, pending2);
});
