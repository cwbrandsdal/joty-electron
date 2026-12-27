const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  LARGE_FILE_BYTES,
  TAIL_BYTES,
  decode,
  detectEncoding,
  detectEol,
  encodeText,
  fileArguments,
  incompleteTailLength,
  isTextLikeFile,
  normalizeEncoding,
  normalizeNewlines,
  probeHash,
  readRange,
  readTextFile,
  writeTextFile,
} = require("./text-files.cjs");

function dir(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-text-test-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  // Match the real paths passed to the open and rename hooks, even with a short Windows TEMP path.
  return fs.realpathSync.native(directory);
}

function fixture(t, bytes, name = "example file.txt") {
  const file = path.join(dir(t), name);
  fs.writeFileSync(file, bytes);
  return file;
}

const BOM8 = Buffer.from([0xef, 0xbb, 0xbf]);
const sample = "Hei æøå 👋\r\nAndre linje\r\n";
const encodings = {
  "UTF-8": (s) => Buffer.from(s),
  "UTF-8 BOM": (s) => Buffer.concat([BOM8, Buffer.from(s)]),
  "UTF-16 LE": (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]),
  "UTF-16 BE": (s) =>
    Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, "utf16le").swap16()]),
};

for (const [label, encode] of Object.entries(encodings)) {
  test(`reads and writes ${label} without changing the bytes`, async (t) => {
    const file = fixture(t, encode(sample));
    const { result } = await readTextFile(file);
    assert.equal(result.encoding, label);
    assert.equal(result.eol, "CRLF");
    assert.equal(result.text, "Hei æøå 👋\nAndre linje\n");
    assert.equal(result.truncated, false);
    assert.equal(result.readOnly, false);
    assert.equal(result.size, fs.statSync(file).size);
    await writeTextFile(file, result.text, { encoding: result.encoding, eol: result.eol });
    assert.deepEqual(fs.readFileSync(file), encode(sample));
  });
}

test("windows-1252 is detected when the bytes are not UTF-8, and round-trips", async (t) => {
  // "Blåbær – €5" in Windows-1252 (– is 0x96, € is 0x80).
  const bytes = Buffer.from([
    0x42, 0x6c, 0xe5, 0x62, 0xe6, 0x72, 0x20, 0x96, 0x20, 0x80, 0x35, 0x0a,
  ]);
  const file = fixture(t, bytes);
  const { result } = await readTextFile(file);
  assert.equal(result.encoding, "Windows-1252");
  assert.equal(result.text, "Blåbær – €5\n");
  assert.equal(result.eol, "LF");
  await writeTextFile(file, result.text, { encoding: result.encoding, eol: result.eol });
  assert.deepEqual(fs.readFileSync(file), bytes);
  await assert.rejects(
    writeTextFile(file, "emoji 👋", { encoding: "Windows-1252", eol: "LF" }),
    /cannot hold/,
  );
  assert.deepEqual(fs.readFileSync(file), bytes, "a failed write leaves the file alone");
});

test("UTF-8 is only chosen when every byte is valid", () => {
  const valid = Buffer.from("x".repeat(70000) + "æ");
  assert.equal(detectEncoding(valid.subarray(0, 4), valid), "UTF-8");
  // "…bær" in Windows-1252 at the very end of a file: not UTF-8.
  const late = Buffer.concat([Buffer.from("x".repeat(70000)), Buffer.from([0xe6])]);
  assert.equal(detectEncoding(late.subarray(0, 4), late), "Windows-1252");
  // A sample cut in the middle of a character is still UTF-8.
  const cut = Buffer.from("æ").subarray(0, 1);
  assert.equal(detectEncoding(cut, cut, { cut: true }), "UTF-8");
});

test("line endings are detected by majority", () => {
  assert.equal(detectEol("a\r\nb\r\nc\n"), "CRLF");
  assert.equal(detectEol("a\nb\nc\r\n"), "LF");
  assert.equal(detectEol("a\rb\rc\n"), "CR");
  assert.equal(detectEol("one line"), process.platform === "win32" ? "CRLF" : "LF");
});

