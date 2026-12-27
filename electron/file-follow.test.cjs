const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { classifyChange, createFollower, MAX_APPEND_BYTES } = require("./file-follow.cjs");
const {
  bomLength,
  encodeText,
  readTextFile,
  writeTextFile,
  probeHash,
  LARGE_FILE_BYTES,
  TAIL_BYTES,
  PROBE_BYTES,
} = require("./text-files.cjs");

test("classifyChange tells appends from rewrites", () => {
  const base = { size: 100, mtimeMs: 1, ino: 7 };
  assert.equal(classifyChange(base, null, false), "removed");
  assert.equal(classifyChange(base, { size: 150, mtimeMs: 2, ino: 7 }, true), "append");
  assert.equal(classifyChange(base, { size: 150, mtimeMs: 2, ino: 7 }, false), "replace");
  assert.equal(classifyChange(base, { size: 50, mtimeMs: 2, ino: 7 }, false), "replace");
  assert.equal(classifyChange(base, { size: 150, mtimeMs: 2, ino: 8 }, true), "replace");
  assert.equal(classifyChange(base, { size: 100, mtimeMs: 2, ino: 7 }, false), "replace");
  assert.equal(classifyChange(base, { size: 100, mtimeMs: 2, ino: 7 }, true), "touch");
  assert.equal(classifyChange(base, { size: 100, mtimeMs: 1, ino: 7 }, true), "none");
  assert.equal(
    classifyChange(base, { size: 101 + MAX_APPEND_BYTES, mtimeMs: 2, ino: 7 }, true),
    "replace",
  );
  // Filesystems without inode numbers report 0: size and content decide.
  assert.equal(
    classifyChange({ ...base, ino: 0 }, { size: 150, mtimeMs: 2, ino: 0 }, true),
    "append",
  );
});

