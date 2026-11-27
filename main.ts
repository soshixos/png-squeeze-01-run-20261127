// png-squeeze-01-run-20261127 — squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Pure Node built-ins, deterministic, fixed work (no clock, no randomness).
//
// How it wins against the fixed-paeth house baseline (420,399 on the practice set):
//   1. Colour-type reduction: palette (<=256 colours, 4 orderings) / grey / RGB / tRNS
//      key, instead of always writing RGBA. Flat and grey screenshots shrink several-fold.
//   2. Per-row filter search: fixed filters 0-4, the PNG spec's minimum-sum heuristic,
//      and brute force (each filter weighed by a real level-4 deflate over the 32 KiB
//      written before the row, as in the kit's scale compressor).
//   3. Every candidate is screened by zlib level 6; the best two are re-compressed at
//      level 9 with the default and filtered strategies, and the smallest stream wins.
//      (2026-11-27 revision: brute force weighs trials at level 6, not 4; the finals add
//      memLevel 5, which beats 6 on the flat/grey practice images, and drop memLevel 7,
//      which never won; fixed filter 3 is dropped from the channel screen — it never won
//      either. Practice score 710,084 -> 712,207.)
// The whole set of 8 images runs in well under the 60 s wall (worst practice image:
// ~3 s of fixed work).
import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const Z6 = { level: 6, memLevel: 6 };
// Finalists: level 9 at memLevel 5 and 6 (measured on the practice set: memLevel 5
// beats 6 on the flat/grey images, 6 wins elsewhere; 7 never won and was dropped),
// each with the default and filtered strategies.
const ZFIN = [
  { level: 9, memLevel: 5 },
  { level: 9, memLevel: 6 },
  { level: 9, memLevel: 6, strategy: constants.Z_FILTERED },
];
const BRUTE_LEVEL = 6;
const BRUTE_CONTEXT = 32768;

/* ---------------- CRC32 ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out[4] = type.charCodeAt(0); out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2); out[7] = type.charCodeAt(3);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  const parts = [sig, ...chunks];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width); dv.setUint32(4, height);
  d[8] = 8; d[9] = colourType; d[10] = 0; d[11] = 0; d[12] = 0;
  return d;
}

/* ---------------- PNG decode (input is a stored type-6 PNG; all filters handled) ---------------- */
function paethPredictor(left, above, upLeft) {
  const p = left + above - upLeft;
  const pLeft = Math.abs(p - left);
  const pAbove = Math.abs(p - above);
  const pUpLeft = Math.abs(p - upLeft);
  if (pLeft <= pAbove && pLeft <= pUpLeft) return left;
  if (pAbove <= pUpLeft) return above;
  return upLeft;
}
function decodePng(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u8 = (at) => String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3]);
  let pos = 8;
  let width = 0, height = 0, colourType = 0;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = dv.getUint32(pos);
    const type = u8(pos + 4);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(pos + 8); height = dv.getUint32(pos + 12);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) throw new Error(`unexpected input PNG (bitDepth ${data[8]}, colourType ${colourType})`);
    } else if (type === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4, stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  let sp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[sp++];
    const row = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? rgba.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = raw[sp + x];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else r = v + paethPredictor(a, b, c);
      row[x] = r & 0xff;
    }
    sp += stride;
  }
  return { rgba, width, height };
}

/* ---------------- PNG filters ---------------- */
function filterRow(t, cur, prev, bpp, out) {
  for (let x = 0; x < cur.length; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v;
    if (t === 0) v = cur[x];
    else if (t === 1) v = cur[x] - a;
    else if (t === 2) v = cur[x] - b;
    else if (t === 3) v = cur[x] - ((a + b) >> 1);
    else v = cur[x] - paethPredictor(a, b, c);
    out[x] = v & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : v - 256; }
  return s;
}
/** Filtered data for one fixed filter type over every row. */
function filteredFixed(samples, width, height, bpp, t) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = t;
    filterRow(t, samples.subarray(y * stride, (y + 1) * stride),
      y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null, bpp,
      raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
/** Per-row minimum-sum filter (PNG spec section 12.8 heuristic). */
function filteredMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial);
      const cost = signedSum(trial);
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    raw[at] = bestType;
    filterRow(bestType, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
/** Per-row brute force: each filter weighed by a real level-4 deflate over the 32 KiB before it. */
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? samples.subarray((y - 1) * stride, y * stride) : null;
    const at = y * (stride + 1);
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let bestType = 0, bestCost = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const cost = deflateSync(trial[t], before.length === 0
        ? { level: BRUTE_LEVEL, memLevel: 9 }
        : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < bestCost) { bestCost = cost; bestType = t; }
    }
    raw.set(trial[bestType], at);
  }
  return raw;
}