test("write normalises newlines to the requested ending", async (t) => {
  const file = fixture(t, "a\nb\n");
  await writeTextFile(file, "x\ny\r\nz\rw", { encoding: "UTF-8", eol: "CRLF" });
  assert.equal(fs.readFileSync(file, "utf8"), "x\r\ny\r\nz\r\nw");
  await writeTextFile(file, "x\r\ny\n", { encoding: "utf8", eol: "LF" });
  assert.equal(fs.readFileSync(file, "utf8"), "x\ny\n");
  await writeTextFile(file, "x\ny\n", { encoding: "UTF-8", eol: "CR" });
  assert.equal(fs.readFileSync(file, "utf8"), "x\ry\r");
});

test("write creates a new file and leaves no temp files behind", async (t) => {
  const directory = dir(t);
  const file = path.join(directory, "new.md");
  const written = await writeTextFile(file, "# Hi\n", { encoding: "UTF-8 BOM", eol: "LF" });
  assert.deepEqual(fs.readFileSync(file), Buffer.concat([BOM8, Buffer.from("# Hi\n")]));
  assert.equal(written.size, 8);
  assert.deepEqual(fs.readdirSync(directory), ["new.md"]);
});

test("a failed write keeps the original and cleans up", async (t) => {
  const file = fixture(t, "original\n");
  const directory = path.dirname(file);
  const fsp = require("node:fs/promises");
  const rename = fsp.rename;
  fsp.rename = async () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  };
  try {
    await assert.rejects(
      writeTextFile(file, "new\n", { encoding: "UTF-8", eol: "LF" }),
      /disk full/,
    );
  } finally {
    fsp.rename = rename;
  }
  assert.equal(fs.readFileSync(file, "utf8"), "original\n");
  assert.deepEqual(fs.readdirSync(directory), [path.basename(file)]);
});

test("read-only files are reported and not written", async (t) => {
  const file = fixture(t, "locked\n");
  fs.chmodSync(file, 0o444);
  try {
    const { result } = await readTextFile(file);
    assert.equal(result.readOnly, true);
    await assert.rejects(writeTextFile(file, "x", { encoding: "UTF-8", eol: "LF" }), /read-only/);
    assert.equal(fs.readFileSync(file, "utf8"), "locked\n");
  } finally {
    fs.chmodSync(file, 0o666);
  }
});

test("files over 50 MB return their last lines, read-only", async (t) => {
  const file = path.join(dir(t), "huge.log");
  const line = "2026-11-01T10:00:00Z INFO the quick brown fox jumps over the lazy dog\r\n";
  const handle = fs.openSync(file, "w");
  const block = Buffer.from(line.repeat(Math.ceil((1024 * 1024) / line.length)));
  let size = 0;
  while (size <= LARGE_FILE_BYTES) {
    fs.writeSync(handle, block);
    size += block.length;
  }
  fs.writeSync(handle, Buffer.from("LAST LINE\r\n"));
  fs.closeSync(handle);
  const { result } = await readTextFile(file);
  assert.equal(result.truncated, true);
  assert.equal(result.readOnly, true);
  assert.equal(result.size, fs.statSync(file).size);
  assert.ok(result.text.length < 6 * 1024 * 1024);
  assert.ok(result.text.startsWith("2026-11-01T10:00:00Z INFO"), "starts on a line boundary");
  assert.ok(result.text.endsWith("LAST LINE\n"));
  assert.equal(result.eol, "CRLF");
  await assert.rejects(writeTextFile(file, "x", { encoding: "UTF-8", eol: "LF" }), /large file/);
});

test("binary files are refused", async (t) => {
  const file = fixture(t, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]), "image.dat");
  await assert.rejects(readTextFile(file), /binary/);
  assert.equal(await isTextLikeFile(file), false);
});

test("text-like files are recognised by extension or content", async (t) => {
  assert.equal(await isTextLikeFile(fixture(t, "{}", "a.json")), true);
  assert.equal(await isTextLikeFile(fixture(t, "plain words", "notes.unknownext")), true);
  assert.equal(await isTextLikeFile(fixture(t, "not really", "photo.png")), false);
  assert.equal(await isTextLikeFile(fixture(t, "FROM node", "Dockerfile")), true);
  assert.equal(await isTextLikeFile(path.join(os.tmpdir(), "does-not-exist.txt")), false);
});