function setup(t, initial) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-test-"));
  const file = path.join(directory, "app.log");
  fs.writeFileSync(file, initial);
  const events = [];
  let waiters = [];
  const follow = async () => {
    const { baseline } = await readTextFile(file);
    const follower = createFollower(file, {
      baseline,
      pollMs: 50,
      debounceMs: 10,
      onEvent: (event) => {
        events.push(event);
        waiters.forEach((w) => w());
        waiters = [];
      },
    });
    t.after(() => {
      follower.close();
      fs.rmSync(directory, { recursive: true, force: true });
    });
    return follower;
  };
  const next = (count = events.length + 1) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for event ${count}`)),
        5000,
      );
      const check = () => {
        if (events.length >= count) {
          clearTimeout(timer);
          resolve(events[count - 1]);
        } else waiters.push(check);
      };
      check();
    });
  return { file, events, follow, next };
}

test("appended lines arrive as append events, decoded and normalised", async (t) => {
  const { file, follow, next } = setup(t, "first\r\n");
  await follow();
  fs.appendFileSync(file, "second æ\r\nthird\r\n");
  const event = await next();
  assert.equal(event.kind, "append");
  assert.equal(event.text, "second æ\nthird\n");
  assert.equal(event.size, fs.statSync(file).size);
});

for (const encoding of ["UTF-8", "UTF-8 BOM", "UTF-16 LE", "UTF-16 BE"]) {
  test(`an opening snapshot ending inside a ${encoding} character is repaired on append`, async (t) => {
    const complete = encodeText("start\n🌟", encoding, "LF");
    // The first half of a surrogate pair or of a four-byte UTF-8 character.
    const { file, follow, next } = setup(t, complete.subarray(0, -2));
    await follow();
    fs.appendFileSync(file, complete.subarray(-2));
    const repaired = await next(1);
    assert.equal(repaired.kind, "replace");
    assert.equal(repaired.text, "start\n🌟");
    const line = encodeText("æ\n", encoding, "LF");
    fs.appendFileSync(file, line.subarray(bomLength(encoding)));
    const appended = await next(2);
    assert.equal(appended.kind, "append");
    assert.equal(appended.text, "æ\n");
  });
}

test("a multi-byte character split across writes is not garbled", async (t) => {
  const { file, follow, next, events } = setup(t, "x\n");
  await follow();
  const bytes = Buffer.from("ø\n");
  fs.appendFileSync(file, bytes.subarray(0, 1));
  await new Promise((r) => setTimeout(r, 200));
  fs.appendFileSync(file, bytes.subarray(1));
  await next();
  const text = events.map((e) => e.text).join("");
  assert.equal(text, "ø\n");
});

test("a CRLF split across writes gives one newline", async (t) => {
  const { file, follow, next, events } = setup(t, "a\r");
  await follow();
  fs.appendFileSync(file, "\nb\r\n");
  await next();
  assert.equal(events[0].text, "b\n");
});

test("truncation and rewrites arrive as replace events", async (t) => {
  const { file, follow, next } = setup(t, "line one\nline two\n");
  await follow();
  fs.writeFileSync(file, "new\n");
  let event = await next();
  assert.equal(event.kind, "replace");
  assert.equal(event.text, "new\n");
  // Same size, different bytes.
  fs.writeFileSync(file, "old\n");
  event = await next(2);
  assert.equal(event.kind, "replace");
  assert.equal(event.text, "old\n");
});

test("rotation (rename + new file) arrives as replace", async (t) => {
  const { file, follow, next } = setup(t, "before rotation\n");
  await follow();
  fs.renameSync(file, `${file}.1`);
  fs.writeFileSync(file, encodeText("after rotation, a longer first line\n", "UTF-16 LE", "CRLF"));
  let event = await next();
  // The rename may be seen first as a removal.
  if (event.kind === "removed") event = await next(2);
  assert.equal(event.kind, "replace");
  assert.equal(event.text, "after rotation, a longer first line\n");
  assert.equal(event.encoding, "UTF-16 LE");
  assert.equal(event.eol, "CRLF");
  assert.equal(event.truncated, false);
  assert.equal(event.readOnly, false);
});

test("a growing log enters read-only tail mode and keeps a bounded window", async (t) => {
  const { file, follow, next } = setup(t, "start\n");
  const follower = await follow();
  follower.setPaused(true);
  // The sparse prefix lies entirely outside the snapshot under test.
  const block = Buffer.alloc(TAIL_BYTES, "payload\n");
  const fd = fs.openSync(file, "r+");
  try {
    fs.writeSync(fd, block, 0, block.length, LARGE_FILE_BYTES - TAIL_BYTES);
  } finally {
    fs.closeSync(fd);
  }
  const { size, mtimeMs, ino } = fs.statSync(file);
  follower.rebase({
    ...follower.baseline(),
    size,
    mtimeMs,
    ino,
    probeStart: size - PROBE_BYTES,
    probe: probeHash(block.subarray(-PROBE_BYTES)),
  });
  fs.appendFileSync(file, "crossing\n");
  follower.setPaused(false);
  const first = await next();
  assert.equal(first.kind, "replace");
  assert.equal(first.truncated, true);
  assert.equal(first.readOnly, true);
  assert.ok(first.text.endsWith("crossing\n"));
  fs.appendFileSync(file, "one more full line\n");
  assert.equal((await next(2)).kind, "append");
  fs.appendFileSync(file, block);
  const reset = await next(3);
  assert.equal(reset.kind, "replace");
  assert.ok(reset.text.length <= TAIL_BYTES);
  assert.ok(reset.text.endsWith("payload\n"));
  fs.writeFileSync(file, "fresh\n");
  const fresh = await next(4);
  assert.equal(fresh.readOnly, false);
  assert.equal(fresh.truncated, false);
});

test("deletion arrives as removed; recreation as replace", async (t) => {
  const { file, follow, next } = setup(t, "here\n");
  await follow();
  fs.rmSync(file);
  assert.deepEqual(await next(), { kind: "removed" });
  fs.writeFileSync(file, "back\n");
  const event = await next(2);
  assert.equal(event.kind, "replace");
  assert.equal(event.text, "back\n");
});

test("our own writes do not echo back once rebased", async (t) => {
  const { file, follow, events } = setup(t, "one\n");
  const follower = await follow();
  const written = await writeTextFile(file, "one\ntwo\n", { encoding: "UTF-8", eol: "LF" });
  follower.rebase(written.baseline);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(events, []);
  fs.appendFileSync(file, "three\n");
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(
    events.map((e) => [e.kind, e.text]),
    [["append", "three\n"]],
  );
});

test("follower initialized without a baseline only emits subsequent appends", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-nobase-"));
  const file = path.join(directory, "bom.log");
  fs.writeFileSync(
    file,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("initial\r\n")]),
  );
  const events = [];
  let notify = null;
  const follower = createFollower(file, {
    pollMs: 30,
    debounceMs: 10,
    onEvent: (event) => {
      events.push(event);
      if (notify) {
        const fn = notify;
        notify = null;
        fn(event);
      }
    },
  });
  t.after(() => {
    follower.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // Allow initial baseline capture to finish.
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(events, []);
  const nextEv = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), 5000);
    notify = (ev) => {
      clearTimeout(timer);
      resolve(ev);
    };
  });
  fs.appendFileSync(file, "after\r\n");
  const ev = await nextEv;
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "after\n");
});

test("split CRLF followed by another LF does not swallow the second newline", async (t) => {
  const { file, follow, next, events } = setup(t, "a\r");
  await follow();
  fs.appendFileSync(file, "\n");
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(events, []);
  fs.appendFileSync(file, "\nsecond\n");
  const ev = await next();
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "\nsecond\n");
});

test("a same-length rewrite before an unchanged tail is a replacement", async (t) => {
  const suffix = "z".repeat(PROBE_BYTES + 1024);
  const { file, follow, next } = setup(t, "before\n" + suffix);
  await follow();
  fs.writeFileSync(file, "after!\n" + suffix);
  const later = new Date(Date.now() + 2000);
  fs.utimesSync(file, later, later);
  const event = await next(1);
  assert.equal(event.kind, "replace");
  assert.equal(event.text, "after!\n" + suffix);
});

for (const encoding of ["UTF-8 BOM", "UTF-16 LE", "UTF-16 BE", "Windows-1252"]) {
  test(`the first write to an empty file can introduce ${encoding}`, async (t) => {
    const { file, follow, next } = setup(t, "");
    await follow();
    fs.appendFileSync(file, encodeText("ø hello\n", encoding, "CRLF"));
    const event = await next(1);
    assert.equal(event.kind, "replace");
    assert.equal(event.encoding, encoding);
    assert.equal(event.eol, "CRLF");
    assert.equal(event.text, "ø hello\n");
    fs.appendFileSync(file, encodeText("next\n", encoding, "CRLF").subarray(bomLength(encoding)));
    const append = await next(2);
    assert.equal(append.kind, "append");
    assert.equal(append.text, "next\n");
  });
}

test("empty file handles touch, append, and rewrite cleanly", async (t) => {
  const { file, follow, next, events } = setup(t, "");
  await follow();
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(file, future, future);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(events, []);
  fs.appendFileSync(file, "hello\r\n");
  let ev = await next();
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "hello\n");
  fs.appendFileSync(file, "world\n");
  ev = await next(2);
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "world\n");
  fs.writeFileSync(file, "reset\n");
  ev = await next(3);
  assert.equal(ev.kind, "replace");
  assert.equal(ev.text, "reset\n");
});

test("small UTF-8 BOM file appends across probe window and detects rewrites", async (t) => {
  const bomInitial = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("start\n")]);
  const { file, follow, next } = setup(t, bomInitial);
  await follow();
  fs.appendFileSync(file, "small\n");
  let ev = await next();
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "small\n");
  const big = "x".repeat(5000) + "\n";
  fs.appendFileSync(file, big);
  ev = await next(2);
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, big);
  fs.writeFileSync(
    file,
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("rewritten\n")]),
  );
  ev = await next(3);
  assert.equal(ev.kind, "replace");
  assert.equal(ev.text, "rewritten\n");
});

test("appends coalesce into a single read and truncations skip extra open", async (t) => {
  const fsp = require("node:fs/promises");
  const { file, follow, next } = setup(t, "a".repeat(6000) + "\n");
  await follow();
  await new Promise((r) => setTimeout(r, 80));

  let opens = 0;
  let reads = 0;
  const origOpen = fsp.open;
  fsp.open = async function (...args) {
    opens++;
    const h = await origOpen.apply(this, args);
    const origRead = h.read.bind(h);
    h.read = async function (...rargs) {
      reads++;
      return origRead(...rargs);
    };
    return h;
  };
  t.after(() => {
    fsp.open = origOpen;
  });

  fs.appendFileSync(file, "appended line\r\n");
  let ev = await next();
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "appended line\n");
  assert.equal(opens, 1, "append opens the file once");
  assert.equal(reads, 1, "append coalesces probe and delta into one read");

  opens = 0;
  reads = 0;
  fs.writeFileSync(file, "short\n");
  ev = await next(2);
  assert.equal(ev.kind, "replace");
  assert.equal(ev.text, "short\n");
  assert.equal(opens, 1, "truncation goes straight to readTextFile without probing first");
  assert.equal(reads, 1, "small replace reads the file in one read");
});

test("following a Windows-1252 file preserves leading 0xFF and >50 MB early CP1252 tail", async (t) => {
  const { file, follow, next } = setup(t, Buffer.from([0x4e, 0xe5, 0x0d, 0x0a]));
  await follow();
  fs.appendFileSync(file, Buffer.from([0xff, 0x80, 0x0a]));
  const ev = await next();
  assert.equal(ev.kind, "append");
  assert.equal(ev.text, "ÿ€\n");

  // >50 MB CP1252 file whose only CP1252 byte in the tail sits on the dropped first line.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-cp1252-"));
  const huge = path.join(directory, "huge-cp1252.log");
  const h = fs.openSync(huge, "w");
  try {
    const block = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 51; i++) fs.writeSync(h, block);
    const tailOffset = 51 * 1024 * 1024 - 5 * 1024 * 1024;
    fs.writeSync(h, Buffer.from([0x4e, 0xe5, 0x0d, 0x0a, 0x61]), 0, 5, tailOffset);
  } finally {
    fs.closeSync(h);
  }
  const { baseline } = await readTextFile(huge);
  let resolveEv;
  const gotEv = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), 5000);
    resolveEv = (e) => {
      clearTimeout(timer);
      resolve(e);
    };
  });
  const follower = createFollower(huge, {
    baseline,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => resolveEv(e),
  });
  t.after(() => {
    follower.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  fs.appendFileSync(huge, Buffer.from([0x80, 0x0a]));
  const hugeEv = await gotEv;
  assert.equal(hugeEv.kind, "append");
  assert.equal(hugeEv.text, "€\n");
});

test("setPaused stops stat polling while hidden and reconciles appends and rotations on resume", async (t) => {
  const fsp = require("node:fs/promises");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-paused-"));
  const file = path.join(directory, "app.log");
  fs.writeFileSync(file, "line1\n");
  const { baseline } = await readTextFile(file);
  let stats = 0;
  const origStat = fsp.stat;
  fsp.stat = function (...args) {
    stats++;
    return origStat.apply(this, args);
  };
  let waiters = [];
  const localEvents = [];
  const nextLocal = (count) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for event ${count}`)),
        5000,
      );
      const check = () => {
        if (localEvents.length >= count) {
          clearTimeout(timer);
          resolve(localEvents[count - 1]);
        } else waiters.push(check);
      };
      check();
    });
  const follower = createFollower(file, {
    baseline,
    pollMs: 40,
    debounceMs: 10,
    paused: true,
    onEvent: (event) => {
      localEvents.push(event);
      waiters.forEach((w) => w());
      waiters = [];
    },
  });
  t.after(() => {
    follower.close();
    fsp.stat = origStat;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  await new Promise((r) => setTimeout(r, 180));
  assert.equal(stats, 0, "no stats while initially paused");

  fs.appendFileSync(file, "while-hidden\n");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(stats, 0, "fs.watch activity does not stat while paused");
  assert.equal(localEvents.length, 0);

  // Resume reconciles appended lines immediately.
  follower.setPaused(false);
  const appended = await nextLocal(1);
  assert.equal(appended.kind, "append");
  assert.equal(appended.text, "while-hidden\n");

  // Pause again, rotate on disk, then resume and verify replace reconciliation.
  follower.setPaused(true);
  const statsBeforeSecondPause = stats;
  await new Promise((r) => setTimeout(r, 120));
  fs.renameSync(file, `${file}.1`);
  fs.writeFileSync(file, "rotated-while-hidden\n");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(stats, statsBeforeSecondPause, "no stats during second pause");

  follower.setPaused(false);
  let ev = await nextLocal(2);
  if (ev.kind === "removed") ev = await nextLocal(3);
  assert.equal(ev.kind, "replace");
  assert.equal(ev.text, "rotated-while-hidden\n");
});

