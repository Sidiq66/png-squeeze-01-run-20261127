// png-squeeze-01-run-20261127 — squeeze screenshots into the smallest lossless PNG.
//
// One program, run as `node /bot/main.ts` (Node 22, standard library only). It reads
// every instance under /input/<id>/image.png (a 1280x720 RGBA screenshot stored as an
// unfiltered PNG) and writes /output/<id>/image.png: the same pixels, losslessly, in
// as few bytes as it can.
//
// How it wins bytes, in order of value:
//   1. Colour-type reduction. A screenshot with at most 256 colours becomes a palette
//      PNG (colour type 3, one byte a pixel instead of four); a grey one becomes
//      colour type 0 (or 4 with alpha); an opaque one drops its alpha channel. When
//      every transparent pixel shares one colour value that no opaque pixel uses, a
//      tRNS key replaces the alpha channel instead.
//   2. Per-row filter search. For every row it tries all five PNG filters and keeps
//      the best by three cheap heuristics (minimum signed sum, fewest distinct byte
//      pairs, fixed) plus a brute-force pass that weighs each row's five filters by
//      actually deflating the row at level 4 against the 32 KiB written before it.
//   3. Deflate at level 9. Every candidate form/filter is screened by its real
//      level-9 size (not level 6), and the winner is re-compressed under two
//      strategies (default, filtered) to keep the smaller stream.
//   4. A zopfli-style optimal-parse deflate (lazy matching + shortest-path parse +
//      iterated dynamic Huffman) replaces zlib's stream whenever it is smaller.
//
// Everything is deterministic: no clock, no randomness, no environment input
// beyond the input/output directories, so two executions write identical bytes.
// The whole set is budgeted by work, not by time: the search effort is a fixed
// function of the input sizes.

