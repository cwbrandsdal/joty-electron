// Headless in-process IPC integration and contract tests for file watching
// across electron/main.cjs, electron/preload.cjs, electron/file-follow.cjs,
// and electron/text-files.cjs. Uses isolated mocks and os.tmpdir() files only.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const ELECTRON_DIR = __dirname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mkTmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await sleep(stepMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

function createMainAndPreloadHarness(t, args = [], overrides = {}) {
  const userDataDir = mkTmp(t, "joty-ipc-userdata-");
  const handlers = new Map();
  const windows = [];
  const ipcRendererEmitter = new EventEmitter();
  let exposedApi = null;
  // Optionally hold incoming main->renderer watch messages to simulate in-flight IPC races.
  let holdWatchIpc = false;
  const heldWatchIpc = [];
  const sentRaw = [];

  class FakeWebContents extends EventEmitter {
    constructor(win) {
      super();
      this.win = win;
      this.url = "";
      this.destroyed = false;
      this.mainFrame = {
        get url() {
          return win.webContents.url;
        },
        send: (ch, payload) => this.send(ch, payload),
      };
      this.session = { addWordToSpellCheckerDictionary: () => {}, isPersistent: () => true };
    }
    isDestroyed() {
      return this.destroyed;
    }
    send(channel, payload) {
      sentRaw.push({ channel, payload });
      if (channel === "joty:files-watch-event" && holdWatchIpc) {
        heldWatchIpc.push({ channel, payload });
        return;
      }
      ipcRendererEmitter.emit(channel, {}, payload);
    }
    getURL() {
      return this.url;
    }
    setZoomFactor() {}
    setBackgroundThrottling(value) {
      this.throttled = value;
    }
    focus() {}
    setWindowOpenHandler() {}
    toggleDevTools() {}
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.visible = opts.show !== false;
      this.minimized = false;
      this.maximized = false;
      this.focused = false;
      this.destroyed = false;
      this.bounds = { x: 0, y: 0, width: 1280, height: 800 };
      this.webContents = new FakeWebContents(this);
      windows.push(this);
    }
    static getAllWindows() {
      return windows.filter((w) => !w.destroyed);
    }
    static fromWebContents(wc) {
      return wc.win;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isVisible() {
      return this.visible;
    }
    isMinimized() {
      return this.minimized;
    }
    isMaximized() {
      return this.maximized;
    }
    isFocused() {
      return this.focused;
    }
    show() {
      this.visible = true;
      this.emit("show");
    }
    hide() {
      this.visible = false;
      this.emit("hide");
    }
    minimize() {
      this.minimized = true;
      this.emit("minimize");
    }
    restore() {
      this.minimized = false;
      this.emit("restore");
    }
    maximize() {
      this.maximized = true;
    }
    focus() {
      this.focused = true;
      this.emit("focus");
    }
    moveTop() {}
    setBounds(b) {
      this.bounds = { ...b };
    }
    getBounds() {
      return this.bounds;
    }
    getNormalBounds() {
      return this.bounds;
    }
    setTitleBarOverlay() {}
    setBackgroundMaterial() {}
    setBackgroundColor() {}
    loadURL(url) {
      this.webContents.url = url;
      return Promise.resolve();
    }
    close() {
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit("closed");
    }
    destroy() {
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.webContents.emit("destroyed");
      this.emit("closed");
    }
  }

  const app = new EventEmitter();
  app.isPackaged = false;
  app.requestSingleInstanceLock = () => true;
  app.getVersion = () => "2.3.0-test";
  app.getPath = () => userDataDir;
  app.getAppPath = () => userDataDir;
  let protocolHandler;
  app.setAsDefaultProtocolClient = () => true;
  app.setLoginItemSettings = () => {};
  app.addRecentDocument = () => {};
  app.whenReady = () => Promise.resolve();
  app.quit = () => {
    app.emit("before-quit");
    app.emit("will-quit");
  };

  const getMain = () => windows.find((w) => w.opts.title === "Joty" && !w.isDestroyed());
  const getCapture = () => windows.find((w) => w.opts.title === "Joty capture" && !w.isDestroyed());

  const ipcMain = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    on() {},
    removeListener() {},
  };

  async function invokeMain(channel, ...args) {
    const win = getMain();
    const fn = handlers.get(channel);
    assert.ok(fn, `Missing IPC handler ${channel}`);
    return fn({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args);
  }

  const ipcRenderer = {
    invoke: (channel, ...args) => invokeMain(channel, ...args),
    on: (channel, listener) => ipcRendererEmitter.on(channel, listener),
    removeListener: (channel, listener) => ipcRendererEmitter.removeListener(channel, listener),
    listenerCount: (channel) => ipcRendererEmitter.listenerCount(channel),
  };

  const mockElectron = {
    app,
    BrowserWindow: FakeBrowserWindow,
    Menu: {
      setApplicationMenu: () => {},
      buildFromTemplate: (tmpl) => ({ tmpl, popup: () => {} }),
    },
    Tray: class FakeTray extends EventEmitter {
      setToolTip() {}
      setContextMenu() {}
    },
    ipcMain,
    ipcRenderer,
    contextBridge: {
      exposeInMainWorld: (_name, api) => {
        exposedApi = api;
      },
    },
    webUtils: { getPathForFile: () => "" },
    shell: { openExternal: async () => {}, showItemInFolder: () => {} },
    dialog: {
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showMessageBoxSync: () => 1,
    },
    globalShortcut: {
      register: () => true,
      isRegistered: () => false,
      unregister: () => {},
      unregisterAll: () => {},
    },
    nativeImage: {
      createFromPath: () => ({ isEmpty: () => true }),
      createEmpty: () => ({}),
      createFromBuffer: () => ({ isEmpty: () => false, getSize: () => ({ width: 1, height: 1 }) }),
    },
    protocol: {
      registerSchemesAsPrivileged: () => {},
      handle: (_, fn) => {
        protocolHandler = fn;
      },
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({
        id: 1,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1,
      }),
      getAllDisplays: () => [
        {
          id: 1,
          bounds: { x: 0, y: 0, width: 1920, height: 1080 },
          workArea: { x: 0, y: 0, width: 1920, height: 1040 },
          scaleFactor: 1,
        },
      ],
    },
    clipboard: { readText: () => "", writeText: () => {}, clear: () => {} },
    safeStorage: {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => b.toString("utf8"),
    },
    powerMonitor: new EventEmitter(),
    desktopCapturer: { getSources: async () => [] },
  };

  // Capture main.cjs startup timers (e.g. 5s sweepTempFiles) so node --test exits immediately.
  const bootTimers = [];
  const origSetTimeout = global.setTimeout;
  const origArgv = process.argv;
  const origLoad = Module._load;
  const origWindow = global.window;

  global.setTimeout = function (fn, delay, ...rest) {
    const handle = origSetTimeout.call(this, fn, delay, ...rest);
    if (delay === 5000) {
      handle.unref?.();
      bootTimers.push(handle);
    }
    return handle;
  };
  process.argv = ["electron.exe", ".", "--joty-version=2.3.0-test", "--joty-window=main", ...args];
  global.window = {
    location: { origin: "http://127.0.0.1:39173" },
    dispatchEvent: () => true,
  };
  Module._load = function (request) {
    if (request === "electron") return mockElectron;
    if (Object.hasOwn(overrides, request)) return overrides[request];
    return origLoad.apply(this, arguments);
  };

  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(ELECTRON_DIR)) delete require.cache[key];
  }
  require(path.join(ELECTRON_DIR, "main.cjs"));
  require(path.join(ELECTRON_DIR, "preload.cjs"));

  t.after(() => {
    app.emit("before-quit");
    app.emit("will-quit");
    for (const h of bootTimers) clearTimeout(h);
    global.setTimeout = origSetTimeout;
    Module._load = origLoad;
    process.argv = origArgv;
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(ELECTRON_DIR)) delete require.cache[key];
    }
  });

  return {
    api: exposedApi,
    loadApp: (pathname) => protocolHandler({ url: `app://joty${pathname}` }),
    app,
    getCapture,
    ipcRenderer,
    getMain,
    invokeMain,
    sentRaw,
    setHoldWatchIpc(flag) {
      holdWatchIpc = flag;
    },
    flushHeldWatchIpc() {
      const pending = heldWatchIpc.splice(0);
      for (const msg of pending) ipcRendererEmitter.emit(msg.channel, {}, msg.payload);
      return pending;
    },
  };
}