test("quiet visible polling backs off when fs.watch is healthy and baseline() supports clean reopen", async (t) => {
  const fsp = require("node:fs/promises");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-backoff-"));
  const file = path.join(directory, "quiet.log");
  fs.writeFileSync(file, "start\n");
  const { baseline } = await readTextFile(file);

  let stats = 0;
  const origStat = fsp.stat;
  fsp.stat = function (...args) {
    stats++;
    return origStat.apply(this, args);
  };

  const events = [];
  let notify = null;
  const waitEvent = () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for event")), 5000);
      notify = (ev) => {
        clearTimeout(timer);
        resolve(ev);
      };
    });

  const first = createFollower(file, {
    baseline,
    pollMs: 500,
    idlePollMs: 5000,
    debounceMs: 20,
    onEvent: (ev) => {
      events.push(ev);
      if (notify) {
        const fn = notify;
        notify = null;
        fn(ev);
      }
    },
  });
  let reopened = null;
  t.after(() => {
    first.close();
    reopened?.close();
    fsp.stat = origStat;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // After 3 quiet ticks at 500 ms (~1.5 s), polling backs off to 5000 ms.
  await new Promise((r) => setTimeout(r, 2400));
  assert.ok(stats <= 4, `expected backed-off stats <= 4, got ${stats}`);

  // External append still arrives promptly via fs.watch.
  const firstAppend = waitEvent();
  fs.appendFileSync(file, "live-one\n");
  const ev1 = await firstAppend;
  assert.equal(ev1.kind, "append");
  assert.equal(ev1.text, "live-one\n");

  // Closing and recreating with follower.baseline() resumes after settle without duplicating live-one.
  const savedBaseline = first.baseline();
  first.close();
  fs.appendFileSync(file, "while-settled\n");

  const reopenedEvents = [];
  let notifyReopen = null;
  reopened = createFollower(file, {
    baseline: savedBaseline,
    pollMs: 40,
    debounceMs: 10,
    onEvent: (ev) => {
      reopenedEvents.push(ev);
      if (notifyReopen) {
        const fn = notifyReopen;
        notifyReopen = null;
        fn(ev);
      }
    },
  });
  const ev2 = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for reopen append")), 5000);
    if (reopenedEvents.length) {
      clearTimeout(timer);
      resolve(reopenedEvents[0]);
      return;
    }
    notifyReopen = (ev) => {
      clearTimeout(timer);
      resolve(ev);
    };
  });
  assert.equal(ev2.kind, "append");
  assert.equal(ev2.text, "while-settled\n");
  assert.equal(reopenedEvents.length, 1);
});

