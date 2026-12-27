// Text files on disk for file sheets: encoding and line-ending detection,
// bounded reads of huge files, and atomic writes that keep the original
// encoding (BOM included). Pure Node — no Electron — so it is unit-tested.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const { createHash, hash: oneShotHash, randomUUID } = require("node:crypto");
const { isUtf8: isUtf8Bytes } = require("node:buffer");

/** Files larger than this open read-only, showing only their end. */
const LARGE_FILE_BYTES = 50 * 1024 * 1024;
/** How much of the end of a large file is loaded. */
const TAIL_BYTES = 5 * 1024 * 1024;
/** Bytes compared to tell an append from a rewrite. */
const PROBE_BYTES = 4096;
/** Bytes inspected for NULs to reject binary files. */
const BINARY_SNIFF_BYTES = 64 * 1024;
/** Bounded retries when a file shrinks or is rewritten concurrently during read. */
const MAX_READ_ATTEMPTS = 3;
const DEFAULT_EOL = process.platform === "win32" ? "CRLF" : "LF";
const EMPTY_BUFFER = Buffer.alloc(0);

const BOMS = {
  "UTF-8 BOM": Buffer.from([0xef, 0xbb, 0xbf]),
  "UTF-16 LE": Buffer.from([0xff, 0xfe]),
  "UTF-16 BE": Buffer.from([0xfe, 0xff]),
};
const DECODER_LABEL = {
  "UTF-8": "utf-8",
  "UTF-8 BOM": "utf-8",
  "UTF-16 LE": "utf-16le",
  "UTF-16 BE": "utf-16be",
  "Windows-1252": "windows-1252",
};
const ALIASES = new Map(
  Object.entries({
    "utf-8": "UTF-8",
    utf8: "UTF-8",
    "utf-8-bom": "UTF-8 BOM",
    "utf-8 bom": "UTF-8 BOM",
    "utf8-bom": "UTF-8 BOM",
    utf8bom: "UTF-8 BOM",
    "utf-8-sig": "UTF-8 BOM",
    "utf-16 le": "UTF-16 LE",
    "utf-16le": "UTF-16 LE",
    utf16le: "UTF-16 LE",
    "utf-16": "UTF-16 LE",
    "utf-16 be": "UTF-16 BE",
    "utf-16be": "UTF-16 BE",
    utf16be: "UTF-16 BE",
    "windows-1252": "Windows-1252",
    cp1252: "Windows-1252",
    ansi: "Windows-1252",
  }),
);
const DECODERS = Object.create(null);

/** Canonical encoding label ("UTF-8", "UTF-8 BOM", "UTF-16 LE", "UTF-16 BE", "Windows-1252"). */
function normalizeEncoding(label) {
  if (typeof label !== "string") throw new Error("Unknown encoding.");
  const trimmed = label.trim();
  if (DECODER_LABEL[trimmed]) return trimmed;
  const alias = ALIASES.get(trimmed.toLowerCase());
  if (!alias) throw new Error(`Joty cannot write ${trimmed} files.`);
  return alias;
}

/** Detect an explicit BOM from leading bytes, or null when none is present. */
function detectBom(head) {
  if (head.length < 2) return null;
  if (head[0] === 0xff && head[1] === 0xfe) return "UTF-16 LE";
  if (head[0] === 0xfe && head[1] === 0xff) return "UTF-16 BE";
  if (head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    return "UTF-8 BOM";
  }
  return null;
}

/**
 * The encoding of a file from its first bytes and the bytes to validate as
 * UTF-8. `cut` says the sample stops mid-file, so a character split at its
 * end is not evidence against UTF-8; at the real end of a file it is.
 */
function detectEncoding(head, sample = head, { cut = false } = {}) {
  return (
    detectBom(head) ??
    (isUtf8Bytes(cut ? trimPartialUtf8(sample) : sample) ? "UTF-8" : "Windows-1252")
  );
}

