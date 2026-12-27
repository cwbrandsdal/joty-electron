// Unit tests for screen-clip coordinate mapping and cropping without a full-screen
// PNG roundtrip, using a mock Electron `nativeImage` that mirrors Chromium's
// ImageSkiaRep semantics (floored DIP sizing, multi-rep selection, raw BGRA bitmaps).
const { test } = require("node:test");
const assert = require("node:assert/strict");

const PNG_MAGIC = Buffer.from("FAKEPNG:");
const stats = {
  createFromBitmapCalls: 0,
  createFromBufferCalls: 0,
  lastCreateFromBitmapOpts: null,
};

function encodeFakePng(width, height, bitmap) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  return Buffer.concat([PNG_MAGIC, header, bitmap]);
}

function decodeFakePng(buf) {
  assert.ok(buf.length >= PNG_MAGIC.length + 8, "valid fake PNG header");
  assert.ok(buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC), "fake PNG magic");
  const width = buf.readUInt32BE(PNG_MAGIC.length);
  const height = buf.readUInt32BE(PNG_MAGIC.length + 4);
  const bitmap = buf.subarray(PNG_MAGIC.length + 8);
  assert.equal(bitmap.length, width * height * 4, "fake PNG pixel byte length");
  return { width, height, bitmap };
}

function sliceBitmap(src, srcW, rect) {
  const rowBytes = rect.width * 4;
  const srcStride = srcW * 4;
  const out = Buffer.allocUnsafe(rowBytes * rect.height);
  for (let y = 0; y < rect.height; y++) {
    const start = (rect.y + y) * srcStride + rect.x * 4;
    src.copy(out, y * rowBytes, start, start + rowBytes);
  }
  return out;
}

function makeFakeNativeImage(reps) {
  // reps: Array<{ scaleFactor: number, width: number, height: number, bitmap: Buffer }>
  // Insertion order is preserved in getScaleFactors(), matching Electron 43.
  const calls = { toPNG: 0, toBitmap: 0, crop: 0, lastCropRect: null };

  const pickRep = (targetScale = 1) => {
    if (!reps.length) return null;
    let best = reps[0];
    let bestDiff = Math.abs(best.scaleFactor - targetScale);
    for (let i = 1; i < reps.length; i++) {
      const diff = Math.abs(reps[i].scaleFactor - targetScale);
      if (diff < bestDiff) {
        best = reps[i];
        bestDiff = diff;
      }
    }
    return best;
  };

  return {
    calls,
    isEmpty: () => reps.length === 0 || reps.every((r) => r.width <= 0 || r.height <= 0),
    getScaleFactors: () => reps.map((r) => r.scaleFactor),
    getSize: (scaleFactor) => {
      const rep = pickRep(scaleFactor ?? 1);
      if (!rep) return { width: 0, height: 0 };
      // Chromium gfx::ImageSkiaRep::GetWidth/GetHeight truncates px / scale.
      return {
        width: Math.floor(rep.width / rep.scaleFactor),
        height: Math.floor(rep.height / rep.scaleFactor),
      };
    },
    toBitmap: (opts) => {
      calls.toBitmap++;
      const rep = pickRep(opts?.scaleFactor ?? 1);
      return rep ? Buffer.from(rep.bitmap) : Buffer.alloc(0);
    },
    toPNG: (opts) => {
      calls.toPNG++;
      const rep = pickRep(opts?.scaleFactor ?? 1);
      return rep ? encodeFakePng(rep.width, rep.height, rep.bitmap) : Buffer.alloc(0);
    },
    crop: (rect) => {
      calls.crop++;
      calls.lastCropRect = { ...rect };
      if (!reps.length) return makeFakeNativeImage([]);
      const croppedReps = reps.map((rep) => {
        const x = Math.round(rect.x * rep.scaleFactor);
        const y = Math.round(rect.y * rep.scaleFactor);
        const width = Math.round(rect.width * rep.scaleFactor);
        const height = Math.round(rect.height * rep.scaleFactor);
        const clampedW = Math.max(0, Math.min(width, rep.width - x));
        const clampedH = Math.max(0, Math.min(height, rep.height - y));
        return {
          scaleFactor: rep.scaleFactor,
          width: clampedW,
          height: clampedH,
          bitmap:
            clampedW > 0 && clampedH > 0
              ? sliceBitmap(rep.bitmap, rep.width, { x, y, width: clampedW, height: clampedH })
              : Buffer.alloc(0),
        };
      });
      return makeFakeNativeImage(croppedReps);
    },
  };
}