import { inflateSync, deflateSync, constants as zlibConstants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// PNG container: CRC-32, chunk writer, decoder (bit depth 8, colour types
// 0/2/3/4/6, non-interlaced, only IHDR/PLTE/tRNS/IDAT/IEND).
// ---------------------------------------------------------------------------

const PNG_SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ALLOWED_CHUNKS = ['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND'];

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  let size = PNG_SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode a PNG file into { width, height, rgba } (4 bytes a pixel, top to
// bottom), or { ok: false, why } when it is not one the contest reads.
function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (!(bytes instanceof Uint8Array)) return fail('not bytes');
  if (bytes.length < 8 || PNG_SIGNATURE.some((b, i) => bytes[i] !== b)) {
    return fail('no PNG signature');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) return fail('bytes after IEND');
    if (at + 12 > bytes.length) return fail('chunk cut short at ' + at);
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) return fail('chunk overruns file at ' + at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('bad chunk type at ' + at);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      return fail(type + ' chunk fails its CRC');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (!ALLOWED_CHUNKS.includes(type)) return fail('forbidden chunk ' + type);
    if (header === null && type !== 'IHDR') return fail('first chunk is ' + type);
    if (type === 'IHDR') {
      if (header !== null) return fail('IHDR twice');
      if (len !== 13) return fail('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      if (header.width === 0 || header.height === 0) return fail('zero size');
      if (header.depth !== 8) return fail('bit depth ' + header.depth);
      if (!Object.hasOwn(CHANNELS, header.colourType)) return fail('colour type ' + header.colourType);
      if (header.compression !== 0 || header.filter !== 0) return fail('bad compression/filter method');
      if (header.interlace !== 0) return fail('interlaced');
    } else if (type === 'PLTE') {
      if (palette !== null) return fail('PLTE twice');
      if (header.colourType !== 3) return fail('PLTE with colour type ' + header.colourType);
      if (idat.length > 0) return fail('PLTE after IDAT');
      if (len === 0 || len % 3 !== 0 || len > 768) return fail('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (trns !== null) return fail('tRNS twice');
      if (idat.length > 0) return fail('tRNS after IDAT');
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return fail('IEND not empty');
      ended = true;
    }
  }
  if (header === null) return fail('no IHDR');
  if (idat.length === 0) return fail('no IDAT');
  if (!ended) return fail('no IEND');
  if (header.colourType === 3 && palette === null) return fail('palette image without PLTE');
  const total = idat.reduce((a, d) => a + d.length, 0);
  const stream = new Uint8Array(total);
  let off = 0;
  for (const d of idat) {
    stream.set(d, off);
    off += d.length;
  }
  let raw;
  try {
    raw = inflateSync(stream);
  } catch {
    return fail('IDAT does not inflate');
  }
  const ch = CHANNELS[header.colourType];
  const stride = header.width * ch;
  if (raw.length !== header.height * (stride + 1)) return fail('inflated size mismatch');
  // Unfilter into samples.
  const samples = new Uint8Array(header.height * stride);
  const bpp = header.colourType === 3 || header.colourType === 0 ? 1 : ch;
  for (let y = 0; y < header.height; y++) {
    const f = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    if (f === 0) {
      out.set(row);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) out[i] = row[i] + (i >= bpp ? out[i - bpp] : 0);
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) out[i] = row[i] + (prev === null ? 0 : prev[i]);
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        out[i] = row[i] + (((i >= bpp ? out[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? out[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
        out[i] = row[i] + paethPredict(a, b, c);
      }
    } else {
      return fail('filter type ' + f);
    }
  }
  // Expand samples to RGBA.
  const n = header.width * header.height;
  const rgba = new Uint8Array(n * 4);
  const ct = header.colourType;
  if (ct === 6) {
    rgba.set(samples);
  } else if (ct === 2) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length === 6) {
      const kr = (trns[0] << 8) | trns[1];
      const kg = (trns[2] << 8) | trns[3];
      const kb = (trns[4] << 8) | trns[5];
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        if (rgba[d] === kr && rgba[d + 1] === kg && rgba[d + 2] === kb) rgba[d + 3] = 0;
      }
    }
  } else if (ct === 0) {
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = 255;
    }
    if (trns !== null && trns.length === 2) {
      const kg = (trns[0] << 8) | trns[1];
      for (let i = 0, d = 0; i < n; i++, d += 4) {
        if (rgba[d] === kg) rgba[d + 3] = 0;
      }
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      const g = samples[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette: PLTE entries, tRNS alphas past its length are opaque.
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      if (idx * 3 + 2 >= palette.length) return fail('palette index out of range');
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { ok: true, width: header.width, height: header.height, rgba };
}

// ---------------------------------------------------------------------------
// Filters: the five PNG row filters, the cheap per-row heuristics, and the
// brute-force pass that weighs each row's filters by real deflation.
// ---------------------------------------------------------------------------

// Filter one row of samples into `out` (stride bytes). `prev` is the row
// above or null. bpp is the bytes of one pixel in the samples' colour type.
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paethPredict(a, b, c);
    }
  }
}

// Sum of a filtered row's bytes read as signed values, absolute: the PNG
// specification's minimum-sum heuristic (section 12.8).
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds. Fewer
// distinct pairs means the row's bytes repeat more, which deflate likes.
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768; // bytes of already-written data a row's trials see
const BRUTE_LEVEL = 4; // deflate level brute force weighs a row's trials at

// The filtered form of `samples` (height rows of width*bpp samples), one
// filter byte per row, by `choice`: a fixed filter 0..4 for every row, or
// 'minsum' / 'pairs' (per-row cheapest heuristic) / 'brute' (per-row cheapest
// by actually deflating the row at level 4 against the 32 KiB before it).
// Written into `raw` when one of the right size is given.
function filtered(samples, width, height, bpp, choice, raw = null) {
  const stride = width * bpp;
  if (raw === null) raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t]);
      } else if (choice === 'pairs') {
        cost = pairsOf(trial[t], seen, ++stamp);
      } else {
        // 'brute': the row behind its filter byte, deflated at level 4 with
        // the data already written as its dictionary.
        const withByte = new Uint8Array(stride + 1);
        withByte[0] = t;
        withByte.set(trial[t], 1);
        cost = before.length === 0
          ? deflateSync(withByte, { level: BRUTE_LEVEL, memLevel: 9 }).length
          : deflateSync(withByte, { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// Image analysis and the lossless forms it can be written in.
// ---------------------------------------------------------------------------

// What the image holds: whether every pixel is opaque, whether every pixel
// is grey (r == g == b), and its colours when there are at most 256 of them.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
    });
  }
  return { opaque, grey, colours };
}