/** Length (0..3) of a valid incomplete UTF-8 sequence at the end of `bytes`. */
function incompleteUtf8TailLength(bytes) {
  const len = bytes.length;
  for (let i = 1; i <= 3 && len - i >= 0; i++) {
    const b = bytes[len - i];
    if ((b & 0xc0) === 0x80) continue; // continuation byte
    if (b < 0xc2 || b > 0xf4) return 0;
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
    if (need <= i) return 0;
    if (i >= 2) {
      const b1 = bytes[len - i + 1];
      if (b === 0xe0 && b1 < 0xa0) return 0;
      if (b === 0xed && b1 > 0x9f) return 0;
      if (b === 0xf0 && b1 < 0x90) return 0;
      if (b === 0xf4 && b1 > 0x8f) return 0;
    }
    return i;
  }
  return 0;
}

/**
 * Length (0..3) of an incomplete trailing character in `bytes` for `encoding`.
 * For UTF-16, assumes `bytes` starts on a 2-byte code-unit boundary.
 */
function incompleteTailLength(bytes, encoding) {
  const len = bytes.length;
  if (len === 0) return 0;
  if (encoding === "UTF-16 LE" || encoding === "UTF-16 BE") {
    const rem = len & 1;
    const evenLen = len - rem;
    if (evenLen >= 2) {
      const highByte = bytes[evenLen - (encoding === "UTF-16 LE" ? 1 : 2)];
      if (highByte >= 0xd8 && highByte <= 0xdb) return 2 + rem;
    }
    return rem;
  }
  if (encoding === "UTF-8" || encoding === "UTF-8 BOM") {
    return incompleteUtf8TailLength(bytes);
  }
  return 0;
}

/** Drop an incomplete UTF-8 sequence at the end of a sample cut mid-character. */
function trimPartialUtf8(bytes) {
  const tail = incompleteUtf8TailLength(bytes);
  return tail ? bytes.subarray(0, bytes.length - tail) : bytes;
}

/** Leading continuation bytes at `raw[lead..]` proven to finish a UTF-8 char in `raw[0..lead)`. */
function utf8SplitLeadBytes(raw, lead) {
  for (let back = 1; back <= lead; back++) {
    const b = raw[lead - back];
    if ((b & 0xc0) === 0x80) continue;
    const seqLen = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    const rem = seqLen - back;
    if (rem > 0 && lead + rem <= raw.length && isUtf8Bytes(raw.subarray(lead - back, lead + rem))) {
      return rem;
    }
    break;
  }
  return 0;
}

function bomLength(encoding) {
  return BOMS[encoding]?.length ?? 0;
}

function decode(bytes, encoding) {
  const label = DECODER_LABEL[encoding];
  // Windows-1252 has no BOM; Node 22 drops a leading 0xFF when ignoreBOM:true.
  const decoder = (DECODERS[label] ??= new TextDecoder(label, {
    ignoreBOM: label !== "windows-1252",
  }));
  return decoder.decode(bytes);
}

/** NUL bytes outside UTF-16 mean a binary file (images, archives, executables). */
function looksBinary(sample, encoding) {
  if (encoding === "UTF-16 LE" || encoding === "UTF-16 BE") return false;
  return sample.includes(0);
}

/** The predominant line ending; files without one get the platform's. */
function detectEol(text) {
  const firstCr = text.indexOf("\r");
  const firstLf = text.indexOf("\n");
  if (firstCr === -1) return firstLf === -1 ? DEFAULT_EOL : "LF";
  if (firstLf === -1) return "CR";
  let crlf = 0;
  let cr = 0;
  for (let pos = firstCr; pos !== -1; pos = text.indexOf("\r", pos + 1)) {
    if (text.charCodeAt(pos + 1) === 10) crlf++;
    else cr++;
  }
  let totalLf = 0;
  for (let pos = firstLf; pos !== -1; pos = text.indexOf("\n", pos + 1)) totalLf++;
  const lf = totalLf - crlf;
  if (crlf >= lf && crlf >= cr) return "CRLF";
  return lf >= cr ? "LF" : "CR";
}