const fakeNativeImageApi = {
  createEmpty: () => makeFakeNativeImage([]),
  createFromBitmap: (buffer, { width, height, scaleFactor = 1 }) => {
    stats.createFromBitmapCalls++;
    stats.lastCreateFromBitmapOpts = { width, height, scaleFactor };
    assert.equal(buffer.length, width * height * 4);
    return makeFakeNativeImage([{ scaleFactor, width, height, bitmap: Buffer.from(buffer) }]);
  },
  createFromBuffer: (buffer, { scaleFactor = 1 } = {}) => {
    stats.createFromBufferCalls++;
    if (!buffer.length) return makeFakeNativeImage([]);
    const { width, height, bitmap } = decodeFakePng(buffer);
    return makeFakeNativeImage([{ scaleFactor, width, height, bitmap: Buffer.from(bitmap) }]);
  },
};

function resetStats() {
  stats.createFromBitmapCalls = 0;
  stats.createFromBufferCalls = 0;
  stats.lastCreateFromBitmapOpts = null;
}

const electronPath = require.resolve("electron");
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    BrowserWindow: class {},
    desktopCapturer: {},
    ipcMain: { on() {}, removeListener() {} },
    nativeImage: fakeNativeImageApi,
    screen: {},
  },
};

const { cropToPng, pixelRect, validRect } = require("./screen-clip.cjs");

/** Distinct per-pixel BGRA pattern so any 1px shift or stride error fails immediately. */
function makePatternBitmap(width, height, { seed = 0, withAlpha = false } = {}) {
  const buf = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      buf[i] = (x * 7 + y * 13 + seed) & 255;
      buf[i + 1] = (x * 11 + y * 5 + seed * 3) & 255;
      buf[i + 2] = (x * 19 + y * 3 + seed * 7) & 255;
      buf[i + 3] = withAlpha ? (x * 17 + y * 23 + seed) & 255 : 255;
    }
  }
  return buf;
}

/** Reference implementation matching the original full-PNG-roundtrip behavior. */
function referenceCropToPng(image, display, rect) {
  const normalized = fakeNativeImageApi.createFromBuffer(image.toPNG(), { scaleFactor: 1 });
  const actual = normalized.getSize();
  const sx = actual.width / display.bounds.width;
  const sy = actual.height / display.bounds.height;
  const left = Math.max(0, Math.floor(rect.x * sx));
  const top = Math.max(0, Math.floor(rect.y * sy));
  const right = Math.min(actual.width, Math.ceil((rect.x + rect.width) * sx));
  const bottom = Math.min(actual.height, Math.ceil((rect.y + rect.height) * sy));
  if (right <= left || bottom <= top) return null;
  return normalized.crop({ x: left, y: top, width: right - left, height: bottom - top }).toPNG();
}

test("validRect clamps to display bounds and rejects invalid or tiny rects", () => {
  const bounds = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(validRect({ x: 10, y: 20, width: 100, height: 50 }, bounds), {
    x: 10,
    y: 20,
    width: 100,
    height: 50,
  });
  assert.deepEqual(validRect({ x: -10, y: -5, width: 50, height: 40 }, bounds), {
    x: 0,
    y: 0,
    width: 50,
    height: 40,
  });
  assert.deepEqual(validRect({ x: 1915, y: 1075, width: 20, height: 20 }, bounds), {
    x: 1915,
    y: 1075,
    width: 5,
    height: 5,
  });
  assert.deepEqual(validRect({ x: 0, y: 0, width: 2, height: 2 }, bounds), {
    x: 0,
    y: 0,
    width: 2,
    height: 2,
  });
  assert.equal(validRect({ x: 0, y: 0, width: 1.9, height: 10 }, bounds), null);
  assert.equal(validRect({ x: 1919, y: 0, width: 10, height: 10 }, bounds), null);
  assert.equal(validRect({ x: NaN, y: 0, width: 10, height: 10 }, bounds), null);
  assert.equal(validRect({ x: 0, y: 0, width: Infinity, height: 10 }, bounds), null);
  assert.equal(validRect(null, bounds), null);
});