test("encoding labels accept common spellings", () => {
  assert.equal(normalizeEncoding("utf-8"), "UTF-8");
  assert.equal(normalizeEncoding("UTF-16LE"), "UTF-16 LE");
  assert.equal(normalizeEncoding("cp1252"), "Windows-1252");
  assert.throws(() => normalizeEncoding("shift_jis"), /cannot write/);
  assert.deepEqual(
    encodeText("a\nb", "UTF-16 BE", "LF"),
    Buffer.from([0xfe, 0xff, 0, 0x61, 0, 0x0a, 0, 0x62]),
  );
});

test("fileArguments keeps only file paths", () => {
  const cwd = path.resolve("/work");
  assert.deepEqual(
    fileArguments(["joty.exe", "--flag", "notes.md", "joty://note/1", "C:\\x\\y.txt"], cwd),
    [path.resolve(cwd, "notes.md"), path.resolve(cwd, "C:\\x\\y.txt")],
  );
  assert.deepEqual(fileArguments(["electron.exe", ".", "a.txt"], cwd, true), [
    path.resolve(cwd, "a.txt"),
  ]);
});

test("empty and BOM-only files read cleanly with BOM-inclusive baselines", async (t) => {
  const defaultEol = process.platform === "win32" ? "CRLF" : "LF";
  const cases = [
    ["UTF-8", Buffer.alloc(0)],
    ["UTF-8 BOM", BOM8],
    ["UTF-16 LE", Buffer.from([0xff, 0xfe])],
    ["UTF-16 BE", Buffer.from([0xfe, 0xff])],
  ];
  for (const [label, bytes] of cases) {
    const file = fixture(t, bytes, `empty-${label.replace(/\s+/g, "-")}.txt`);
    const { result, baseline } = await readTextFile(file);
    assert.equal(result.encoding, label);
    assert.equal(result.text, "");
    assert.equal(result.eol, defaultEol);
    assert.equal(baseline.size, bytes.length);
    assert.equal(baseline.probeStart, 0);
    assert.equal(baseline.probe, probeHash(bytes));
    assert.equal(baseline.pendingCr, false);
    assert.equal(baseline.incomplete, false);

    const written = await writeTextFile(file, "", { encoding: label, eol: "LF" });
    assert.equal(written.baseline.size, bytes.length);
    assert.equal(written.baseline.probeStart, 0);
    assert.equal(written.baseline.probe, probeHash(bytes));
  }
});

test("mixed line endings, ties, and trailing CR match across all encodings", async (t) => {
  const cases = [
    { raw: "a\r\r\nb\r\n\rc\n\r", norm: "a\n\nb\n\nc\n\n", eol: "CR", pendingCr: true },
    { raw: "\r\n\n\r", norm: "\n\n\n", eol: "CRLF", pendingCr: true },
    { raw: "a\nb\rc", norm: "a\nb\nc", eol: "LF", pendingCr: false },
    { raw: "one\rtwo\rthree\r", norm: "one\ntwo\nthree\n", eol: "CR", pendingCr: true },
    { raw: "one\ntwo\n", norm: "one\ntwo\n", eol: "LF", pendingCr: false },
    { raw: "a\r\nb\n", norm: "a\nb\n", eol: "CRLF", pendingCr: false },
    { raw: "a\r\nb\r", norm: "a\nb\n", eol: "CRLF", pendingCr: true },
  ];
  for (const c of cases) {
    assert.equal(detectEol(c.raw), c.eol);
    assert.equal(normalizeNewlines(c.raw), c.norm);
    for (const [label, encode] of Object.entries(encodings)) {
      const file = fixture(t, encode(c.raw));
      const { result, baseline } = await readTextFile(file);
      assert.equal(result.encoding, label);
      assert.equal(result.text, c.norm, `${label} normalized text`);
      assert.equal(result.eol, c.eol, `${label} eol`);
      assert.equal(baseline.pendingCr, c.pendingCr, `${label} pendingCr`);
    }
  }
});