const EOL_TEXT = { LF: "\n", CRLF: "\r\n", CR: "\r" };
const normalizeNewlines = (text) => (text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text);

function checkEol(eol) {
  if (!Object.hasOwn(EOL_TEXT, eol)) throw new Error("Unknown line ending.");
  return eol;
}

// Windows-1252 has no Node encoder; map the 32 bytes in 0x80..0x9F from WHATWG
// (0x00..0x7F and 0xA0..0xFF map 1:1 to their Unicode code points).
let cp1252High = null;
function encodeCp1252(text) {
  if (!cp1252High) {
    const raw = Buffer.alloc(32);
    for (let i = 0; i < 32; i++) raw[i] = 0x80 + i;
    const chars = new TextDecoder("windows-1252", { ignoreBOM: false }).decode(raw);
    cp1252High = new Map();
    for (let i = 0; i < 32; i++) cp1252High.set(chars.charCodeAt(i), 0x80 + i);
  }
  const out = Buffer.allocUnsafeSlow(text.length);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) out[i] = code;
    else {
      const b = cp1252High.get(code);
      if (b === undefined) {
        const ch = String.fromCodePoint(text.codePointAt(i));
        throw new Error(
          `This file is Windows-1252 and cannot hold “${ch}”. Write it as UTF-8 instead.`,
        );
      }
      out[i] = b;
    }
  }
  return out;
}

/** Text → bytes in the given encoding (BOM included) and line ending. */
function encodeText(text, encoding, eol) {
  const label = normalizeEncoding(encoding);
  const validEol = checkEol(eol);
  let body = normalizeNewlines(text);
  if (validEol !== "LF" && body.includes("\n")) body = body.replaceAll("\n", EOL_TEXT[validEol]);
  if (label === "Windows-1252") return encodeCp1252(body);
  const bom = BOMS[label];
  if (!bom) return Buffer.from(body, "utf8");
  const isUtf16 = label !== "UTF-8 BOM";
  const out = Buffer.allocUnsafeSlow(
    bom.length + (isUtf16 ? body.length * 2 : Buffer.byteLength(body, "utf8")),
  );
  bom.copy(out, 0);
  out.write(body, bom.length, isUtf16 ? "utf16le" : "utf8");
  if (label === "UTF-16 BE") out.subarray(bom.length).swap16();
  return out;
}

const probeHash =
  typeof oneShotHash === "function"
    ? (bytes) => oneShotHash("sha256", bytes, "hex")
    : (bytes) => createHash("sha256").update(bytes).digest("hex");
const EMPTY_PROBE = probeHash(EMPTY_BUFFER);

async function readRangeInfo(handle, start, length) {
  if (length <= 0) return { buffer: EMPTY_BUFFER, reads: 0 };
  // Dedicated non-pooled buffer so uninitialized memory or shared slabs never escape via `.buffer`.
  const unsafe = length > 4096;
  const buffer = unsafe ? Buffer.allocUnsafeSlow(length) : Buffer.alloc(length);
  let read = 0;
  let reads = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, start + read);
    reads++;
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  if (read === 0) return { buffer: EMPTY_BUFFER, reads };
  if (read === length || !unsafe) {
    return { buffer: read === length ? buffer : buffer.subarray(0, read), reads };
  }
  const exact = Buffer.allocUnsafeSlow(read);
  buffer.copy(exact, 0, 0, read);
  return { buffer: exact, reads };
}

const readRange = async (handle, start, length) =>
  (await readRangeInfo(handle, start, length)).buffer;

/** Next aligned ASCII byte in a 1-byte or UTF-16 LE/BE buffer. */
function indexOfAscii(buf, byteVal, step, be, from = 0) {
  if (step === 1) return buf.indexOf(byteVal, from);
  const lo = be ? 1 : 0;
  const hiDelta = be ? -1 : 1;
  for (let pos = buf.indexOf(byteVal, from + lo); pos !== -1; pos = buf.indexOf(byteVal, pos + 1)) {
    if ((pos & 1) === lo && pos + hiDelta < buf.length && buf[pos + hiDelta] === 0) return pos - lo;
  }
  return -1;
}