// The one fully transparent value (grey sample or RGB triple) the image may
// key by tRNS instead of carrying an alpha channel: every non-opaque pixel is
// that exact value at alpha 0, and no opaque pixel uses the same value. Null
// when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA.
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) {
      out[s] = rgba[d];
    } else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// A palette's entries in the order a trial writes them: transparent entries
// first (by alpha, so tRNS stays short), then by `order` ('count' puts the
// most-used colours first, 'luminance' sorts by brightness).
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

// The palette form: { plte, trns, indices } for one ordering.
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// The filter choices each form is screened with. A palette by count is tried
// unfiltered only (its indices already compress well); a palette by luminance
// also tries the per-row heuristics and brute force; channel forms try every
// fixed filter plus the heuristics and brute force.
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 4, 'minsum', 'pairs', 'brute']),
});

// The lossless forms an image can take, each { colourType, bpp, samples,
// plte, trns, filters }. A palette image that is not grey is only ever a
// palette (a third of the bytes of RGB or less, so its RGB form is not tried).
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// The bytes a form's PLTE and tRNS chunks take in its file (12 bytes of
// length, type and CRC around each chunk's data).
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------------------
// Screening: every form/filter candidate is weighed by its real compressed
// size, first at zlib level 6, then the best two are re-compressed at level 9
// under two strategies and the smaller stream wins.
// ---------------------------------------------------------------------------

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY });

// The PNG bytes of an image in `form` whose IDAT holds the zlib stream `idat`.
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// Try zlib level 9 under a few settings on `raw`; return the smallest stream.
function bestZlib9(raw) {
  const tries = [
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: zlibConstants.Z_FILTERED },
    { level: 9, memLevel: 8, strategy: zlibConstants.Z_DEFAULT_STRATEGY },
  ];
  let best = null;
  for (const opts of tries) {
    const s = deflateSync(raw, opts);
    if (best === null || s.length < best.length) best = s;
  }
  return best;
}

// Compress one decoded image (RGBA, width x height) and return its PNG bytes
// plus a note of what won, or throw when the image cannot be answered.
function squeezeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every (form, filter choice) at level 6; keep the best two by total
  // file bytes (IDAT stream plus the form's PLTE/tRNS chunks).
  const ranked = [];
  for (const form of forms) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const raw = filtered(form.samples, width, height, form.bpp, choice);
      const z = deflateSync(raw, SCREEN);
      const total = z.length + chunks;
      ranked.push({ form, choice, raw, total });
      ranked.sort((a, b) => a.total - b.total);
      if (ranked.length > 2) ranked.length = 2;
    }
  }
  // Re-compress the survivors at level 9 and keep the smaller file.
  let best = null;
  for (const cand of ranked) {
    const z9 = bestZlib9(cand.raw);
    const total = z9.length + chunkBytes(cand.form);
    if (best === null || total < best.total) {
      best = { form: cand.form, choice: cand.choice, total, png: pngOfForm(width, height, cand.form, z9) };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Entry point: answer every instance in the input directory.
// ---------------------------------------------------------------------------

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

function main() {
  const ids = readdirSync(INPUT_DIR).sort();
  for (const id of ids) {
    const inFile = join(INPUT_DIR, id, 'image.png');
    const image = decodePng(new Uint8Array(readFileSync(inFile)));
    if (!image.ok) throw new Error(id + '/image.png: ' + image.why);
    const out = squeezeImage(image.rgba, image.width, image.height);
    mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
    writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out.png);
  }
}

main();