test("UTF-16 ignores unaligned 0x0A/0x0D byte pairs and preserves trailing odd bytes", async (t) => {
  // U+0A41 U+0100 -> LE bytes [41, 0a, 00, 01] contains [0a, 00] at odd offset 1!
  // U+0D41 U+0100 -> LE bytes [41, 0d, 00, 01] contains [0d, 00] at odd offset 1!
  const tricky = "\u0a41\u0100\u0d41\u0100\u0041\u0a00\u0d00";
  for (const label of ["UTF-16 LE", "UTF-16 BE"]) {
    const encoded = encodings[label](`${tricky}\r\n${tricky}\r\n`);
    const file = fixture(t, encoded);
    const { result } = await readTextFile(file);
    assert.equal(result.encoding, label);
    assert.equal(result.eol, "CRLF");
    assert.equal(result.text, `${tricky}\n${tricky}\n`);

    // Odd trailing byte decodes to U+FFFD and must not set pendingCr.
    const oddBytes = Buffer.concat([encodings[label]("a\r\n"), Buffer.from([0x62])]);
    const oddFile = fixture(t, oddBytes);
    const oddRead = await readTextFile(oddFile);
    assert.equal(oddRead.result.text, "a\n\ufffd");
    assert.equal(oddRead.result.eol, "CRLF");
    assert.equal(oddRead.baseline.pendingCr, false);
  }
});

test("Windows-1252 preserves leading 0xFF and round-trips all valid bytes", async (t) => {
  // All 255 non-NUL Windows-1252 bytes round-trip identically.
  const allNonNul = Buffer.alloc(255);
  for (let i = 0; i < 255; i++) allNonNul[i] = i + 1;
  const decodedAll = decode(allNonNul, "Windows-1252");
  const refAll = new TextDecoder("windows-1252", { ignoreBOM: false }).decode(allNonNul);
  assert.equal(decodedAll, refAll);
  // Test encoding all bytes except CR/LF (which encodeText normalizes).
  const noEolBytes = Buffer.from([...allNonNul].filter((b) => b !== 0x0a && b !== 0x0d));
  assert.deepEqual(
    encodeText(
      new TextDecoder("windows-1252", { ignoreBOM: false }).decode(noEolBytes),
      "Windows-1252",
      "LF",
    ),
    noEolBytes,
  );

  // Leading 0xFF (ÿ) must not be stripped by TextDecoder on Node 22.
  for (const pad of [0, 5, 1024]) {
    const bytes = Buffer.concat([
      Buffer.of(0xff),
      Buffer.alloc(pad, 0x61),
      Buffer.from([0x80, 0x0d, 0x0a]),
    ]);
    const file = fixture(t, bytes, `ff-${pad}.txt`);
    const { result } = await readTextFile(file);
    assert.equal(result.encoding, "Windows-1252");
    assert.equal(result.text, `ÿ${"a".repeat(pad)}€\n`);
    assert.deepEqual(encodeText(result.text, result.encoding, result.eol), bytes);
  }

  // Pure Latin-1 (no 0x80..0x9F) with Norwegian letters > 64 KB.
  const latinLine = Buffer.from([...Buffer.from("Bl"), 0xe5, 0x62, 0xe6, 0x72, 0x0d, 0x0a]);
  const latinFile = fixture(t, Buffer.concat(Array(10000).fill(latinLine)));
  const latinRead = await readTextFile(latinFile);
  assert.equal(latinRead.result.encoding, "Windows-1252");
  assert.equal(latinRead.result.eol, "CRLF");
  assert.ok(latinRead.result.text.startsWith("Blåbær\n"));

  // Rejects undefined C1 U+0080 and astral emoji with full codepoint in error message.
  assert.throws(() => encodeText("bad \u0080", "Windows-1252", "LF"), /cannot hold/);
  assert.throws(() => encodeText("bad 👋", "Windows-1252", "LF"), /cannot hold “👋”/);

  // CR and CRLF encoding normalize mixed input newlines.
  assert.deepEqual(
    encodeText("€\r\n–\nå\r", "Windows-1252", "CRLF"),
    Buffer.from([0x80, 0x0d, 0x0a, 0x96, 0x0d, 0x0a, 0xe5, 0x0d, 0x0a]),
  );
  assert.deepEqual(
    encodeText("€\r\n–\n", "Windows-1252", "CR"),
    Buffer.from([0x80, 0x0d, 0x96, 0x0d]),
  );
});