/** Where a tail read may start: on a character and, if possible, a line boundary. */
function tailStart(bytes, encoding) {
  if (encoding === "UTF-16 LE" || encoding === "UTF-16 BE") {
    // Caller aligned the read to an even offset; skip to after the next newline.
    const window = bytes.subarray(0, Math.min(bytes.length, 64 * 1024) & ~1);
    const nl = indexOfAscii(window, 0x0a, 2, encoding === "UTF-16 BE");
    return nl >= 0 ? nl + 2 : 0;
  }
  const nl = bytes.subarray(0, 64 * 1024).indexOf(0x0a);
  if (nl >= 0) return nl + 1;
  // No newline nearby: at least do not start inside a UTF-8 sequence.
  let start = 0;
  if (encoding === "UTF-8" || encoding === "UTF-8 BOM") {
    while (start < bytes.length && start < 3 && (bytes[start] & 0xc0) === 0x80) start++;
  }
  return start;
}

// A non-streaming open may end between bytes of one character. On the next
// append the follower must replace that partial character in the displayed text.
function partialCharacter(bytes, encoding) {
  if (encoding === "Windows-1252") {
    const tail = incompleteUtf8TailLength(bytes);
    // A split UTF-8 sequence without a BOM initially looks like Windows-1252.
    return tail > 0 && isUtf8Bytes(bytes.subarray(0, bytes.length - tail));
  }
  return incompleteTailLength(bytes, encoding) > 0;
}

/** Whether decoded `bytes` ends in a trailing CR (`\r`). */
function endsWithCr(bytes, encoding) {
  const len = bytes.length;
  if (encoding === "UTF-16 LE" || encoding === "UTF-16 BE") {
    const lo = encoding === "UTF-16 BE" ? 1 : 2;
    return len >= 2 && (len & 1) === 0 && bytes[len - lo] === 0x0d && bytes[len - (3 - lo)] === 0;
  }
  return len > 0 && bytes[len - 1] === 0x0d;
}

/**
 * Detect majority EOL and normalize CRLF/CR to LF in-place before decoding.
 * Mutates `bytes`; callers must hash probes and inspect `pendingCr` first.
 */
function detectEolAndNormalize(bytes, encoding) {
  const utf16 = encoding === "UTF-16 LE" || encoding === "UTF-16 BE";
  const step = utf16 ? 2 : 1;
  const be = encoding === "UTF-16 BE";
  const lo = be ? 1 : 0;
  const hi = 1 - lo;
  const scanLen = utf16 ? bytes.length & ~1 : bytes.length;
  const scan = scanLen === bytes.length ? bytes : bytes.subarray(0, scanLen);

  const firstCr = indexOfAscii(scan, 0x0d, step, be);
  if (firstCr === -1) {
    return { bytes, eol: indexOfAscii(scan, 0x0a, step, be) !== -1 ? "LF" : DEFAULT_EOL };
  }
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  let nl = indexOfAscii(scan, 0x0a, step, be);
  for (; nl !== -1 && nl < firstCr; nl = indexOfAscii(scan, 0x0a, step, be, nl + step)) lf++;
  let w = firstCr;
  let r = firstCr;
  for (; nl !== -1; r = nl + step, nl = indexOfAscii(scan, 0x0a, step, be, r)) {
    const prev = nl - step;
    const isCrlf = prev >= r && scan[prev + lo] === 0x0d && (!utf16 || scan[prev + hi] === 0);
    const segEnd = isCrlf ? prev : nl + step;
    if (segEnd > r && w !== r) scan.copyWithin(w, r, segEnd);
    w += segEnd - r;
    if (isCrlf) {
      scan[w + lo] = 0x0a;
      if (utf16) scan[w + hi] = 0;
      w += step;
      crlf++;
    } else lf++;
  }
  if (r < scanLen) {
    if (w !== r) scan.copyWithin(w, r, scanLen);
    w += scanLen - r;
  }
  const out = scan.subarray(0, w);
  for (let p = indexOfAscii(out, 0x0d, step, be, firstCr); p !== -1;) {
    out[p + lo] = 0x0a;
    cr++;
    p = indexOfAscii(out, 0x0d, step, be, p + step);
  }
  if (scanLen !== bytes.length) bytes[w++] = bytes[scanLen];
  return {
    bytes: bytes.subarray(0, w),
    eol: crlf >= lf && crlf >= cr ? "CRLF" : lf >= cr ? "LF" : "CR",
  };
}