test("pixelRect maps DIP rects across arbitrary scales, fractions and negative origins", () => {
  assert.deepEqual(
    pixelRect(
      3840,
      2160,
      { x: -2560, y: -400, width: 2560, height: 1440 },
      { x: 100.3, y: 200.7, width: 333.4, height: 222.9 },
    ),
    { x: 150, y: 301, width: 501, height: 335 },
  );
  assert.equal(
    pixelRect(
      0,
      100,
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 0, y: 0, width: 10, height: 10 },
    ),
    null,
  );
  assert.equal(
    pixelRect(
      100,
      100,
      { x: 0, y: 0, width: 0, height: 100 },
      { x: 0, y: 0, width: 10, height: 10 },
    ),
    null,
  );
  assert.equal(
    pixelRect(
      100,
      100,
      { x: 0, y: 0, width: 100, height: 100 },
      { x: 100, y: 0, width: 10, height: 10 },
    ),
    null,
  );
  assert.equal(
    pixelRect(
      100,
      100,
      { x: 0, y: 0, width: 100, height: 100 },
      { x: NaN, y: 0, width: 10, height: 10 },
    ),
    null,
  );
});

test("cropToPng crops single 1x captures directly without full-PNG roundtrip or full bitmap copy", () => {
  const cases = [
    {
      name: "1080p @1x",
      pxW: 192,
      pxH: 108,
      dispW: 192,
      dispH: 108,
      rect: { x: 15, y: 12, width: 50, height: 30 },
    },
    {
      name: "1440p @1.25x",
      pxW: 256,
      pxH: 144,
      dispW: 205,
      dispH: 115,
      rect: { x: 17.3, y: 21.8, width: 61.4, height: 43.2 },
    },
    {
      name: "4K @1.5x",
      pxW: 384,
      pxH: 216,
      dispW: 256,
      dispH: 144,
      rect: { x: 30, y: 20, width: 64, height: 40 },
    },
    {
      name: "4K @1.75x",
      pxW: 384,
      pxH: 216,
      dispW: 219,
      dispH: 123,
      rect: { x: 11.5, y: 7.25, width: 70.5, height: 45.75 },
    },
    {
      name: "4K @2x",
      pxW: 384,
      pxH: 216,
      dispW: 192,
      dispH: 108,
      rect: { x: 0, y: 0, width: 192, height: 108 },
    },
    {
      name: "odd 1x size",
      pxW: 137,
      pxH: 77,
      dispW: 91,
      dispH: 51,
      rect: { x: 89, y: 49, width: 2, height: 2 },
    },
    {
      name: "semi-transparent alpha",
      pxW: 120,
      pxH: 90,
      dispW: 120,
      dispH: 90,
      rect: { x: 11, y: 13, width: 47, height: 39 },
      withAlpha: true,
    },
  ];

  for (const c of cases) {
    resetStats();
    const raw = makePatternBitmap(c.pxW, c.pxH, { seed: c.pxW, withAlpha: c.withAlpha });
    const image = makeFakeNativeImage([
      { scaleFactor: 1, width: c.pxW, height: c.pxH, bitmap: raw },
    ]);
    const display = { bounds: { x: -c.dispW, y: 0, width: c.dispW, height: c.dispH } };

    const actual = cropToPng(image, display, c.rect);
    assert.equal(image.calls.toPNG, 0, `${c.name}: full-screen toPNG must not run`);
    assert.equal(image.calls.toBitmap, 0, `${c.name}: full-screen toBitmap must not run`);
    assert.equal(image.calls.crop, 1, `${c.name}: direct image.crop must run once`);
    assert.equal(stats.createFromBufferCalls, 0, `${c.name}: no createFromBuffer decode`);
    assert.equal(stats.createFromBitmapCalls, 0, `${c.name}: no createFromBitmap copy`);

    const expected = referenceCropToPng(image, display, c.rect);
    assert.ok(actual.equals(expected), `${c.name}: cropped PNG pixels must match reference`);
  }
});