test("the built renderer serves assets directly and falls back to uncached HTML for routes", async (t) => {
  const previous = process.env.JOTY_USE_BUILT_RENDERER;
  process.env.JOTY_USE_BUILT_RENDERER = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.JOTY_USE_BUILT_RENDERER;
    else process.env.JOTY_USE_BUILT_RENDERER = previous;
  });
  const env = createMainAndPreloadHarness(t);
  const root = path.join(env.app.getAppPath(), "dist", "renderer");
  fs.mkdirSync(path.join(root, "assets"), { recursive: true });
  fs.writeFileSync(path.join(root, "index.html"), "shell");
  fs.writeFileSync(path.join(root, "assets", "editor.js"), "bundle");
  await waitFor(env.getMain);

  const stat = t.mock.method(fsp, "stat");
  const asset = await env.loadApp("/assets/editor.js");
  assert.equal(await asset.text(), "bundle");
  assert.match(asset.headers.get("Cache-Control"), /immutable/);
  assert.equal(stat.mock.callCount(), 0);
  for (const route of ["/", "/notes/abc", "/assets/"]) {
    const page = await env.loadApp(route);
    assert.equal(await page.text(), "shell");
    assert.equal(page.headers.get("Cache-Control"), "no-store");
    assert.ok(page.headers.get("Content-Security-Policy"));
  }
});