test("large files > 64 KB reject NUL in first 64 KB after BOM", async (t) => {
  // NUL at byte 65535 after 3-byte UTF-8 BOM (inside the 64 KB sniff window).
  const bad = Buffer.concat([BOM8, Buffer.alloc(100 * 1024, 0x61)]);
  bad[3 + 64 * 1024 - 1] = 0;
  const badFile = fixture(t, bad);
  await assert.rejects(readTextFile(badFile), /binary/);
});

test("files over 50 MB distinguish proven split UTF-8 from early CP1252 tail bytes", async (t) => {
  const writeHuge = (name, patch) => {
    const file = path.join(dir(t), name);
    const handle = fs.openSync(file, "w");
    try {
      const block = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 51; i++) fs.writeSync(handle, block);
      fs.writeSync(handle, Buffer.alloc(17, 0x61));
      patch(handle, 51 * 1024 * 1024 + 17 - TAIL_BYTES);
    } finally {
      fs.closeSync(handle);
    }
    return file;
  };

  // Proven split 3-byte UTF-8 "€" (E2 | 82 AC) at the tail boundary stays UTF-8.
  const utf8Split = writeHuge("huge-utf8-split.log", (h, off) => {
    fs.writeSync(h, Buffer.from([0xe2, 0x82, 0xac, 0x0a, 0xc3, 0xa9]), 0, 6, off - 1);
  });
  const u8Res = await readTextFile(utf8Split);
  assert.equal(u8Res.result.encoding, "UTF-8");
  assert.ok(u8Res.result.text.startsWith("éaaa"));

  // CP1252 marker on the dropped first partial line of an otherwise ASCII tail stays Windows-1252.
  const cpEarly = writeHuge("huge-cp1252-early.log", (h, off) => {
    fs.writeSync(h, Buffer.from([0x4e, 0xe5, 0x0d, 0x0a, 0x61]), 0, 5, off);
  });
  const cpEarlyRes = await readTextFile(cpEarly);
  assert.equal(cpEarlyRes.result.encoding, "Windows-1252");
  assert.ok(cpEarlyRes.result.text.startsWith("aaaa"));

  // CP1252 tail with no newline starting with 0x80 (€) after ASCII stays Windows-1252 and keeps €.
  const cpNoNl = writeHuge("huge-cp1252-euro.log", (h, off) => {
    fs.writeSync(h, Buffer.from([0x80, 0x61, 0xe5]), 0, 3, off);
  });
  const cpNoNlRes = await readTextFile(cpNoNl);
  assert.equal(cpNoNlRes.result.encoding, "Windows-1252");
  assert.ok(cpNoNlRes.result.text.startsWith("€aåa"));
});

test("readRange and encodeText return dedicated buffers without pooled slab leaks", async (t) => {
  const fsp = require("node:fs/promises");
  const file = fixture(t, Buffer.from("abc"), "short.txt");
  const handle = await fsp.open(file, "r");
  try {
    for (const n of [64, 4096, 4097, 65539]) {
      const sentinel = Buffer.allocUnsafe(32).fill(0xaf);
      const buf = await readRange(handle, 0, n);
      assert.equal(buf.toString(), "abc");
      assert.notEqual(buf.buffer, sentinel.buffer, `readRange(${n}) must not share slab`);
      if (n > 4096) {
        assert.equal(buf.buffer.byteLength, 3, `readRange(${n}) short EOF must shed unread tail`);
      }
    }
  } finally {
    await handle.close();
  }

  for (const enc of ["Windows-1252", "UTF-8 BOM", "UTF-16 LE", "UTF-16 BE"]) {
    const sentinel = Buffer.allocUnsafe(64).fill(0xaf);
    const buf = encodeText("a\næ", enc, "CRLF");
    assert.notEqual(buf.buffer, sentinel.buffer, `encodeText(${enc}) must not share slab`);
    assert.equal(buf.buffer.byteLength, buf.length);
  }
});

