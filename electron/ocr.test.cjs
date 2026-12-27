const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const windows = { skip: process.platform !== "win32" };

async function setup(t) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "joty-ocr-test-"));
  const image = path.join(tmpDir, "joty-ocr-fixed.png");
  t.after(async () => {
    delete require.cache[require.resolve("./ocr.cjs")];
    await fsp.rm(image, { force: true });
    await fsp.rmdir(tmpDir);
  });
  t.mock.method(crypto, "randomUUID", () => "fixed");
  const exec = t.mock.method(childProcess, "execFile", (_exe, _args, _options, done) =>
    done(null, '{"lines":["one","two"]}'),
  );
  const { runOcr } = require("./ocr.cjs");
  const warnings = [];
  const log = { warn: (...parts) => warnings.push(parts.join(" ")) };
  const run = () => runOcr(Buffer.from("synthetic"), { scriptPath: "mock.ps1", tmpDir, log });
  return { run, image, tmpDir, warnings, exec };
}

test("OCR leaves a colliding file untouched and accepts the next image", windows, async (t) => {
  const { run, image, warnings, exec } = await setup(t);
  await fsp.writeFile(image, "unrelated", { flag: "wx" });
  assert.equal(await run(), "");
  assert.equal(await fsp.readFile(image, "utf8"), "unrelated");
  assert.equal(exec.mock.callCount(), 0);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes(image));
  await fsp.unlink(image);
  assert.equal(await run(), "one\ntwo");
  assert.equal(exec.mock.callCount(), 1);
});

test("OCR removes an incomplete image after a failed write", windows, async (t) => {
  const { run, tmpDir, exec, warnings } = await setup(t);
  const open = fsp.open;
  t.mock.method(fsp, "open", async (...args) => {
    const file = await open(...args);
    t.mock.method(file, "writeFile", async () => {
      await file.write("partial");
      throw new Error("disk full " + tmpDir);
    });
    return file;
  });
  assert.equal(await run(), "");
  assert.equal(exec.mock.callCount(), 0);
  assert.deepEqual(await fsp.readdir(tmpDir), []);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes(tmpDir));
});

test(
  "OCR retries a temporary sharing violation without running recognition twice",
  windows,
  async (t) => {
    const { run, tmpDir, exec, warnings } = await setup(t);
    const unlink = fsp.unlink;
    let attempts = 0;
    t.mock.method(fsp, "unlink", async (file) => {
      if (++attempts === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      await unlink(file);
    });
    assert.equal(await run(), "one\ntwo");
    assert.equal(attempts, 2);
    assert.equal(exec.mock.callCount(), 1);
    assert.deepEqual(await fsp.readdir(tmpDir), []);
    assert.deepEqual(warnings, []);
  },
);