/** Verify `handle` still contains `expected` at `start` using bounded memory. */
async function verifyRangeUnchanged(handle, start, expected) {
  if (expected.length === 0) return true;
  const chunk = Buffer.allocUnsafeSlow(Math.min(64 * 1024, expected.length));
  let done = 0;
  while (done < expected.length) {
    const want = Math.min(chunk.length, expected.length - done);
    const { bytesRead } = await handle.read(chunk, 0, want, start + done);
    if (bytesRead === 0) return false;
    if (chunk.compare(expected, done, done + bytesRead, 0, bytesRead) !== 0) return false;
    done += bytesRead;
  }
  return true;
}

/**
 * Read a consistent raw snapshot from `handle`, retrying boundedly on
 * concurrent truncation or in-place rewrites while allowing growing logs.
 */
async function readSnapshot(handle) {
  let stat = await handle.stat();
  if (!stat.isFile()) throw new Error("That is not a file.");

  for (let attempt = 0; attempt < MAX_READ_ATTEMPTS; attempt++) {
    const size = stat.size;
    const truncated = size > LARGE_FILE_BYTES;
    let offset = truncated ? size - TAIL_BYTES : 0;
    const lead = truncated ? Math.min(3, offset) : 0;
    const readStart = truncated ? offset - lead : 0;
    let head = null;
    let info;
    if (truncated) {
      [head, info] = await Promise.all([
        readRange(handle, 0, 4),
        readRangeInfo(handle, readStart, TAIL_BYTES + lead),
      ]);
    } else {
      info = await readRangeInfo(handle, 0, size);
    }
    const shortRead = truncated
      ? head.length < 4 || info.buffer.length < TAIL_BYTES + lead
      : info.buffer.length < size;
    const after = await handle.stat();
    if (!after.isFile()) throw new Error("That is not a file.");
    if (shortRead || after.size < size || (after.size === size && after.mtimeMs !== stat.mtimeMs)) {
      stat = after;
      continue;
    }
    if (after.size > size && info.reads > 1) {
      if (attempt + 1 < MAX_READ_ATTEMPTS) {
        stat = after;
        continue;
      }
      // File kept growing across every attempt: accept only if the read bytes
      // were not overwritten in place (append-only growth, not a torn rewrite).
      const headOk = !truncated || (await verifyRangeUnchanged(handle, 0, head));
      const bodyOk = headOk && (await verifyRangeUnchanged(handle, readStart, info.buffer));
      if (!bodyOk) throw new Error("File changed while reading.");
    }

    const bomEncoding = detectBom(truncated ? head : info.buffer);
    let bytes;
    let raw;
    let encoding = bomEncoding;
    if (truncated) {
      bytes = info.buffer.subarray(lead);
      encoding ??= isUtf8Bytes(
        trimPartialUtf8(bytes.subarray(utf8SplitLeadBytes(info.buffer, lead))),
      )
        ? "UTF-8"
        : "Windows-1252";
      if ((encoding === "UTF-16 LE" || encoding === "UTF-16 BE") && offset % 2) {
        bytes = bytes.subarray(1);
        offset++;
      }
      const skip = tailStart(bytes, encoding);
      bytes = bytes.subarray(skip);
      offset += skip;
      raw = bytes;
    } else {
      offset = bomLength(bomEncoding);
      bytes = info.buffer.subarray(offset);
      raw = info.buffer;
    }
    if (looksBinary(bytes.subarray(0, BINARY_SNIFF_BYTES), encoding)) {
      throw new Error("This looks like a binary file. Joty opens text files.");
    }
    encoding ??= isUtf8Bytes(bytes) ? "UTF-8" : "Windows-1252";
    return { stat, size, truncated, bytes, raw, offset, encoding };
  }
  throw new Error("File changed while reading.");
}

