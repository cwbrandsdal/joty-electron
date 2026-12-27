// Follows a text file on disk for a file sheet: appended bytes become
// "append" events, truncation/rotation/rewrites become "replace", deletion
// becomes "removed". fs.watch is only a hint on Windows (it coalesces events
// and loses track of renamed files), so the parent directory is watched and
// a periodic stat reconciles whatever the watcher missed.
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const {
  LARGE_FILE_BYTES,
  TAIL_BYTES,
  PROBE_BYTES,
  bomLength,
  decode,
  detectEncoding,
  incompleteTailLength,
  normalizeNewlines,
  probeHash,
  readRange,
  readTextFile,
} = require("./text-files.cjs");

const EMPTY_PROBE = probeHash(Buffer.alloc(0));
const FOLLOW_READ_OPTS = { checkWritable: false, resolvePath: false };
/** Appends larger than this are sent as a replace (which bounds huge files). */
const MAX_APPEND_BYTES = 8 * 1024 * 1024;

// Share one fs.watch handle per parent directory across followers so opening
// many files in the same folder uses a single OS watcher and dispatches in O(1).
const dirWatchers = new Map();

function subscribeDirectory(filePath, onChange, onError) {
  const dir = path.resolve(path.dirname(filePath));
  const dirKey = process.platform === "win32" ? dir.toLowerCase() : dir;
  const name = path.basename(filePath);
  const nameKey = process.platform === "win32" ? name.toLowerCase() : name;

  let entry = dirWatchers.get(dirKey);
  if (!entry) {
    let watcher;
    try {
      watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
        if (!filename) {
          for (const sub of [...entry.all]) sub.onChange();
          return;
        }
        const key =
          process.platform === "win32" ? String(filename).toLowerCase() : String(filename);
        const targets = entry.byName.get(key);
        if (targets) for (const sub of [...targets]) sub.onChange();
      });
    } catch {
      return null;
    }
    entry = { watcher, byName: new Map(), all: new Set() };
    dirWatchers.set(dirKey, entry);
    watcher.on("error", () => {
      if (dirWatchers.get(dirKey) === entry) dirWatchers.delete(dirKey);
      watcher.close();
      for (const sub of [...entry.all]) sub.onError();
      entry.all.clear();
      entry.byName.clear();
    });
  }

  const sub = { onChange, onError };
  let bucket = entry.byName.get(nameKey);
  if (!bucket) {
    bucket = new Set();
    entry.byName.set(nameKey, bucket);
  }
  bucket.add(sub);
  entry.all.add(sub);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    entry.all.delete(sub);
    const set = entry.byName.get(nameKey);
    if (set) {
      set.delete(sub);
      if (!set.size) entry.byName.delete(nameKey);
    }
    if (!entry.all.size) {
      if (dirWatchers.get(dirKey) === entry) dirWatchers.delete(dirKey);
      entry.watcher.close();
    }
  };
}

/**
 * What happened between the baseline and a new stat.
 * `tailUnchanged` says whether the bytes the baseline ended with are still there.
 */
function classifyChange(base, stat, tailUnchanged) {
  if (!stat) return "removed";
  if (base.ino && stat.ino && base.ino !== stat.ino) return "replace";
  if (stat.size < base.size) return "replace";
  if (stat.size > base.size) {
    if (!tailUnchanged) return "replace";
    return stat.size - base.size > MAX_APPEND_BYTES ? "replace" : "append";
  }
  // An unchanged tail only proves a touch if we sampled the entire file.
  if (stat.mtimeMs !== base.mtimeMs) return tailUnchanged && !base.probeStart ? "touch" : "replace";
  return "none";
}

async function statOrNull(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
}

/**
 * Start following `filePath`. `baseline` (from readTextFile) is what the
 * renderer already has; without one the current file is taken as the start
 * (or emitted as a replace when `reconcileOnMissingBaseline` is true).
 * Returns { setPaused(paused), beginWrite(), endWrite(rebased), baseline(), rebase(baseline), close() }.
 */
const QUIET_TICKS_BEFORE_BACKOFF = 3;