test("readTextFile retries concurrent rewrites, allows growing logs, and rejects torn snapshots", async (t) => {
  const fsp = require("node:fs/promises");
  const file = fixture(t, "A".repeat(100000), "race.txt");
  const origOpen = fsp.open;
  t.after(() => {
    fsp.open = origOpen;
  });

  const hookReads = (onRead, maxChunk = Infinity) => {
    let calls = 0;
    fsp.open = async (...args) => {
      const h = await origOpen(...args);
      if (path.resolve(args[0]).toLowerCase() !== path.resolve(file).toLowerCase()) return h;
      const origRead = h.read.bind(h);
      h.read = async (buf, off, len, pos) => {
        const res = await origRead(buf, off, Math.min(len, maxChunk), pos);
        calls++;
        onRead(calls, res.bytesRead);
        return res;
      };
      return h;
    };
  };

  // Same-size rewrite after read #1 retries instead of returning mixed A+B.
  const oldTime = new Date("2000-01-01T00:00:01Z");
  fs.utimesSync(file, oldTime, oldTime);
  const freshSame = "B".repeat(100000);
  hookReads((n) => {
    if (n === 1) fs.writeFileSync(file, freshSame);
  });
  let out = await readTextFile(file);
  fsp.open = origOpen;
  assert.equal(out.result.text, freshSame);
  assert.equal(out.result.size, 100000);
  assert.equal(out.baseline.size, 100000);

  // Shrink rewrite after read #1 retries and returns fresh small file + accurate size.
  fs.writeFileSync(file, "A".repeat(100000));
  fs.utimesSync(file, oldTime, oldTime);
  hookReads((n) => {
    if (n === 1) fs.writeFileSync(file, "BBBBBBBB");
  });
  out = await readTextFile(file);
  fsp.open = origOpen;
  assert.equal(out.result.text, "BBBBBBBB");
  assert.equal(out.result.size, 8);
  assert.equal(out.baseline.size, 8);

  // Rewrite-and-grow mid multi-chunk read retries instead of stitching A+B.
  fs.writeFileSync(file, "A".repeat(100000));
  fs.utimesSync(file, oldTime, oldTime);
  const freshGrown = "B".repeat(120000);
  hookReads((n) => {
    if (n === 1) fs.writeFileSync(file, freshGrown);
  }, 32768);
  out = await readTextFile(file);
  fsp.open = origOpen;
  assert.equal(out.result.text, freshGrown);
  assert.equal(out.result.size, 120000);

  // Growing log (single read) succeeds immediately with pre-append snapshot.
  fs.writeFileSync(file, "line1\n");
  hookReads((n) => {
    if (n === 1) fs.appendFileSync(file, "line2\n");
  });
  out = await readTextFile(file);
  fsp.open = origOpen;
  assert.equal(out.result.text, "line1\n");
  assert.equal(out.baseline.size, 6);

  // Persistent concurrent truncation across all attempts fails instead of returning a short snapshot.
  fs.writeFileSync(file, "A".repeat(50000));
  hookReads((n) => {
    fs.writeFileSync(file, "X".repeat(Math.max(1, 40000 - n * 10000)));
  });
  await assert.rejects(readTextFile(file), /changed while reading/);
  fsp.open = origOpen;
});

test("writeTextFile sets pendingCr for CR files ending with a newline", async (t) => {
  const file = fixture(t, "a\n");
  const crWithNl = await writeTextFile(file, "a\nb\n", { encoding: "UTF-8", eol: "CR" });
  assert.equal(crWithNl.baseline.pendingCr, true);
  const crNoNl = await writeTextFile(file, "a\nb", { encoding: "UTF-8", eol: "CR" });
  assert.equal(crNoNl.baseline.pendingCr, false);
});