test("cropToPng slices single non-1x HiDPI/Retina bitmaps directly when pixel dimensions match", () => {
  const cases = [
    {
      name: "320x180 @1.25x",
      pxW: 320,
      pxH: 180,
      scale: 1.25,
      dispW: 256,
      dispH: 144,
      rect: { x: 10, y: 8, width: 50, height: 30 },
    },
    {
      name: "384x216 @1.5x",
      pxW: 384,
      pxH: 216,
      scale: 1.5,
      dispW: 256,
      dispH: 144,
      rect: { x: 25.4, y: 19.6, width: 77.3, height: 48.9 },
    },
    {
      name: "240x128 @1.75x",
      pxW: 240,
      pxH: 128,
      scale: 1.75,
      dispW: 137,
      dispH: 73,
      rect: { x: 15, y: 10, width: 60, height: 40 },
    },
    {
      name: "384x216 @2x",
      pxW: 384,
      pxH: 216,
      scale: 2,
      dispW: 192,
      dispH: 108,
      rect: { x: 30, y: 20, width: 64, height: 40 },
      withAlpha: true,
    },
  ];

  for (const c of cases) {
    resetStats();
    const raw = makePatternBitmap(c.pxW, c.pxH, {
      seed: Math.round(c.scale * 10),
      withAlpha: c.withAlpha,
    });
    const image = makeFakeNativeImage([
      { scaleFactor: c.scale, width: c.pxW, height: c.pxH, bitmap: raw },
    ]);
    const display = { bounds: { x: 0, y: 0, width: c.dispW, height: c.dispH } };

    const actual = cropToPng(image, display, c.rect);
    assert.equal(image.calls.toPNG, 0, `${c.name}: full-screen toPNG must not run`);
    assert.equal(image.calls.toBitmap, 1, `${c.name}: bitmap extracted once`);
    assert.equal(stats.createFromBufferCalls, 0, `${c.name}: no createFromBuffer decode`);
    assert.equal(stats.createFromBitmapCalls, 1, `${c.name}: cropped bitmap built once`);
    assert.equal(stats.lastCreateFromBitmapOpts.scaleFactor, 1);

    const expected = referenceCropToPng(image, display, c.rect);
    assert.ok(actual.equals(expected), `${c.name}: sliced PNG pixels must match reference`);
  }
});

test("cropToPng safely falls back to PNG normalization on floored odd fractional-scale sizes", () => {
  // Chromium floors DIP size (e.g. floor(137/1.25)=109 -> round(109*1.25)=136 != 137).
  // Byte-length check must reject the fast path so rows are never sheared.
  const oddCases = [
    {
      name: "137x77 @1.25x",
      pxW: 137,
      pxH: 77,
      scale: 1.25,
      dispW: 110,
      dispH: 62,
      rect: { x: 10, y: 5, width: 40, height: 30 },
    },
    {
      name: "192x108 @2.25x",
      pxW: 192,
      pxH: 108,
      scale: 2.25,
      dispW: 85,
      dispH: 48,
      rect: { x: 10, y: 5, width: 40, height: 25 },
    },
    {
      name: "101x100 @1.75x",
      pxW: 101,
      pxH: 100,
      scale: 1.75,
      dispW: 58,
      dispH: 57,
      rect: { x: 5, y: 5, width: 30, height: 30 },
    },
    {
      name: "7x5 @2x",
      pxW: 7,
      pxH: 5,
      scale: 2,
      dispW: 4,
      dispH: 3,
      rect: { x: 1, y: 1, width: 2, height: 2 },
    },
  ];

  for (const c of oddCases) {
    resetStats();
    const raw = makePatternBitmap(c.pxW, c.pxH, { seed: c.pxW + c.pxH });
    const image = makeFakeNativeImage([
      { scaleFactor: c.scale, width: c.pxW, height: c.pxH, bitmap: raw },
    ]);
    const display = { bounds: { x: 0, y: 0, width: c.dispW, height: c.dispH } };

    const actual = cropToPng(image, display, c.rect);
    assert.equal(image.calls.toPNG, 1, `${c.name}: must fall back to full toPNG`);
    assert.equal(stats.createFromBufferCalls, 1, `${c.name}: must normalize via createFromBuffer`);
    assert.equal(stats.createFromBitmapCalls, 0, `${c.name}: must not build sheared bitmap`);

    const expected = referenceCropToPng(image, display, c.rect);
    assert.ok(actual.equals(expected), `${c.name}: fallback output must match reference pixels`);
  }
});