function createFollower(
  filePath,
  {
    baseline,
    onEvent,
    pollMs = 1000,
    idlePollMs,
    debounceMs = 120,
    paused = false,
    reconcileOnMissingBaseline = false,
  },
) {
  // When fs.watch is healthy and the file has been quiet, back off fallback
  // stat polling to cut idle disk stats while keeping fallback latency bounded.
  const quietPollMs = idlePollMs ?? (pollMs >= 500 ? Math.max(pollMs, 5_000) : pollMs);
  let base = baseline ? { ...baseline } : null;
  let removed = !!baseline?.removed;
  // When an append ends mid-character, base stays at the last complete boundary
  // while seenStat remembers the full on-disk stat so idle polls do not re-read.
  let seenStat = null;
  let closed = false;
  let isPaused = !!paused;
  let writeDepth = 0;
  let changedDuringWrite = false;
  let generation = 0;
  let running = false;
  let again = false;
  let quietTicks = 0;
  let debounce = null;
  let pollTimer = null;
  let watchRelease = null;

  function emit(event) {
    if (!closed) onEvent(event);
  }

  async function replace(gen) {
    const { result, baseline: next } = await readTextFile(filePath, { resolvePath: false });
    if (gen !== generation || closed) return;
    base = next;
    removed = false;
    seenStat = null;
    const { text, size, mtimeMs, encoding, eol, truncated, readOnly } = result;
    emit({ kind: "replace", text, size, mtimeMs, encoding, eol, truncated, readOnly });
  }

  async function check() {
    const gen = generation;
    if (!base) {
      const stat = await statOrNull(filePath);
      if (gen !== generation || closed) return;
      if (!stat) {
        if (reconcileOnMissingBaseline && !removed) {
          removed = true;
          seenStat = null;
          quietTicks = 0;
          emit({ kind: "removed" });
        } else {
          quietTicks++;
        }
        return;
      }
      if (reconcileOnMissingBaseline) {
        removed = false;
        seenStat = null;
        quietTicks = 0;
        await replace(gen);
        return;
      }
      const { baseline: next } = await readTextFile(filePath, FOLLOW_READ_OPTS);
      if (gen === generation && !closed) {
        base = next;
        removed = false;
        seenStat = null;
        quietTicks = 0;
      }
      return;
    }
    const stat = await statOrNull(filePath);
    if (gen !== generation || closed) return;
    if (!stat) {
      if (!removed) {
        removed = true;
        seenStat = null;
        quietTicks = 0;
        emit({ kind: "removed" });
      } else {
        quietTicks++;
      }
      return;
    }
    if (removed) {
      removed = false;
      seenStat = null;
      quietTicks = 0;
      await replace(gen);
      return;
    }
    if (
      (seenStat &&
        stat.size === seenStat.size &&
        stat.mtimeMs === seenStat.mtimeMs &&
        stat.ino === seenStat.ino) ||
      (!seenStat &&
        stat.size === base.size &&
        stat.mtimeMs === base.mtimeMs &&
        stat.ino === base.ino)
    ) {
      quietTicks++;
      return;
    }
    quietTicks = 0;
    // Rotation, truncation, oversized growth, or a mismatched empty baseline
    // always replace; skip opening and probing the file before readTextFile.
    const earlyKind = classifyChange(
      base,
      stat,
      base.size === 0 ? EMPTY_PROBE === base.probe : true,
    );
    // Enter read-only tail mode when crossing the limit. Refresh it only
    // after another window's worth of appends, keeping small deltas cheap.
    const rollTail =
      stat.size > LARGE_FILE_BYTES &&
      (base.tailFrom == null || stat.size - base.tailFrom > 2 * TAIL_BYTES);
    if (earlyKind === "replace" || (earlyKind === "append" && (base.incomplete || rollTail))) {
      await replace(gen);
      return;
    }
    if (base.size === 0 && earlyKind === "touch") {
      base = { ...base, mtimeMs: stat.mtimeMs, ino: stat.ino };
      seenStat = null;
      return;
    }

    // Coalesce old-tail probe, appended bytes, and new-tail probe into a single
    // positional read; close the handle before replacing.
    const readStart =
      base.size === 0 ? 0 : Math.min(base.probeStart, Math.max(0, base.size - PROBE_BYTES));
    let needReplace = false;
    const handle = await fsp.open(filePath, "r");
    try {
      if (gen !== generation || closed) return;
      const combined = await readRange(handle, readStart, stat.size - readStart);
      if (gen !== generation || closed) return;
      const oldProbeEnd = base.size - readStart;
      const unchanged =
        base.size === 0 ||
        (combined.length >= oldProbeEnd &&
          probeHash(combined.subarray(base.probeStart - readStart, oldProbeEnd)) === base.probe);
      const kind = classifyChange(base, stat, unchanged);
      // A newly created file may have been empty or contain only the first
      // byte of a BOM when opened. Recheck while this read includes its start.
      const newEncoding =
        kind === "append" &&
        base.size < 3 &&
        detectEncoding(combined, combined, { cut: true }) !== base.encoding;
      if (kind === "replace" || newEncoding) {
        needReplace = true;
      } else if (kind === "append") {
        const start = Math.max(base.size, bomLength(base.encoding));
        const end = readStart + combined.length;
        if (end < start) {
          needReplace = true;
        } else {
          const delta = combined.subarray(start - readStart);
          // Hold back any incomplete trailing UTF-8/UTF-16 character so base
          // always stays on a clean character boundary across settle/reopen.
          const tail = incompleteTailLength(delta, base.encoding);
          const completeLen = delta.length - tail;
          const committedEnd = start + completeLen;
          seenStat =
            tail > 0 && end === stat.size
              ? { size: end, mtimeMs: stat.mtimeMs, ino: stat.ino }
              : null;
          if (completeLen > 0) {
            let raw = decode(delta.subarray(0, completeLen), base.encoding);
            // The previous chunk ended in CR, already sent as a newline: a LF now
            // completes that CRLF rather than starting another line.
            const consumedCr = base.pendingCr && raw.startsWith("\n");
            if (consumedCr) raw = raw.slice(1);
            const probeStart = Math.max(0, committedEnd - PROBE_BYTES);
            const probeBytes = combined.subarray(probeStart - readStart, committedEnd - readStart);
            base = {
              ...base,
              size: committedEnd,
              mtimeMs: stat.mtimeMs,
              ino: stat.ino,
              probeStart,
              probe: probeBytes.length === 0 ? EMPTY_PROBE : probeHash(probeBytes),
              incomplete: false,
              pendingCr: raw.length ? raw.endsWith("\r") : consumedCr ? false : base.pendingCr,
            };
            if (raw) {
              emit({
                kind: "append",
                text: normalizeNewlines(raw),
                size: committedEnd,
                mtimeMs: stat.mtimeMs,
              });
            }
          }
        }
      } else if (kind === "touch") {
        base = { ...base, mtimeMs: stat.mtimeMs, ino: stat.ino };
        seenStat = null;
      }
    } finally {
      await handle.close();
    }
    if (needReplace && gen === generation && !closed) await replace(gen);
  }

  async function run() {
    if (closed || isPaused || writeDepth > 0) return;
    if (running) {
      again = true;
      return;
    }
    clearTimeout(pollTimer);
    pollTimer = null;
    running = true;
    try {
      do {
        again = false;
        await check();
      } while (again && !closed && !isPaused && writeDepth === 0);
    } catch {
      // Locked or briefly unreadable (an editor mid-save): the next poll retries.
    } finally {
      running = false;
      if (!closed && !isPaused && writeDepth === 0) schedulePoll();
    }
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (closed || isPaused || writeDepth > 0) return;
    const delay = watchRelease && quietTicks >= QUIET_TICKS_BEFORE_BACKOFF ? quietPollMs : pollMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void run();
    }, delay);
    pollTimer.unref?.();
  }

  function schedule() {
    if (closed) return;
    quietTicks = 0;
    if (writeDepth > 0) {
      changedDuringWrite = true;
      return;
    }
    if (isPaused) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      if (closed || isPaused || writeDepth > 0) return;
      void run();
    }, debounceMs);
  }

  watchRelease = subscribeDirectory(
    filePath,
    () => schedule(),
    () => {
      watchRelease = null;
      schedulePoll();
    },
  );
  // Reconcile immediately when active so reopened settled sheets catch changes
  // made while unwatched without waiting for pollMs.
  if (!isPaused && writeDepth === 0) void run();

  return {
    /** Pause fallback stat polling while the window is hidden; reconcile immediately on resume. */
    setPaused(next) {
      const want = !!next;
      if (want === isPaused || closed) return;
      isPaused = want;
      if (isPaused) {
        clearTimeout(debounce);
        debounce = null;
        clearTimeout(pollTimer);
        pollTimer = null;
      } else if (writeDepth === 0) {
        quietTicks = 0;
        void run();
      }
    },
    /** Suppress follow checks while Joty's own atomic write is in flight. */
    beginWrite() {
      if (closed) return;
      writeDepth++;
      generation++;
      clearTimeout(debounce);
      debounce = null;
      clearTimeout(pollTimer);
      pollTimer = null;
    },
    /** Resume following after Joty's own write completes. */
    endWrite(rebased = false) {
      if (writeDepth > 0) writeDepth--;
      if (writeDepth > 0 || closed) return;
      const sawChange = changedDuringWrite;
      changedDuringWrite = false;
      if (isPaused) return;
      if (!rebased && sawChange) void run();
      else schedulePoll();
    },
    /** Current baseline matching the last emitted state (used across settle/reopen). */
    baseline() {
      if (!base) {
        return removed
          ? {
              size: 0,
              mtimeMs: 0,
              ino: 0,
              encoding: "UTF-8",
              probeStart: 0,
              probe: EMPTY_PROBE,
              incomplete: true,
              pendingCr: false,
              removed: true,
            }
          : null;
      }
      return removed ? { ...base, removed: true } : { ...base, removed: false };
    },
    /** The renderer now has this content (it re-read or wrote the file). */
    rebase(next) {
      generation++;
      base = next ? { ...next } : null;
      removed = !!next?.removed;
      seenStat = null;
      quietTicks = 0;
      clearTimeout(debounce);
      debounce = null;
      if (!closed && !isPaused && writeDepth === 0) schedulePoll();
    },
    close() {
      closed = true;
      clearTimeout(debounce);
      debounce = null;
      clearTimeout(pollTimer);
      pollTimer = null;
      watchRelease?.();
      watchRelease = null;
    },
  };
}

module.exports = { classifyChange, createFollower, MAX_APPEND_BYTES };
