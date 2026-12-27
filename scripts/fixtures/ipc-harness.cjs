// Minimal headless main/preload IPC harness shared by
// electron/admission-ipc.test.cjs and electron/file-watch-ipc.test.cjs.
// Uses isolated mocks and os.tmpdir() profiles only.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");

const ELECTRON_DIR = path.resolve(__dirname, "../../electron");

function createMainPreloadHarness(
  t,
  {
    args = [],
    overrides = {},
    encryptionAvailable = false,
    userDataPrefix = "joty-ipc-userdata-",
    loadPreload = false,
    onSend = null,
  } = {},
) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), userDataPrefix));
  const handlers = new Map();
  const windows = [];
  const mainEmitter = new EventEmitter();
  const captureEmitter = new EventEmitter();
  const sentRaw = [];
  const mainSent = [];
  let protocolHandler;
  let exposedApi = null;

  class FakeWebContents extends EventEmitter {
    constructor(win, isCapture) {
      super();
      this.win = win;
      this.isCapture = isCapture;
      this.emitter = isCapture ? captureEmitter : mainEmitter;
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
      if (!this.isCapture) mainSent.push({ channel, payload });
      if (onSend && onSend(channel, payload, { isCapture: this.isCapture }) === false) return;
      this.emitter.emit(channel, {}, payload);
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
      this.webContents = new FakeWebContents(this, opts.title === "Joty capture");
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
  app.getVersion = () => "2.3.1-test";
  app.getPath = () => userDataDir;
  app.getAppPath = () => userDataDir;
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

  async function invokeFrom(win, channel, ...invokeArgs) {
    const fn = handlers.get(channel);
    assert.ok(fn, `Missing IPC handler ${channel}`);
    return fn({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...invokeArgs);
  }

  const invokeMain = (channel, ...invokeArgs) => invokeFrom(getMain(), channel, ...invokeArgs);

  function makeIpcRenderer(kind) {
    const emitter = kind === "capture" ? captureEmitter : mainEmitter;
    const winFor = () => (kind === "capture" ? getCapture() : getMain());
    return {
      invoke: (channel, ...invokeArgs) => invokeFrom(winFor(), channel, ...invokeArgs),
      on: (channel, listener) => emitter.on(channel, listener),
      removeListener: (channel, listener) => emitter.removeListener(channel, listener),
      listenerCount: (channel) => emitter.listenerCount(channel),
    };
  }

  const mainIpcRenderer = makeIpcRenderer("main");
  const captureIpcRenderer = makeIpcRenderer("capture");

  const display = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    scaleFactor: 1,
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
    ipcMain: {
      handle: (channel, fn) => handlers.set(channel, fn),
      on() {},
      removeListener() {},
    },
    ipcRenderer: mainIpcRenderer,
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
      createFromBuffer: () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 10, height: 10 }),
      }),
    },
    protocol: {
      registerSchemesAsPrivileged: () => {},
      handle: (_, fn) => {
        protocolHandler = fn;
      },
    },
    screen: {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => display,
      getAllDisplays: () => [display],
    },
    clipboard: { readText: () => "", writeText: () => {}, clear: () => {} },
    safeStorage: {
      isEncryptionAvailable: () => encryptionAvailable,
      encryptString: (text) => Buffer.from(`enc:${text}`),
      decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
    },
    powerMonitor: new EventEmitter(),
    desktopCapturer: { getSources: async () => [] },
  };

  // Track timers (and unref 5s startup timers) so node --test exits immediately.
  const timers = [];
  const origSetTimeout = global.setTimeout;
  const origArgv = process.argv;
  const origLoad = Module._load;
  const origWindow = global.window;

  global.setTimeout = function (fn, delay, ...rest) {
    const handle = origSetTimeout.call(this, fn, delay, ...rest);
    if (delay === 5000) handle.unref?.();
    timers.push(handle);
    return handle;
  };

  const argvFor = (kind) => [
    "electron.exe",
    ".",
    "--joty-version=2.3.1-test",
    `--joty-window=${kind}`,
    ...args,
  ];

  process.argv = argvFor("main");
  Module._load = function (request) {
    if (request === "electron") return mockElectron;
    if (Object.hasOwn(overrides, request)) return overrides[request];
    return origLoad.apply(this, arguments);
  };

  t.after(() => {
    app.emit("before-quit");
    app.emit("will-quit");
    for (const h of timers) clearTimeout(h);
    global.setTimeout = origSetTimeout;
    Module._load = origLoad;
    process.argv = origArgv;
    if (origWindow === undefined) delete global.window;
    else global.window = origWindow;
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(ELECTRON_DIR)) delete require.cache[key];
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });

  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(ELECTRON_DIR)) delete require.cache[key];
  }
  require(path.join(ELECTRON_DIR, "main.cjs"));

  function loadPreloadFor(kind = "main") {
    mockElectron.ipcRenderer = kind === "capture" ? captureIpcRenderer : mainIpcRenderer;
    exposedApi = null;
    process.argv = argvFor(kind);
    global.window = {
      location: { origin: "http://127.0.0.1:39173" },
      dispatchEvent: () => true,
    };
    delete require.cache[path.join(ELECTRON_DIR, "preload.cjs")];
    require(path.join(ELECTRON_DIR, "preload.cjs"));
    return exposedApi;
  }

  const api = loadPreload ? loadPreloadFor("main") : null;

  return {
    api,
    app,
    getMain,
    getCapture,
    ipcRenderer: mainIpcRenderer,
    invokeFrom,
    invokeMain,
    loadPreloadFor,
    loadApp: (pathname) => protocolHandler({ url: `app://joty${pathname}` }),
    sentRaw,
    mainSent,
    emitToMain: (channel, payload) => mainEmitter.emit(channel, {}, payload),
  };
}

module.exports = { createMainPreloadHarness };