test("a signed-in launch warms the slip on load without waiting for the library", async (t) => {
  const env = createMainAndPreloadHarness(t, [], {
    "./auth.cjs": {
      AuthManager: class {
        initialize() {}
        onResume() {}
        cancelPendingSignIn() {}
        getState() {
          return { status: "signed-in", user: { id: "example-owner" } };
        }
      },
    },
  });
  const win = await waitFor(env.getMain);
  assert.equal(env.getCapture(), undefined);
  win.webContents.emit("did-finish-load");
  const slip = await waitFor(env.getCapture, 1100);
  assert.equal(slip.isVisible(), false);
  await env.invokeMain("joty:capture-listen", "example-owner");
  await env.invokeMain("joty:capture-show");
  slip.webContents.emit("did-finish-load");
  assert.equal(env.getCapture(), slip);
  assert.equal(slip.isVisible(), true);
  assert.equal(env.sentRaw.filter(({ channel }) => channel === "joty:capture-show").length, 1);
});

test("cancelling a cold capture before load restores background throttling", async (t) => {
  const env = createMainAndPreloadHarness(t);
  await waitFor(() => env.getMain());
  await env.invokeMain("joty:capture-show");
  const win = env.getCapture();
  assert.equal(win.webContents.throttled, false);
  win.emit("blur");
  win.webContents.emit("did-finish-load");
  assert.equal(win.isVisible(), false);
  assert.equal(win.webContents.throttled, true);
  await env.invokeMain("joty:capture-show");
  assert.equal(win.isVisible(), true);
  assert.equal(win.webContents.throttled, false);
});

test("a blur and a second clip during OCR leave the pending capture visible", async (t) => {
  let finishOcr;
  const env = createMainAndPreloadHarness(t, [], {
    "./screen-clip.cjs": { screenClip: async () => ({ png: Buffer.from("test") }) },
    "./ocr.cjs": {
      runOcr: () =>
        new Promise((resolve) => {
          finishOcr = resolve;
        }),
    },
  });
  await waitFor(env.getMain);
  await env.invokeMain("joty:capture-show");
  const win = env.getCapture();
  win.webContents.emit("did-finish-load");
  const clip = env.invokeMain("joty:screen-clip");
  await waitFor(() => finishOcr);
  await assert.rejects(env.invokeMain("joty:screen-clip"), /already in progress/);
  win.emit("blur");
  assert.equal(win.isVisible(), true);
  assert.equal(win.webContents.throttled, false);
  finishOcr("Example");
  assert.equal((await clip).text, "Example");
  win.emit("blur");
  assert.equal(win.isVisible(), false);
});

test("finishing a slow main load does not postpone an earlier capture warmup", async (t) => {
  const env = createMainAndPreloadHarness(t);
  const win = await waitFor(() => env.getMain());
  await env.invokeMain("joty:capture-listen", "example-owner");
  win.webContents.emit("did-finish-load");
  await waitFor(env.getCapture, 1100);
  assert.equal(env.getCapture().isVisible(), false);
});

test("login hides only the initial window and a user activation shows a recreated window", async (t) => {
  const env = createMainAndPreloadHarness(t, ["--launched-at-login"]);
  const win = await waitFor(env.getMain);
  win.emit("ready-to-show");
  assert.equal(win.isVisible(), false);
  win.destroy();
  env.app.emit("activate");
  const next = await waitFor(env.getMain);
  next.emit("ready-to-show");
  assert.equal(next.isVisible(), true);
});