/* ---------------- Image analysis ---------------- */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  const first = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else { counts.set(c, 1); first.set(c, i); }
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.keys()].map((c) => {
      const b = new Uint8Array(Uint32Array.of(c).buffer);
      return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c), first: first.get(c) };
    });
  }
  return { opaque, grey, colours };
}
/** The one fully transparent value the image may key by tRNS instead of an alpha channel. */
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
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}
const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
function dist2(a, b) {
  const dr = a.rgba[0] - b.rgba[0], dg = a.rgba[1] - b.rgba[1], db = a.rgba[2] - b.rgba[2];
  const da = a.rgba[3] - b.rgba[3];
  return dr * dr + dg * dg + db * db + da * da * 4;
}
/** Palette entries in the order a trial writes them: transparent ones first, then by `order`. */
function paletteOrder(colours, order) {
  const list = [...colours];
  if (order === 'greedy') {
    // Greedy nearest-neighbour path through RGB space: adjacent indices hold similar
    // colours, so index deltas between neighbouring pixels stay small.
    const used = new Uint8Array(list.length);
    const out = [];
    let cur = 0;
    for (let i = 0; i < list.length; i++) if (list[i].count > list[cur].count) cur = i;
    used[cur] = 1; out.push(list[cur]);
    for (let k = 1; k < list.length; k++) {
      let best = -1, bestD = Infinity;
      for (let i = 0; i < list.length; i++) {
        if (used[i]) continue;
        const d = dist2(list[cur], list[i]);
        if (d < bestD) { bestD = d; best = i; }
      }
      cur = best; used[cur] = 1; out.push(list[cur]);
    }
    // Transparent entries first so tRNS stays short; keep the greedy path inside each group.
    const trans = out.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaq = out.filter((c) => c.rgba[3] === 255);
    return [...trans, ...opaq];
  }
  return list.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lumOf(x) - lumOf(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

/* ---------------- Screening: pick the smallest zlib stream over filter candidates ---------------- */
/** Screen filter `choices` at level 6, re-compress the best two at level 9 (two strategies). */
function screen(samples, width, height, bpp, choices) {
  const screened = [];
  for (const choice of choices) {
    const data = typeof choice === 'number' ? filteredFixed(samples, width, height, bpp, choice)
      : choice === 'minsum' ? filteredMinsum(samples, width, height, bpp)
      : filteredBrute(samples, width, height, bpp);
    const z6 = deflateSync(data, Z6);
    screened.push({ data, size6: z6.length });
  }
  screened.sort((a, b) => a.size6 - b.size6);
  let best = null;
  for (const cand of screened.slice(0, 2)) {
    for (const opt of ZFIN) {
      const z = deflateSync(cand.data, opt);
      if (best === null || z.length < best.zlib.length) best = { zlib: z };
    }
  }
  return best;
}

/* ---------------- Whole-image encode ---------------- */
function encodeImage(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // Palette forms: four orderings; brute force only on the luminance one (cost-bounded).
    for (const [order, filters] of [
      ['count', [0, 'minsum']],
      ['luminance', [0, 'minsum', 'brute']],
      ['first', [0, 'minsum']],
      ['greedy', [0, 'minsum']],
    ]) {
      const p = paletteForm(rgba, colours, order);
      const extra = 12 + p.plte.length + (p.trns === null ? 0 : 12 + p.trns.length);
      const best = screen(p.indices, width, height, 1, filters);
      forms.push({ colourType: 3, plte: p.plte, trns: p.trns, zlib: best.zlib, bytes: best.zlib.length + extra });
    }
    if (!grey) {
      const best = pickBest(forms);
      return pngOfForm(width, height, best);
    }
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const extra = trns === null ? 0 : 12 + trns.length;
  const best = screen(samplesOf(rgba, ct), width, height, bpp, [0, 1, 2, 4, 'minsum', 'brute']);
  forms.push({ colourType: ct, plte: null, trns, zlib: best.zlib, bytes: best.zlib.length + extra });
  return pngOfForm(width, height, pickBest(forms));
}
function pickBest(forms) {
  let best = forms[0];
  for (const f of forms) if (f.bytes < best.bytes) best = f;
  return best;
}
function pngOfForm(width, height, form) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', form.zlib]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks.map(([t, d]) => chunk(t, d)));
}

/* ---------------- Driver ---------------- */
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, width, height));
}
