// Local OCR through Windows' built-in engine (ocr-win.ps1 in Windows
// PowerShell 5.1). The image goes to a temp file that is removed right
// after; recognized text is never logged. Resolves "" when OCR is
// unavailable (no language pack, policy, not Windows).
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const { randomUUID } = require("node:crypto");
const { redactSecrets } = require("./redact.cjs");

const TIMEOUT_MS = 45000;
let queue = Promise.resolve();

function windowsPowerShell() {
  return path.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

// An OCR process killed on timeout can briefly retain the image handle.
async function removeImage(image, log) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.unlink(image);
      return;
    } catch (error) {
      if (error.code === "ENOENT") return;
      if (attempt >= 4 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) {
        log?.warn("[ocr] could not remove the temporary image");
        return;
      }
      await delay(25 * (attempt + 1));
    }
  }
}

async function recognize(png, { scriptPath, tmpDir = os.tmpdir(), log }) {
  if (process.platform !== "win32") return "";
  const image = path.join(tmpDir, `joty-ocr-${randomUUID()}.png`);
  if (!(png instanceof Uint8Array) || !png.length) {
    log?.warn("[ocr] invalid image");
    return "";
  }
  let file;
  let ready = false;
  try {
    // Only an exclusive open gives us a file to clean up. A failed
    // write can still leave part of a screenshot on disk.
    file = await fsp.open(image, "wx", 0o600);
    try {
      await file.writeFile(png);
    } finally {
      await file.close();
    }
    ready = true;
    const stdout = await new Promise((resolve, reject) => {
      execFile(
        windowsPowerShell(),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-STA",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-ImagePath",
          image,
        ],
        { windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
        (error, out, err) => {
          // stderr can quote what was recognized: redacted whole before it is
          // shortened, so the cut cannot leave half a secret the detector misses.
          if (error)
            reject(
              new Error(
                redactSecrets(String(err || error.message).trim(), { scan: 16 * 1024, max: 300 }),
              ),
            );
          else resolve(out);
        },
      );
    });
    let value;
    try {
      value = JSON.parse(stdout.replace(/^\uFEFF/, ""));
    } catch {
      // V8's message quotes the input, which is recognized text.
      throw new Error("the OCR script returned unreadable output");
    }
    const lines = Array.isArray(value.lines) ? value.lines : value.lines ? [value.lines] : [];
    return lines.map(String).join("\n") || String(value.text ?? "");
  } catch (error) {
    log?.warn("[ocr] unavailable:", ready ? error.message : "could not write the temporary image");
    return "";
  } finally {
    if (file) await removeImage(image, log);
  }
}

/** OCR one PNG at a time (each run starts a PowerShell process). */
function runOcr(png, options) {
  const next = queue.then(() => recognize(png, options));
  queue = next.catch(() => {});
  return next;
}

module.exports = { runOcr };
