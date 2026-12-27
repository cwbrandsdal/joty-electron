const { test } = require("node:test");
const assert = require("node:assert/strict");

const electronPath = require.resolve("electron");
const preloadPath = require.resolve("./preload.cjs");

function loadPreload(windowKind, invokeImpl) {
  delete require.cache[preloadPath];
  const prevElectron = require.cache[electronPath];
  const prevArgv = process.argv;
  const prevWindow = globalThis.window;
  const listeners = new Map();
  let exposed = null;

  process.argv = [...prevArgv, `--joty-window=${windowKind}`, "--joty-version=2.3.0"];
  globalThis.window = { location: { origin: "app://joty" }, dispatchEvent() {} };
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      contextBridge: {
        exposeInMainWorld(name, val) {
          if (name === "joty") exposed = val;
        },
      },
      ipcRenderer: {
        invoke: invokeImpl,
        on(channel, fn) {
          if (!listeners.has(channel)) listeners.set(channel, new Set());
          listeners.get(channel).add(fn);
        },
        removeListener(channel, fn) {
          listeners.get(channel)?.delete(fn);
        },
      },
      webUtils: { getPathForFile: () => "" },
    },
  };

  require("./preload.cjs");
  return {
    exposed,
    emit(channel, payload) {
      for (const fn of listeners.get(channel) ?? []) fn({}, payload);
    },
    cleanup() {
      process.argv = prevArgv;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      delete require.cache[preloadPath];
      require.cache[electronPath] = prevElectron;
    },
  };
}

test("preload coalesces concurrent auth getState IPCs for main and capture and recovers after failure", async () => {
  for (const kind of ["main", "capture"]) {
    let calls = 0;
    let rejectFirst;
    const ctx = loadPreload(kind, (channel) => {
      if (channel !== "joty:auth-get-state") return Promise.resolve(null);
      calls++;
      if (calls === 1) {
        return new Promise((_res, rej) => {
          rejectFirst = rej;
        });
      }
      return Promise.resolve({
        status: "signed-in",
        user: { id: "alice", email: "a@x" },
        error: null,
      });
    });
    try {
      const p1 = ctx.exposed.auth.getState();
      const p2 = ctx.exposed.auth.getState();
      assert.equal(calls, 1, `${kind} window should share in-flight auth getState IPC`);
      rejectFirst(new Error("IPC busy"));
      await assert.rejects(p1, /IPC busy/);
      await assert.rejects(p2, /IPC busy/);

      const recovered = await ctx.exposed.auth.getState();
      assert.equal(recovered.user.id, "alice");
      assert.equal(calls, 2);
      if (kind === "capture") assert.deepEqual(ctx.exposed.auth.peekState(), recovered);
    } finally {
      ctx.cleanup();
    }
  }
});

test("captureBridge lets pushed onState win over a slow initial getState reply", async () => {
  let resolveInitial;
  const ctx = loadPreload("capture", (channel) => {
    if (channel === "joty:auth-get-state") {
      return new Promise((res) => {
        resolveInitial = res;
      });
    }
    return Promise.resolve(null);
  });
  try {
    const p1 = ctx.exposed.auth.getState();
    const bob = { status: "signed-in", user: { id: "bob", email: "b@x" }, error: null };
    ctx.emit("joty:auth-state", bob);
    assert.deepEqual(ctx.exposed.auth.peekState(), bob);
    resolveInitial({ status: "signed-in", user: { id: "alice", email: "a@x" }, error: null });
    assert.deepEqual(await p1, bob);
    assert.deepEqual(ctx.exposed.auth.peekState(), bob);
  } finally {
    ctx.cleanup();
  }
});

test("preload exposes setAdmission only on main and delivers pushed or refreshed admission to capture", async () => {
  const calls = [];
  const mainCtx = loadPreload("main", (channel, ...args) => {
    calls.push([channel, ...args]);
    return Promise.resolve(null);
  });
  try {
    await mainCtx.exposed.auth.setAdmission("alice", { status: "admitted", error: null });
    assert.deepEqual(calls, [
      ["joty:auth-set-admission", "alice", { status: "admitted", error: null }],
    ]);
  } finally {
    mainCtx.cleanup();
  }

  let getCount = 0;
  const initial = {
    status: "signed-in",
    user: { id: "alice", email: "a@x" },
    error: null,
    admission: null,
  };
  const refreshed = {
    ...initial,
    admission: { status: "admitted", error: null },
  };
  const captureCtx = loadPreload("capture", (channel) => {
    if (channel !== "joty:auth-get-state") return Promise.resolve(null);
    getCount++;
    return Promise.resolve(getCount === 1 ? initial : refreshed);
  });
  try {
    assert.equal(captureCtx.exposed.auth.setAdmission, undefined);
    assert.deepEqual(await captureCtx.exposed.auth.getState(), initial);
    const denied = {
      ...initial,
      admission: { status: "denied", error: "You need an invitation to use Joty." },
    };
    captureCtx.emit("joty:auth-state", denied);
    assert.deepEqual(captureCtx.exposed.auth.peekState(), denied);
    // An explicit getState() without an intervening push refreshes cached state.
    assert.deepEqual(await captureCtx.exposed.auth.getState(), refreshed);
    assert.deepEqual(captureCtx.exposed.auth.peekState(), refreshed);
  } finally {
    captureCtx.cleanup();
  }
});