test("quitting from the tray before first show preserves the maximized preference", async (t) => {
  const env = createMainAndPreloadHarness(t, ["--launched-at-login"]);
  const file = path.join(env.app.getPath("userData"), "joty-window.json");
  fs.writeFileSync(file, JSON.stringify({ width: 950, height: 650, maximized: true }));
  const win = await waitFor(env.getMain);
  win.emit("ready-to-show");
  assert.equal(win.isMaximized(), false);
  assert.equal(win.isVisible(), false);
  env.app.emit("before-quit");
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).maximized, true);
});

test("focus resumes paused file watches even if native restore and show report stale flags", async (t) => {
  const env = createMainAndPreloadHarness(t);
  const win = await waitFor(env.getMain);
  win.emit("ready-to-show");
  win.minimize();
  win.hide();
  const file = path.join(mkTmp(t, "joty-restore-"), "active.log");
  fs.writeFileSync(file, "start\n");
  await env.api.files.open(file);
  const events = [];
  const off = env.api.files.watch(file, (e) => events.push(e));
  t.after(off);
  fs.appendFileSync(file, "back\n");
  win.emit("restore");
  win.show();
  win.minimized = false;
  win.focus();
  await waitFor(() => events.length, 1200);
  assert.equal(events[0].text, "back\n");
});

test("public files API contract stays intact and preload multiplexes watch listeners", async (t) => {
  const dir = mkTmp(t, "joty-ipc-fanout-");
  const env = createMainAndPreloadHarness(t);
  await sleep(30);
  env.getMain().emit("ready-to-show");

  assert.deepEqual(Object.keys(env.api.files).sort(), [
    "onOpenRequest",
    "open",
    "openDropped",
    "pathForFile",
    "pick",
    "recent",
    "reveal",
    "watch",
    "write",
  ]);
  assert.equal(env.api.files.watch.length, 2, "files.watch keeps (path, callback) signature");
  assert.equal(env.ipcRenderer.listenerCount("joty:files-watch-event"), 0);

  const unsubs = [];
  const received = [];
  const files = [];
  for (let i = 0; i < 20; i++) {
    const f = path.join(dir, `sheet-${i}.log`);
    fs.writeFileSync(f, `start-${i}\n`, "utf8");
    files.push(f);
    await env.api.files.open(f);
    const evs = [];
    received.push(evs);
    unsubs.push(env.api.files.watch(f, (ev) => evs.push(ev)));
  }

  assert.equal(
    env.ipcRenderer.listenerCount("joty:files-watch-event"),
    1,
    "20 active watches share a single ipcRenderer listener",
  );

  fs.appendFileSync(files[13], "ping-13\n", "utf8");
  await waitFor(() => received[13].length >= 1);
  assert.equal(received[13][0].kind, "append");
  assert.equal(received[13][0].text, "ping-13\n");
  for (let i = 0; i < 20; i++) {
    if (i !== 13) assert.equal(received[i].length, 0);
  }

  // Unsubscribing twice is idempotent; removing all detaches the shared listener.
  unsubs[0]();
  unsubs[0]();
  for (let i = 1; i < 20; i++) unsubs[i]();
  assert.equal(env.ipcRenderer.listenerCount("joty:files-watch-event"), 0);
});

test("opening a watched file while hidden leaves its outstanding append for the renderer", async (t) => {
  const dir = mkTmp(t, "joty-ipc-reopen-");
  const env = createMainAndPreloadHarness(t);
  await waitFor(() => env.getMain());
  const win = env.getMain();
  win.emit("ready-to-show");
  const file = path.join(dir, "reopen.log");
  fs.writeFileSync(file, "first\n");
  await env.api.files.open(file);
  const events = [];
  const off = env.api.files.watch(file, (event) => events.push(event));
  t.after(off);
  win.hide();
  fs.appendFileSync(file, "second\n");
  assert.equal((await env.api.files.open(file)).text, "first\nsecond\n");
  win.show();
  await waitFor(() => events.length);
  assert.equal(events[0].kind, "append");
  assert.equal(events[0].text, "second\n");
});