async function waitFor(pred, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = pred();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test("UTF-8 and UTF-16 partial characters survive append -> settle -> reopen and pause without corruption or idle rereads", async (t) => {
  const fsp = require("node:fs/promises");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-partial-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  // UTF-8 "ø" split across settle/reopen + idle check confirms zero repeated opens while partial byte sits at EOF.
  const f8 = path.join(directory, "split-utf8.log");
  fs.writeFileSync(f8, "x\n", "utf8");
  const init8 = await readTextFile(f8);
  const ev8a = [];
  const fol8a = createFollower(f8, {
    baseline: init8.baseline,
    pollMs: 40,
    debounceMs: 10,
    onEvent: (e) => ev8a.push(e),
  });
  t.after(() => fol8a.close());
  await new Promise((r) => setTimeout(r, 60));

  const ø = Buffer.from("ø\n", "utf8");
  fs.appendFileSync(f8, Buffer.concat([Buffer.from("hi\n"), ø.subarray(0, 1)]));
  await waitFor(() => ev8a.length === 1);
  assert.equal(ev8a[0].kind, "append");
  assert.equal(ev8a[0].text, "hi\n");
  assert.equal(fol8a.baseline().size, 5, "baseline stays at complete character boundary");

  // Verify idle follow does not keep opening the file while the trailing byte remains incomplete.
  let partialOpens = 0;
  const origOpen = fsp.open;
  fsp.open = function (...args) {
    partialOpens++;
    return origOpen.apply(this, args);
  };
  await new Promise((r) => setTimeout(r, 220));
  fsp.open = origOpen;
  assert.equal(partialOpens, 0, "no repeated opens on idle partial trailing byte");

  const saved8 = fol8a.baseline();
  fol8a.close();
  fs.appendFileSync(f8, ø.subarray(1));

  const ev8b = [];
  const fol8b = createFollower(f8, {
    baseline: saved8,
    pollMs: 40,
    debounceMs: 10,
    onEvent: (e) => ev8b.push(e),
  });
  t.after(() => fol8b.close());
  await waitFor(() => ev8b.length >= 1);
  assert.equal(ev8b[0].kind, "append");
  assert.equal(ev8b[0].text, "ø\n");

  // 4-byte UTF-8 "🌟" written 1 byte at a time across setPaused toggles.
  const star8 = Buffer.from("🌟\n", "utf8");
  for (let i = 0; i < 3; i++) {
    fol8b.setPaused(true);
    fs.appendFileSync(f8, star8.subarray(i, i + 1));
    fol8b.setPaused(false);
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.equal(ev8b.length, 1);
  fs.appendFileSync(f8, star8.subarray(3));
  await waitFor(() => ev8b.length >= 2);
  assert.equal(ev8b[1].text, "🌟\n");

  // UTF-16 LE & BE odd-byte split and surrogate-pair split across settle/reopen.
  for (const label of ["UTF-16 LE", "UTF-16 BE"]) {
    const f16 = path.join(directory, `split-${label.replace(/\s+/g, "-")}.log`);
    fs.writeFileSync(f16, encodeText("a\n", label, "LF"));
    const init16 = await readTextFile(f16);
    const ev16a = [];
    const fol16a = createFollower(f16, {
      baseline: init16.baseline,
      pollMs: 40,
      debounceMs: 10,
      onEvent: (e) => ev16a.push(e),
    });
    t.after(() => fol16a.close());
    await new Promise((r) => setTimeout(r, 60));

    // Odd-byte split
    const payload = encodeText("b\nc\n", label, "LF").subarray(bomLength(label));
    fs.appendFileSync(f16, payload.subarray(0, 1));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(ev16a.length, 0);
    const savedOdd = fol16a.baseline();
    assert.equal(savedOdd.size % 2, 0, `${label} baseline stays even-aligned`);
    fol16a.close();

    fs.appendFileSync(f16, payload.subarray(1));
    const ev16b = [];
    const fol16b = createFollower(f16, {
      baseline: savedOdd,
      pollMs: 40,
      debounceMs: 10,
      onEvent: (e) => ev16b.push(e),
    });
    t.after(() => fol16b.close());
    await waitFor(() => ev16b.length >= 1);
    assert.equal(ev16b[0].kind, "append");
    assert.equal(ev16b[0].text, "b\nc\n");

    // Surrogate-pair split (high surrogate + 1st byte of low surrogate = 3 bytes!)
    const star16 = encodeText("🌟\n", label, "LF").subarray(bomLength(label));
    fs.appendFileSync(f16, star16.subarray(0, 3));
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(ev16b.length, 1);
    const savedSur = fol16b.baseline();
    assert.equal(savedSur.size % 2, 0);
    fol16b.close();

    fs.appendFileSync(f16, star16.subarray(3));
    const ev16c = [];
    const fol16c = createFollower(f16, {
      baseline: savedSur,
      pollMs: 40,
      debounceMs: 10,
      onEvent: (e) => ev16c.push(e),
    });
    t.after(() => fol16c.close());
    await waitFor(() => ev16c.length >= 1);
    assert.equal(ev16c[0].kind, "append");
    assert.equal(ev16c[0].text, "🌟\n");
  }
});

test("BOM-only files overwritten by larger BOM-less text emit replace, while genuine appends emit append", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-bom-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const cases = [
    { name: "bom8.txt", bom: Buffer.from([0xef, 0xbb, 0xbf]), overwrite: "ABCDEF\n" },
    { name: "bom16le.txt", bom: Buffer.from([0xff, 0xfe]), overwrite: "hello world\n" },
    { name: "bom16be.txt", bom: Buffer.from([0xfe, 0xff]), overwrite: "hello world\n" },
  ];
  for (const c of cases) {
    const file = path.join(directory, c.name);
    fs.writeFileSync(file, c.bom);
    const init = await readTextFile(file);
    const evs = [];
    const fol = createFollower(file, {
      baseline: init.baseline,
      pollMs: 40,
      debounceMs: 10,
      onEvent: (e) => evs.push(e),
    });
    t.after(() => fol.close());
    await new Promise((r) => setTimeout(r, 50));

    fs.writeFileSync(file, c.overwrite, "utf8");
    await waitFor(() => evs.length >= 1);
    assert.equal(evs[0].kind, "replace", `${c.name} overwrite must replace`);
    assert.equal(evs[0].text, c.overwrite, `${c.name} must not drop prefix or decode mojibake`);
  }

  // Genuine append after BOM-only file still emits append cleanly.
  const bomAppend = path.join(directory, "bom8-append.txt");
  fs.writeFileSync(bomAppend, Buffer.from([0xef, 0xbb, 0xbf]));
  const initApp = await readTextFile(bomAppend);
  const appEvs = [];
  const folApp = createFollower(bomAppend, {
    baseline: initApp.baseline,
    pollMs: 40,
    debounceMs: 10,
    onEvent: (e) => appEvs.push(e),
  });
  t.after(() => folApp.close());
  await new Promise((r) => setTimeout(r, 50));
  fs.appendFileSync(bomAppend, "appended\n", "utf8");
  await waitFor(() => appEvs.length >= 1);
  assert.equal(appEvs[0].kind, "append");
  assert.equal(appEvs[0].text, "appended\n");
});

test(">50 MB BOM-less UTF-8 file ending mid-character repairs on append without CP1252 mojibake", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-partial-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const huge = path.join(directory, "huge-split-both.log");
  const star = Buffer.from("🌟", "utf8");
  const é = Buffer.from("é", "utf8");
  const h = fs.openSync(huge, "w");
  try {
    const block = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 51; i++) fs.writeSync(h, block);
    const total = 51 * 1024 * 1024;
    const tailOffset = total - 5 * 1024 * 1024;
    fs.writeSync(h, é, 0, 2, tailOffset - 1);
    fs.writeSync(h, é, 0, 2, tailOffset + 1000);
    fs.writeSync(h, star.subarray(0, 2), 0, 2, total - 2);
  } finally {
    fs.closeSync(h);
  }

  const { result, baseline } = await readTextFile(huge);
  assert.equal(result.encoding, "UTF-8");
  assert.equal(baseline.incomplete, true);

  const events = [];
  const follower = createFollower(huge, {
    baseline,
    pollMs: 40,
    debounceMs: 10,
    onEvent: (e) => events.push(e),
  });
  t.after(() => follower.close());
  await new Promise((r) => setTimeout(r, 50));

  fs.appendFileSync(huge, Buffer.concat([star.subarray(2), Buffer.from("\nBlåbær\n", "utf8")]));
  await waitFor(() => events.length >= 1);
  assert.equal(events[0].kind, "replace");
  assert.ok(events[0].text.endsWith("🌟\nBlåbær\n"));

  fs.appendFileSync(huge, Buffer.from("Mer æøå\n", "utf8"));
  await waitFor(() => events.length >= 2);
  assert.equal(events[1].kind, "append");
  assert.equal(events[1].text, "Mer æøå\n");
});