/**
 * Read a text file for a file sheet. Files over 50 MB return only their last
 * ~5 MB (truncated, read-only). Text is returned with "\n" line endings; `eol`
 * says what the file uses. `baseline` lets a watcher continue from this read.
 */
async function readTextFile(filePath, { checkWritable = true, resolvePath = true } = {}) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    throw new Error("A full file path is required.");
  }
  const canonical = resolvePath ? await fsp.realpath(filePath) : filePath;
  const handle = await fsp.open(canonical, "r");
  try {
    const readOnlyPromise = checkWritable
      ? fsp.access(canonical, fs.constants.W_OK).then(
          () => false,
          () => true,
        )
      : null;
    const { stat, size, truncated, bytes, raw, offset, encoding } = await readSnapshot(handle);

    // Capture baseline metadata from the original bytes before in-place EOL normalization.
    // Non-truncated probes include BOM bytes so BOM-only overwrites trigger replace.
    const end = offset + bytes.length;
    const probeLength = Math.min(PROBE_BYTES, raw.length);
    const probe =
      probeLength === 0 ? EMPTY_PROBE : probeHash(raw.subarray(raw.length - probeLength));
    const pendingCr = endsWithCr(bytes, encoding);
    const incomplete = partialCharacter(bytes, encoding);

    const { bytes: normalized, eol } = detectEolAndNormalize(bytes, encoding);
    const text = decode(normalized, encoding);
    const readOnly = truncated ? true : readOnlyPromise ? await readOnlyPromise : false;

    return {
      result: {
        path: canonical,
        text,
        encoding,
        eol,
        size,
        mtimeMs: stat.mtimeMs,
        truncated,
        readOnly,
      },
      baseline: {
        size: end,
        // Carry the start of the loaded tail through appends and settle/reopen.
        tailFrom: truncated ? offset : undefined,
        mtimeMs: stat.mtimeMs,
        ino: stat.ino,
        encoding,
        probeStart: end - probeLength,
        probe,
        incomplete,
        // A trailing CR may be the first half of a CRLF still being written.
        pendingCr,
      },
    };
  } finally {
    await handle.close();
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Write a file atomically: same-directory temp file, fsync, rename over the
 * original. Antivirus and indexers briefly lock files on Windows, so the
 * rename is retried; on failure the original is left untouched.
 */
async function writeTextFile(filePath, text, { encoding, eol }) {
  if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
    throw new Error("A full file path is required.");
  }
  if (typeof text !== "string") throw new Error("Nothing to write.");
  const label = normalizeEncoding(encoding);
  const bytes = encodeText(text, label, eol);
  let target = filePath;
  let mode;
  try {
    target = await fsp.realpath(filePath);
    const stat = await fsp.stat(target);
    if (!stat.isFile()) throw new Error("That is not a file.");
    if (stat.size > LARGE_FILE_BYTES) {
      throw new Error("Joty only loaded the end of this large file, so it will not overwrite it.");
    }
    await fsp.access(target, fs.constants.W_OK).catch(() => {
      throw new Error("This file is read-only.");
    });
    mode = stat.mode;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${randomUUID()}.tmp`,
  );
  let handle;
  let writtenStat;
  let renamed = false;
  try {
    handle = await fsp.open(temporary, "wx", mode);
    await handle.writeFile(bytes);
    await handle.sync();
    // Capture mtime/ino of our synced temp file before rename so an external
    // overwrite between rename and return cannot poison our baseline metadata.
    writtenStat = await handle.stat();
    await handle.close();
    handle = undefined;
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(temporary, target);
        renamed = true;
        break;
      } catch (error) {
        const transient = ["EPERM", "EBUSY", "EACCES"].includes(error.code);
        if (!transient || attempt >= 5) throw error;
        await sleep(50 * (attempt + 1));
      }
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (!renamed) await fsp.rm(temporary, { force: true }).catch(() => {});
  }
  const probeLength = Math.min(PROBE_BYTES, bytes.length);
  return {
    path: target,
    size: bytes.length,
    mtimeMs: writtenStat.mtimeMs,
    // What a follower of this file should now treat as already seen.
    baseline: {
      size: bytes.length,
      mtimeMs: writtenStat.mtimeMs,
      ino: writtenStat.ino,
      encoding: label,
      probeStart: bytes.length - probeLength,
      probe:
        probeLength === 0 ? EMPTY_PROBE : probeHash(bytes.subarray(bytes.length - probeLength)),
      incomplete: false,
      pendingCr: eol === "CR" && (text.endsWith("\n") || text.endsWith("\r")),
    },
  };
}

// Extensions opened as file sheets when dropped onto the window, and the
// ones registered for "Open with". Unknown extensions are sniffed instead.
const TEXT_EXTENSIONS = new Set(
  (
    "txt log md markdown mdx json jsonc json5 ndjson csv tsv xml yml yaml toml ini conf cfg " +
    "config properties env editorconfig gitignore gitattributes ps1 psm1 psd1 sql cs csx " +
    "csproj fsproj vbproj sln props targets ts tsx mts cts js jsx mjs cjs py sh bash zsh bat " +
    "cmd html htm css scss less svg vue go rs java kt c h cpp hpp rb php lua r tex rst " +
    "canvas joty diff patch"
  ).split(" "),
);
const BINARY_EXTENSIONS = new Set(
  (
    "png jpg jpeg gif bmp webp ico tif tiff heic avif pdf zip 7z rar gz tgz bz2 xz exe dll " +
    "msi sys bin iso img dmg mp3 wav flac ogg m4a mp4 mkv mov avi webm docx xlsx pptx doc xls " +
    "ppt odt ods woff woff2 ttf otf eot class jar pyc db sqlite mdb accdb pdb obj lib"
  ).split(" "),
);
const TEXT_NAMES = new Set(["dockerfile", "makefile", "license", "readme", "changelog"]);

function extensionOf(filePath) {
  const base = path.basename(filePath).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot < 0) return { base, ext: "" };
  return { base, ext: base.slice(dot + 1) };
}

/** Text-like by name alone: true, false, or null when the content decides. */
function textLikeByName(filePath) {
  const { base, ext } = extensionOf(filePath);
  if (TEXT_EXTENSIONS.has(ext) || (!ext && TEXT_NAMES.has(base))) return true;
  if (BINARY_EXTENSIONS.has(ext)) return false;
  return null;
}

/** Whether a path is a regular text file worth opening as a file sheet. */
async function isTextLikeFile(filePath) {
  try {
    const byName = textLikeByName(filePath);
    if (byName === false) return false;
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
    if (byName === true) return true;
    const handle = await fsp.open(filePath, "r");
    try {
      const sample = await readRange(handle, 0, Math.min(stat.size, 8192));
      return !looksBinary(sample, detectBom(sample));
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** File paths in a command line (first launch or a second instance). */
function fileArguments(argv, workingDirectory, defaultApp = false) {
  return argv
    .slice(1)
    .filter((arg) => arg && !arg.startsWith("-"))
    .slice(defaultApp ? 1 : 0)
    .filter((arg) => !/^[a-z][a-z\d+.-]*:\/\//i.test(arg))
    .map((arg) => path.resolve(workingDirectory, arg));
}

module.exports = {
  LARGE_FILE_BYTES,
  TAIL_BYTES,
  PROBE_BYTES,
  TEXT_EXTENSIONS,
  normalizeEncoding,
  detectEncoding,
  detectEol,
  decode,
  bomLength,
  incompleteTailLength,
  looksBinary,
  encodeText,
  normalizeNewlines,
  probeHash,
  readRange,
  readTextFile,
  writeTextFile,
  textLikeByName,
  isTextLikeFile,
  fileArguments,
};