test("settling preserves delivered updates and reconciles missed IPC, eviction and removal", async (t) => {
  const dir = mkTmp(t, "joty-ipc-reopen-");
  const env = createMainAndPreloadHarness(t);
  await sleep(30);
  env.getMain().emit("ready-to-show");

  const f1 = path.join(dir, "follow.log");
  fs.writeFileSync(f1, "line1\n", "utf8");
  const opened = await env.api.files.open(f1);
  assert.equal(opened.text, "line1\n");

  // 1. In-flight IPC drop via preload: main emits append "line2\n" while IPC is held;
  //    renderer settles before receiving it -> preload sends ackSeq=0 -> reopen cleanly delivers "line2\n".
  const ev1 = [];
  const off1 = env.api.files.watch(f1, (e) => ev1.push(e));
  await sleep(50);
  env.sentRaw.length = 0;
  env.setHoldWatchIpc(true);
  fs.appendFileSync(f1, "line2\n", "utf8");
  await waitFor(() => env.sentRaw.some((m) => m.channel === "joty:files-watch-event"));
  off1(); // Unwatch BEFORE the in-flight IPC event reaches preload!
  env.setHoldWatchIpc(false);
  env.flushHeldWatchIpc(); // Arrives after unwatch -> ignored by preload.
  assert.equal(ev1.length, 0, "dropped in-flight IPC did not reach unwatched callback");

  const ev2 = [];
  const tReopen1 = Date.now();
  const off2 = env.api.files.watch(f1, (e) => ev2.push({ ...e, elapsed: Date.now() - tReopen1 }));
  await waitFor(() => ev2.length >= 1, 1000);
  assert.equal(ev2[0].kind, "append", "exact baseline rewind delivers missed line as append");
  assert.equal(ev2[0].text, "line2\n");
  assert.ok(ev2[0].elapsed < 400, "reopen reconciled immediately");

  // 2. Normal acked settle: renderer received line2, settles -> append line3 while settled -> reopen delivers ONLY line3.
  off2();
  fs.appendFileSync(f1, "line3\n", "utf8");
  const ev3 = [];
  const off3 = env.api.files.watch(f1, (e) => ev3.push(e));
  await waitFor(() => ev3.length >= 1, 1000);
  assert.equal(ev3.length, 1);
  assert.equal(ev3[0].kind, "append");
  assert.equal(ev3[0].text, "line3\n");

  // 3. Direct joty:files-unwatch WITHOUT ackSeq after an event forces safe idempotent replace on reopen.
  env.sentRaw.length = 0;
  fs.appendFileSync(f1, "line4\n", "utf8");
  await waitFor(() => ev3.length >= 2, 1000);
  const directWatchId = env.sentRaw.find((m) => m.channel === "joty:files-watch-event").payload
    .watchId;
  await env.invokeMain("joty:files-unwatch", directWatchId); // no ackSeq!
  off3(); // cleanup local preload map entry

  const ev4 = [];
  const off4 = env.api.files.watch(f1, (e) => ev4.push(e));
  await waitFor(() => ev4.length >= 1, 1000);
  assert.equal(ev4[0].kind, "replace");
  assert.equal(ev4[0].text, "line1\nline2\nline3\nline4\n");
  off4();

  // 4. LRU >100 eviction while settled: opening 105 other files evicts f1 from lastBaselines;
  //    appends while settled are reconciled immediately via replace on reopen (never silently swallowed).
  for (let i = 0; i < 105; i++) {
    const other = path.join(dir, `other-${i}.txt`);
    fs.writeFileSync(other, `file ${i}\n`, "utf8");
    await env.api.files.open(other);
  }
  fs.appendFileSync(f1, "after-eviction\n", "utf8");
  const ev5 = [];
  const off5 = env.api.files.watch(f1, (e) => ev5.push(e));
  await waitFor(() => ev5.length >= 1, 1000);
  assert.equal(ev5[0].kind, "replace");
  assert.equal(ev5[0].text, "line1\nline2\nline3\nline4\nafter-eviction\n");

  // Subsequent live append after eviction recovery returns to fast append.
  fs.appendFileSync(f1, "live-after-eviction\n", "utf8");
  await waitFor(() => ev5.length >= 2, 1000);
  assert.equal(ev5[1].kind, "append");
  assert.equal(ev5[1].text, "live-after-eviction\n");

  // 5. A delivered removal stays quiet until the file reappears.
  fs.rmSync(f1);
  await waitFor(() => ev5.length >= 3, 1500);
  assert.equal(ev5[2].kind, "removed");
  off5();

  const ev6 = [];
  const off6 = env.api.files.watch(f1, (e) => ev6.push(e));
  await sleep(250);
  assert.equal(ev6.length, 0, "no duplicate removed event after settle/reopen");
  fs.writeFileSync(f1, "reborn\n", "utf8");
  await waitFor(() => ev6.length >= 1, 1500);
  assert.equal(ev6[0].kind, "replace");
  assert.equal(ev6[0].text, "reborn\n");
  off6();
});