test("incompleteTailLength handles UTF-8, UTF-16 surrogates, invalid bytes, and Windows-1252", () => {
  const star8 = Buffer.from("🌟", "utf8"); // F0 9F 8C 9F
  assert.equal(incompleteTailLength(star8.subarray(0, 1), "UTF-8"), 1);
  assert.equal(incompleteTailLength(star8.subarray(0, 2), "UTF-8"), 2);
  assert.equal(incompleteTailLength(star8.subarray(0, 3), "UTF-8"), 3);
  assert.equal(incompleteTailLength(star8, "UTF-8"), 0);
  // Invalid lead bytes and invalid 2nd bytes are never incomplete prefixes.
  assert.equal(incompleteTailLength(Buffer.from([0xff]), "UTF-8"), 0);
  assert.equal(incompleteTailLength(Buffer.from([0xc0]), "UTF-8"), 0);
  assert.equal(incompleteTailLength(Buffer.from([0xe0, 0x80]), "UTF-8"), 0);
  assert.equal(incompleteTailLength(Buffer.from([0xed, 0xa0]), "UTF-8"), 0);
  assert.equal(incompleteTailLength(Buffer.from([0xf0, 0x80]), "UTF-8"), 0);
  assert.equal(incompleteTailLength(Buffer.from([0xf4, 0x90]), "UTF-8"), 0);

  for (const label of ["UTF-16 LE", "UTF-16 BE"]) {
    const star16 = encodeText("🌟", label, "LF").subarray(2);
    assert.equal(incompleteTailLength(star16.subarray(0, 1), label), 1);
    assert.equal(incompleteTailLength(star16.subarray(0, 2), label), 2);
    assert.equal(incompleteTailLength(star16.subarray(0, 3), label), 3);
    assert.equal(incompleteTailLength(star16, label), 0);
  }
  assert.equal(incompleteTailLength(Buffer.from([0xe5, 0xff]), "Windows-1252"), 0);
});

test("files over 50 MB keep UTF-8 with split lead and EOF partial char, while preserving trailing CP1252 0xFF", async (t) => {
  const writeHuge = (name, patch) => {
    const file = path.join(dir(t), name);
    const handle = fs.openSync(file, "w");
    try {
      const block = Buffer.alloc(1024 * 1024, 0x61);
      for (let i = 0; i < 51; i++) fs.writeSync(handle, block);
      const totalSize = 51 * 1024 * 1024;
      patch(handle, totalSize - TAIL_BYTES, totalSize);
    } finally {
      fs.closeSync(handle);
    }
    return file;
  };

  // no newlines, split UTF-8 "é" at tail boundary, valid "é" inside, and partial "🌟" at EOF.
  const star = Buffer.from("🌟", "utf8");
  const é = Buffer.from("é", "utf8");
  const utf8Both = writeHuge("huge-split-both.log", (h, tailOff, total) => {
    fs.writeSync(h, é, 0, 2, tailOff - 1);
    fs.writeSync(h, é, 0, 2, tailOff + 1000);
    fs.writeSync(h, star.subarray(0, 2), 0, 2, total - 2);
  });
  const res = await readTextFile(utf8Both);
  assert.equal(res.result.encoding, "UTF-8");
  assert.equal(res.baseline.incomplete, true);
  assert.ok(res.result.text.startsWith("aaaa"), "leading continuation byte was skipped");

  // Pure ASCII >50 MB ending with CP1252 0xFF ("ÿ") must stay Windows-1252.
  const cpFf = writeHuge("huge-cp1252-ff.log", (h, _tailOff, total) => {
    fs.writeSync(h, Buffer.of(0xff), 0, 1, total - 1);
  });
  const cpRes = await readTextFile(cpFf);
  assert.equal(cpRes.result.encoding, "Windows-1252");
  assert.equal(cpRes.baseline.incomplete, false);
  assert.ok(cpRes.result.text.endsWith("ÿ"));
});