test("reopened follower reconciles immediately, preserves removed state, clears debounce on rebase, and detects a same-size overwrite after rename", async (t) => {
  const fsp = require("node:fs/promises");
  // The rename hook below compares against the canonical path used by writeTextFile.
  const tempRoot = fs.realpathSync.native(os.tmpdir());
  const directory = fs.mkdtempSync(path.join(tempRoot, "joty-follow-reopen-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  // immediate reconciliation even with production pollMs = 1000.
  const f5 = path.join(directory, "settle-fast.log");
  fs.writeFileSync(f5, "line1\n", "utf8");
  const init5 = await readTextFile(f5);
  fs.appendFileSync(f5, "while-settled\n", "utf8");
  const ev5 = [];
  const t0 = Date.now();
  const fol5 = createFollower(f5, {
    baseline: init5.baseline,
    pollMs: 1000,
    onEvent: (e) => ev5.push({ ...e, elapsed: Date.now() - t0 }),
  });
  t.after(() => fol5.close());
  await waitFor(() => ev5.length >= 1, 1000);
  assert.equal(ev5[0].kind, "append");
  assert.equal(ev5[0].text, "while-settled\n");
  assert.ok(ev5[0].elapsed < 400, `expected immediate reopen reconcile, got ${ev5[0].elapsed}ms`);

  // rebase() clears armed debounce so no redundant stat fires.
  const f6 = path.join(directory, "debounce.log");
  fs.writeFileSync(f6, "one\n", "utf8");
  const init6 = await readTextFile(f6);
  const fol6 = createFollower(f6, {
    baseline: init6.baseline,
    pollMs: 5000,
    debounceMs: 120,
    onEvent: () => {},
  });
  t.after(() => fol6.close());
  await new Promise((r) => setTimeout(r, 60));
  const written6 = await writeTextFile(f6, "one\ntwo\n", { encoding: "UTF-8", eol: "LF" });
  await new Promise((r) => setTimeout(r, 20));
  let statsAfterRebase = 0;
  const origStat = fsp.stat;
  fsp.stat = function (...args) {
    statsAfterRebase++;
    return origStat.apply(this, args);
  };
  t.after(() => {
    fsp.stat = origStat;
  });
  fol6.rebase(written6.baseline);
  await new Promise((r) => setTimeout(r, 220));
  fsp.stat = origStat;
  assert.equal(statsAfterRebase, 0, "armed debounce must be cancelled by rebase()");

  // removed state persists in baseline() across close/reopen without duplicate removed events.
  const f10 = path.join(directory, "deleted.log");
  fs.writeFileSync(f10, "gone\n", "utf8");
  const init10 = await readTextFile(f10);
  const ev10a = [];
  const fol10a = createFollower(f10, {
    baseline: init10.baseline,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => ev10a.push(e),
  });
  t.after(() => fol10a.close());
  fs.rmSync(f10);
  await waitFor(() => ev10a.length >= 1);
  assert.equal(ev10a[0].kind, "removed");
  const savedRemoved = fol10a.baseline();
  assert.equal(savedRemoved.removed, true);
  fol10a.close();

  const ev10b = [];
  const fol10b = createFollower(f10, {
    baseline: savedRemoved,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => ev10b.push(e),
  });
  t.after(() => fol10b.close());
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ev10b.length, 0, "no duplicate removed event on reopen");
  fs.writeFileSync(f10, "recreated\n", "utf8");
  await waitFor(() => ev10b.length >= 1);
  assert.equal(ev10b[0].kind, "replace");
  assert.equal(ev10b[0].text, "recreated\n");

  // external same-size overwrite right after rename is detected by follower.
  const f2 = path.join(directory, "b2.txt");
  fs.writeFileSync(f2, "000000\n", "utf8");
  const origRename = fsp.rename;
  let injected = false;
  fsp.rename = async function (src, dst) {
    await origRename.call(this, src, dst);
    if (!injected && path.resolve(String(dst)).toLowerCase() === path.resolve(f2).toLowerCase()) {
      injected = true;
      fs.writeFileSync(f2, "EXTRNL\n", "utf8");
      const changed = new Date("2000-01-01T00:00:01Z");
      fs.utimesSync(f2, changed, changed);
    }
  };
  t.after(() => {
    fsp.rename = origRename;
  });
  const written2 = await writeTextFile(f2, "JOTY!!\n", { encoding: "UTF-8", eol: "LF" });
  fsp.rename = origRename;
  assert.ok(injected, "the rename hook must simulate the external write");

  const ev2 = [];
  const fol2 = createFollower(f2, {
    baseline: written2.baseline,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => ev2.push(e),
  });
  t.after(() => fol2.close());
  await waitFor(() => ev2.length >= 1);
  assert.equal(ev2[0].kind, "replace");
  assert.equal(ev2[0].text, "EXTRNL\n");
});

test("CP1252 integrity across pause/resume and close/reopen, shared per-dir fs.watch, and reconcileOnMissingBaseline", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "joty-follow-shared-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  // CP1252 across pause & settle/reopen.
  const cp = path.join(directory, "cp1252.log");
  fs.writeFileSync(cp, Buffer.from([0x42, 0x6c, 0xe5, 0x0a])); // "Blå\n"
  const initCp = await readTextFile(cp);
  assert.equal(initCp.result.encoding, "Windows-1252");
  const cpEvs = [];
  const cpFol = createFollower(cp, {
    baseline: initCp.baseline,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => cpEvs.push(e),
  });
  t.after(() => cpFol.close());
  cpFol.setPaused(true);
  fs.appendFileSync(cp, Buffer.from([0xff, 0x80, 0x0a])); // "ÿ€\n"
  cpFol.setPaused(false);
  await waitFor(() => cpEvs.length >= 1);
  assert.equal(cpEvs[0].text, "ÿ€\n");
  const savedCp = cpFol.baseline();
  cpFol.close();
  fs.appendFileSync(cp, Buffer.from([0x62, 0xe6, 0x72, 0x0a])); // "bær\n"
  const cpEvs2 = [];
  const cpFol2 = createFollower(cp, {
    baseline: savedCp,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => cpEvs2.push(e),
  });
  t.after(() => cpFol2.close());
  await waitFor(() => cpEvs2.length >= 1);
  assert.equal(cpEvs2[0].kind, "append");
  assert.equal(cpEvs2[0].text, "bær\n");
  cpFol2.close();

  // Shared per-directory fs.watch: 12 followers in one directory open only 1 OS watcher handle.
  const sub = path.join(directory, "many");
  fs.mkdirSync(sub);
  let watchOpens = 0;
  let watchCloses = 0;
  const origWatch = fs.watch;
  fs.watch = function (...args) {
    watchOpens++;
    const w = origWatch.apply(this, args);
    const origClose = w.close.bind(w);
    w.close = () => {
      watchCloses++;
      return origClose();
    };
    return w;
  };
  t.after(() => {
    fs.watch = origWatch;
  });

  const manyFollowers = [];
  const manyEvents = [];
  for (let i = 0; i < 12; i++) {
    const f = path.join(sub, `f-${i}.log`);
    fs.writeFileSync(f, `init-${i}\n`, "utf8");
    const { baseline } = await readTextFile(f);
    const evs = [];
    manyEvents.push(evs);
    manyFollowers.push(
      createFollower(f, {
        baseline,
        pollMs: 5000,
        debounceMs: 15,
        onEvent: (e) => evs.push(e),
      }),
    );
  }
  assert.equal(watchOpens, 1, "12 files in same directory share 1 fs.watch handle");
  fs.appendFileSync(path.join(sub, "f-7.log"), "hello-7\n", "utf8");
  await waitFor(() => manyEvents[7].length >= 1);
  assert.equal(manyEvents[7][0].text, "hello-7\n");
  for (let i = 0; i < 12; i++) {
    if (i !== 7) assert.equal(manyEvents[i].length, 0);
  }
  for (const fol of manyFollowers) fol.close();
  assert.equal(watchCloses, 1, "shared directory watcher closes when last follower closes");
  fs.watch = origWatch;

  // reconcileOnMissingBaseline: emits replace on attach (and removed once if missing).
  const missing = path.join(directory, "evicted.log");
  const missEvs = [];
  const missFol = createFollower(missing, {
    reconcileOnMissingBaseline: true,
    pollMs: 30,
    debounceMs: 10,
    onEvent: (e) => missEvs.push(e),
  });
  t.after(() => missFol.close());
  await waitFor(() => missEvs.length >= 1);
  assert.equal(missEvs[0].kind, "removed");
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(missEvs.length, 1, "does not duplicate removed while still missing");
  fs.writeFileSync(missing, "arrived\n", "utf8");
  await waitFor(() => missEvs.length >= 2);
  assert.equal(missEvs[1].kind, "replace");
  assert.equal(missEvs[1].text, "arrived\n");
});