test("joty:files-write suppresses self-echo even under rename delay and resumes on write failure", async (t) => {
  const dir = mkTmp(t, "joty-ipc-write-");
  const env = createMainAndPreloadHarness(t);
  await sleep(30);
  env.getMain().emit("ready-to-show");

  const file = path.join(dir, "own-save.txt");
  fs.writeFileSync(file, "initial\n", "utf8");
  await env.api.files.open(file);

  const events = [];
  const off = env.api.files.watch(file, (e) => events.push(e));
  t.after(() => off());
  await sleep(50);

  // Inject an 80ms delay right after fsp.rename (before writeTextFile resolves and main rebases).
  const origRename = fsp.rename;
  let delayed = false;
  fsp.rename = async function (src, dst) {
    await origRename.call(this, src, dst);
    if (!delayed && path.resolve(String(dst)).toLowerCase() === path.resolve(file).toLowerCase()) {
      delayed = true;
      await sleep(180);
    }
  };
  t.after(() => {
    fsp.rename = origRename;
  });

  await env.api.files.write(file, "saved by joty\n", { encoding: "UTF-8", eol: "LF" });
  fsp.rename = origRename;
  await sleep(250);
  assert.equal(events.length, 0, "own save must not echo back even when rename return lags");

  // External append after our save still arrives normally.
  fs.appendFileSync(file, "external-after-save\n", "utf8");
  await waitFor(() => events.length >= 1, 1500);
  assert.equal(events[0].kind, "append");
  assert.equal(events[0].text, "external-after-save\n");

  // Failed write (invalid Windows-1252 char) must still release the write gate cleanly.
  await assert.rejects(
    env.api.files.write(file, "emoji 👋\n", { encoding: "Windows-1252", eol: "LF" }),
    /cannot hold/,
  );
  fs.appendFileSync(file, "after-failed-save\n", "utf8");
  await waitFor(() => events.length >= 2, 1500);
  assert.equal(events[1].kind, "append");
  assert.equal(events[1].text, "after-failed-save\n");

  // External change occurring while a failing write holds the write gate is reconciled on endWrite(false).
  let failOnce = false;
  fsp.rename = async function (src, dst) {
    if (!failOnce && path.resolve(String(dst)).toLowerCase() === path.resolve(file).toLowerCase()) {
      failOnce = true;
      fs.appendFileSync(file, "during-failed-write\n", "utf8");
      await sleep(30);
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    }
    return origRename.call(this, src, dst);
  };
  await assert.rejects(
    env.api.files.write(file, "never-landed\n", { encoding: "UTF-8", eol: "LF" }),
    /disk full/,
  );
  fsp.rename = origRename;
  await waitFor(() => events.length >= 3, 1500);
  assert.equal(events[2].kind, "append");
  assert.equal(events[2].text, "during-failed-write\n");
});

test("more than 16 unacknowledged events force a full replacement on reopen", async (t) => {
  const dir = mkTmp(t, "joty-ipc-ring-");
  const env = createMainAndPreloadHarness(t);
  await sleep(30);
  env.getMain().emit("ready-to-show");

  const file = path.join(dir, "burst.log");
  fs.writeFileSync(file, "line-0\n", "utf8");
  await env.api.files.open(file);

  const ev1 = [];
  const off1 = env.api.files.watch(file, (e) => ev1.push(e));
  await sleep(50);

  // Hold all main->renderer watch events while generating >16 distinct watch events.
  env.sentRaw.length = 0;
  env.setHoldWatchIpc(true);
  for (let i = 1; i <= 18; i++) {
    fs.appendFileSync(file, `line-${i}\n`, "utf8");
    const targetCount = i;
    await waitFor(
      () => env.sentRaw.filter((m) => m.channel === "joty:files-watch-event").length >= targetCount,
      3000,
    );
  }
  off1(); // ackSeq=0 fell out of the 16-entry baseline ring!
  env.setHoldWatchIpc(false);
  env.flushHeldWatchIpc();
  assert.equal(ev1.length, 0);

  const ev2 = [];
  const off2 = env.api.files.watch(file, (e) => ev2.push(e));
  t.after(() => off2());
  await waitFor(() => ev2.length >= 1, 1500);
  assert.equal(ev2[0].kind, "replace");
  assert.ok(ev2[0].text.startsWith("line-0\nline-1\n"));
  assert.ok(ev2[0].text.endsWith("line-18\n"));
});