test("cropToPng falls back on multi-representation images regardless of scale order", () => {
  for (const order of [
    [1, 2],
    [2, 1],
    [1.5, 2],
    [2, 1.5],
  ]) {
    resetStats();
    const reps = order.map((scale) => {
      const width = Math.round(100 * scale);
      const height = Math.round(80 * scale);
      return {
        scaleFactor: scale,
        width,
        height,
        bitmap: makePatternBitmap(width, height, { seed: Math.round(scale * 100) }),
      };
    });
    const image = makeFakeNativeImage(reps);
    const display = { bounds: { x: 0, y: 0, width: 100, height: 80 } };
    const rect = { x: 10, y: 15, width: 40, height: 30 };

    const actual = cropToPng(image, display, rect);
    assert.equal(image.calls.toPNG, 1, `order ${order}: must use PNG fallback`);
    assert.equal(image.calls.toBitmap, 0, `order ${order}: skips unnecessary toBitmap`);

    const expected = referenceCropToPng(image, display, rect);
    assert.ok(actual.equals(expected), `order ${order}: matches original toPNG() rep selection`);
  }
});

test("cropToPng handles empty images, invalid bounds/rects and repeated crops safely", () => {
  resetStats();
  const empty = fakeNativeImageApi.createEmpty();
  const display = { bounds: { x: 0, y: 0, width: 100, height: 100 } };
  assert.equal(cropToPng(empty, display, { x: 0, y: 0, width: 10, height: 10 }), null);
  assert.equal(empty.calls.toPNG, 0);
  assert.equal(cropToPng(null, display, { x: 0, y: 0, width: 10, height: 10 }), null);

  const raw = makePatternBitmap(100, 80, { seed: 9 });
  const image = makeFakeNativeImage([{ scaleFactor: 1, width: 100, height: 80, bitmap: raw }]);
  assert.equal(
    cropToPng(
      image,
      { bounds: { x: 0, y: 0, width: 0, height: 80 } },
      { x: 0, y: 0, width: 10, height: 10 },
    ),
    null,
  );
  assert.equal(cropToPng(image, display, { x: 100, y: 80, width: 10, height: 10 }), null);
  assert.equal(cropToPng(image, display, null), null);

  // Two consecutive crops on the same image stay independent and exact.
  const r1 = { x: 5, y: 6, width: 20, height: 15 };
  const r2 = { x: 40, y: 30, width: 35, height: 25 };
  const out1 = cropToPng(image, { bounds: { x: 0, y: 0, width: 100, height: 80 } }, r1);
  const out2 = cropToPng(image, { bounds: { x: 0, y: 0, width: 100, height: 80 } }, r2);
  assert.ok(
    out1.equals(referenceCropToPng(image, { bounds: { x: 0, y: 0, width: 100, height: 80 } }, r1)),
  );
  assert.ok(
    out2.equals(referenceCropToPng(image, { bounds: { x: 0, y: 0, width: 100, height: 80 } }, r2)),
  );
});