test("readTextFile rejects torn multi-chunk growing rewrites on final attempt while allowing append-only growth", async (t) => {
  const fsp = require("node:fs/promises");
  const file = fixture(t, "A".repeat(100_000), "torn-grow.txt");
  const origOpen = fsp.open;
  t.after(() => {
    fsp.open = origOpen;
  });

  // rewrite-and-grow after chunk 1 on every attempt must reject instead of returning torn C+D.
  let attemptIdx = 0;
  fsp.open = async (...args) => {
    const h = await origOpen(...args);
    if (path.resolve(args[0]).toLowerCase() !== path.resolve(file).toLowerCase()) return h;
    const origRead = h.read.bind(h);
    h.read = async (buf, off, len, pos) => {
      const res = await origRead(buf, off, Math.min(len, 32768), pos);
      if (pos === 0 && attemptIdx < 4) {
        attemptIdx++;
        const ch = String.fromCharCode(65 + attemptIdx);
        fs.writeFileSync(file, ch.repeat(100_000 + attemptIdx * 10_000), "utf8");
      }
      return res;
    };
    return h;
  };
  await assert.rejects(readTextFile(file), /changed while reading/);
  fsp.open = origOpen;

  // Mid-file in-place rewrite while growing across all attempts (head unchanged) must also reject.
  fs.writeFileSync(file, "H".repeat(8192) + "A".repeat(91_808), "utf8");
  let midAttempt = 0;
  fsp.open = async (...args) => {
    const h = await origOpen(...args);
    if (path.resolve(args[0]).toLowerCase() !== path.resolve(file).toLowerCase()) return h;
    const origRead = h.read.bind(h);
    h.read = async (buf, off, len, pos) => {
      const res = await origRead(buf, off, Math.min(len, 32768), pos);
      if (pos === 0 && midAttempt < 4) {
        midAttempt++;
        const ch = String.fromCharCode(65 + midAttempt);
        fs.writeFileSync(file, "H".repeat(8192) + ch.repeat(91_808 + midAttempt * 8192), "utf8");
      }
      return res;
    };
    return h;
  };
  await assert.rejects(readTextFile(file), /changed while reading/);
  fsp.open = origOpen;

  // Continuously appending multi-chunk log across all attempts succeeds with an untorn snapshot.
  const baseBody = "L".repeat(100_000);
  fs.writeFileSync(file, baseBody, "utf8");
  let appendCount = 0;
  fsp.open = async (...args) => {
    const h = await origOpen(...args);
    if (path.resolve(args[0]).toLowerCase() !== path.resolve(file).toLowerCase()) return h;
    const origRead = h.read.bind(h);
    h.read = async (buf, off, len, pos) => {
      const res = await origRead(buf, off, Math.min(len, 32768), pos);
      if (pos === 0 && appendCount < 5) {
        appendCount++;
        fs.appendFileSync(file, `line-${appendCount}\n`, "utf8");
      }
      return res;
    };
    return h;
  };
  const grown = await readTextFile(file);
  fsp.open = origOpen;
  assert.equal(grown.result.text, baseBody + "line-1\nline-2\n");
  assert.equal(grown.baseline.size, Buffer.byteLength(grown.result.text));
});

test("writeTextFile baseline captures pre-rename stat so an immediate same-size external overwrite differs", async (t) => {
  const fsp = require("node:fs/promises");
  const file = fixture(t, "000000\n", "race-write.txt");
  const origRename = fsp.rename;
  let injected = false;
  fsp.rename = async function (src, dst) {
    await origRename.call(this, src, dst);
    if (!injected && path.resolve(String(dst)).toLowerCase() === path.resolve(file).toLowerCase()) {
      injected = true;
      fs.writeFileSync(file, "EXTRNL\n", "utf8");
      const changed = new Date("2000-01-01T00:00:01Z");
      fs.utimesSync(file, changed, changed);
    }
  };
  t.after(() => {
    fsp.rename = origRename;
  });

  const written = await writeTextFile(file, "JOTY!!\n", { encoding: "UTF-8", eol: "LF" });
  assert.ok(injected, "the rename hook must simulate the external write");
  const diskStat = fs.statSync(file);
  assert.equal(fs.readFileSync(file, "utf8"), "EXTRNL\n");
  assert.equal(written.baseline.probe, probeHash(Buffer.from("JOTY!!\n")));
  assert.notEqual(
    written.baseline.mtimeMs,
    diskStat.mtimeMs,
    "baseline keeps our synced file mtimeMs rather than the external writer's",
  );
});
