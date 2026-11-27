// png-squeeze-01 entry: lossless PNG recompression for 1280x720 RGBA screenshots.
//
// Pipeline per image:
//   1. Decode the stored PNG to RGBA.
//   2. Try every colour form that can hold the pixels exactly (palette with
//      three orderings when <=256 distinct colours, else grey / grey+alpha /
//      RGB / RGBA, with a tRNS key when transparency is a single colour).
//   3. For each form, build all five filtered variants of every row once and
//      derive fixed, min-sum, distinct-pairs and brute-force (zlib trial)
//      filter choices from them; screen every form x choice with zlib L6.
//   4. Recompress the winner with zlib L9 variants and with a hand-written
//      zopfli-style optimal-parsing deflate (hash chains, 2 iterations,
//      block splitting), keeping the smallest stream.
// Deterministic: fixed work only, no clock, no randomness, no environment
// variation. Only Node built-ins (zlib, fs, path).
import { inflateSync, deflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;
const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const DEBUG = process.env.MAKEFUN_DEBUG === '1';

// ---------------- CRC-32 and PNG chunk assembly ----------------
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const view = new DataView(d.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

function pngOf(chunks) {
  const sig = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
  let size = sig.length;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(sig, 0);
  let at = sig.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

// ---------------- PNG decoding (bit depth 8, non-interlaced) ----------------
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1]; lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------- PNG row filters ----------------
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Sum of absolute values of signed bytes: the classic "minimum sum of absolute
// differences" filter heuristic.
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Number of distinct adjacent byte pairs: a proxy for how compressible a
// filtered row is (fewer distinct pairs -> more repeats for LZ77).
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---------------- image analysis and colour forms ----------------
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
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

// If every non-opaque pixel is fully transparent and shares one colour, that
// colour can be carried as a tRNS key instead of an alpha channel. Returns the
// key (grey value or packed RGB), or null when no such key exists.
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

function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return x.first - y.first;
    return y.count - x.count || x.word - y.word;
  });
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

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    // Record first-occurrence positions for the 'first' ordering.
    const n = rgba.length >>> 2;
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
    const firstPos = new Map();
    for (let i = 0; i < n; i++) if (!firstPos.has(u32[i])) firstPos.set(u32[i], i);
    for (const c of colours) c.first = firstPos.get(c.word);
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, name: 'pal-' + order });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, name: 'ct' + ct });
  return forms;
}

// ---------------- filter choice per form ----------------
// A choice is a fixed filter number, or 'minsum' / 'pairs' / 'brute' adaptive
// selectors. 'brute' trials each filter with zlib L4 over the previous 32 KiB
// as dictionary and keeps the cheapest. All five filtered variants of a row
// are computed once and shared by every choice.
const BRUTE_CONTEXT = 32768;

function filterChoicesData(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const raws = new Map();
  for (const c of choices) raws.set(c, new Uint8Array(height * (stride + 1)));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const wantAdaptive = choices.includes('minsum') || choices.includes('pairs') || choices.includes('brute');
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trial[t].subarray(1));
    for (const c of choices) {
      if (typeof c === 'number') raws.get(c).set(trial[c], at);
    }
    if (!wantAdaptive) continue;
    let bestS = Infinity, typeS = 0;
    let bestP = Infinity, typeP = 0;
    for (let t = 0; t < 5; t++) {
      if (choices.includes('minsum')) {
        const s = signedSum(trial[t].subarray(1));
        if (s < bestS) { bestS = s; typeS = t; }
      }
      if (choices.includes('pairs')) {
        const p = pairsOf(trial[t].subarray(1), seen, ++stamp);
        if (p < bestP) { bestP = p; typeP = t; }
      }
    }
    if (choices.includes('minsum')) raws.get('minsum').set(trial[typeS], at);
    if (choices.includes('pairs')) raws.get('pairs').set(trial[typeP], at);
    if (choices.includes('brute')) {
      const bruteRaw = raws.get('brute');
      const before = bruteRaw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let typeB = 0, bestB = Infinity;
      for (let t = 0; t < 5; t++) {
        const cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
        if (cost < bestB) { bestB = cost; typeB = t; }
      }
      bruteRaw.set(trial[typeB], at);
    }
  }
  return raws;
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

function pngOfForm(width, height, form, idat) {
  const chunks = [chunk('IHDR', ihdrData(width, height, form.colourType))];
  if (form.plte !== null) chunks.push(chunk('PLTE', form.plte));
  if (form.trns !== null) chunks.push(chunk('tRNS', form.trns));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(chunks);
}

// ---------------- DEFLATE tables ----------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function lenCode(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}

function distCode(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}

const LEN_CODE_OF_LEN = new Uint8Array(259);
for (let l = 3; l <= 258; l++) LEN_CODE_OF_LEN[l] = lenCode(l);
const LEN_CODE_MAX_ARR = LEN_BASE.map((b, c) => (c === 28 ? 258 : LEN_BASE[c + 1] - 1));
const DIST_CODE_OF_DIST = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_CODE_OF_DIST[d] = distCode(d);

// ---------------- length-limited Huffman code lengths ----------------
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const active = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) active.push(i);
  if (active.length === 0) return lengths;
  if (active.length === 1) { lengths[active[0]] = 1; return lengths; }
  if (active.length === 2) { lengths[active[0]] = 1; lengths[active[1]] = 1; return lengths; }
  // Min-heap of tree nodes, tie-broken by depth for determinism.
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].freq < heap[i].freq || (heap[p].freq === heap[i].freq && heap[p].depth <= heap[i].depth)) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l].freq < heap[m].freq || (heap[l].freq === heap[m].freq && heap[l].depth < heap[m].depth))) m = l;
        if (r < heap.length && (heap[r].freq < heap[m].freq || (heap[r].freq === heap[m].freq && heap[r].depth < heap[m].depth))) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (const s of active) push({ freq: freqs[s], depth: 0, sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ freq: a.freq + b.freq, depth: Math.max(a.depth, b.depth) + 1, sym: -1, left: a, right: b });
  }
  const root = pop();
  const depths = new Uint8Array(n);
  const walk = (node, d) => {
    if (node.sym >= 0) { depths[node.sym] = d; return; }
    walk(node.left, d + 1);
    walk(node.right, d + 1);
  };
  walk(root, 0);
  const maxLen = Math.max(...depths);
  if (maxLen <= maxBits) return depths;
  // Cap over-long codes at maxBits, then repair the Kraft sum zlib-style:
  // capping a code of length L > maxBits to maxBits adds (2^-maxBits - 2^-L);
  // the excess is a multiple of 2^-maxBits, and each move below removes
  // exactly 2^-maxBits (dyadic rationals are exact in doubles here).
  const blCount = new Uint32Array(maxBits + 2);
  for (const s of active) {
    if (depths[s] > maxBits) blCount[maxBits]++;
    else blCount[depths[s]]++;
  }
  let kraft = 0;
  for (let len = 1; len <= maxBits; len++) kraft += blCount[len] * Math.pow(2, -len);
  while (kraft > 1 + 1e-12) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    kraft -= Math.pow(2, -maxBits);
  }
  // Shortest lengths to the most frequent symbols (rearrangement-optimal).
  const order = active.slice().sort((a, b) => freqs[b] - freqs[a] || a - b);
  let k = 0;
  for (let len = 1; len <= maxBits; len++) {
    for (let c = 0; c < blCount[len]; c++) lengths[order[k++]] = len;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const maxLen = Math.max(...lengths);
  const blCount = new Uint32Array(maxLen + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return { codes, maxLen };
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  writeRev(code, len) { // Huffman codes are emitted MSB-first: reverse the bits.
    let r = 0;
    for (let i = 0; i < len; i++) { r = (r << 1) | ((code >>> i) & 1); }
    this.write(r, len);
  }
  align() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
  }
  result() { return Uint8Array.from(this.bytes); }
}

function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) { a += data[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------- match finder: hash chains ----------------
const HASH_SIZE = 1 << 15;
const HASH_MASK = HASH_SIZE - 1;

class Matcher {
  constructor(data) {
    // The 32-bit word view needs a 4-aligned buffer start; copy otherwise.
    if (data.byteOffset % 4 !== 0) data = data.slice();
    this.d = data;
    this.n = data.length;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length);
    this.u32 = new Uint32Array(data.buffer, data.byteOffset, data.length >>> 2);
  }
  hashAt(i) {
    const d = this.d;
    return (((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & HASH_MASK);
  }
  insert(i) {
    const h = this.hashAt(i);
    this.prev[i] = this.head[h];
    this.head[h] = i;
  }
  // Find matches at i. Fills `out` with the longest match, its cheapest
  // distance, and per length-code the cheapest distance cost (suffix-minned)
  // among candidates long enough for that code's representative length.
  // Returns false when there is no match.
  findInto(i, maxChain, distCost, out) {
    const d = this.d, n = this.n;
    if (i + 3 > n) return false;
    const h = this.hashAt(i);
    let best = 0;
    let longestDc = Infinity;
    let longestDist = 0;
    const cb = out.codeBest;
    const cbd = out.codeBestDist;
    cb.fill(Infinity);
    let j = this.head[h];
    let chain = 0;
    const limit = Math.max(0, i - 32768);
    while (j >= limit && j >= 0 && chain < maxChain) {
      chain++;
      if (best > 0) {
        // A candidate must match at i+best-1 and i+best to beat `best`.
        if (j + best >= n || i + best >= n || d[j + best] !== d[i + best] || d[j + best - 1] !== d[i + best - 1]) { j = this.prev[j]; continue; }
      }
      const maxLen = Math.min(258, n - i);
      let k = 0;
      if ((i & 3) === 0 && (j & 3) === 0) {
        const u32 = this.u32;
        const i32 = i >>> 2, j32 = j >>> 2;
        while (k + 4 <= maxLen && u32[i32 + (k >>> 2)] === u32[j32 + (k >>> 2)]) k += 4;
      }
      while (k < maxLen && d[j + k] === d[i + k]) k++;
      const len = k;
      if (len >= 3) {
        const dist = i - j;
        const dc = distCost[DIST_CODE_OF_DIST[dist]] + DIST_EXTRA[DIST_CODE_OF_DIST[dist]];
        if (len > best) {
          best = len;
          longestDc = dc;
          longestDist = dist;
        } else if (len === best && dc < longestDc) {
          longestDc = dc;
          longestDist = dist;
        }
        const lc = LEN_CODE_OF_LEN[len];
        const cmax = len === LEN_CODE_MAX_ARR[lc] ? lc : lc - 1;
        if (cmax >= 0 && dc < cb[cmax]) { cb[cmax] = dc; cbd[cmax] = dist; }
        if (best >= 258) break;
      }
      j = this.prev[j];
    }
    if (best === 0) return false;
    // A candidate of length `best` is also eligible for bucket lenCode(best).
    const lbc = LEN_CODE_OF_LEN[best];
    if (best < LEN_CODE_MAX_ARR[lbc] && longestDc < cb[lbc]) { cb[lbc] = longestDc; cbd[lbc] = longestDist; }
    for (let c = 27; c >= 0; c--) {
      if (cb[c + 1] < cb[c]) { cb[c] = cb[c + 1]; cbd[c] = cbd[c + 1]; }
    }
    out.longest = best;
    out.longestDc = longestDc;
    out.longestDist = longestDist;
    return true;
  }
}

// ---------------- optimal parse (dynamic programming) ----------------
function optimalParse(data, litCost, distCost, maxChain) {
  const n = data.length;
  const matcher = new Matcher(data);
  const costs = new Float64Array(n + 1).fill(Infinity);
  const fromLen = new Int32Array(n + 1); // 0 = literal, else match length
  const fromDist = new Int32Array(n + 1);
  const fromPos = new Int32Array(n + 1);
  costs[0] = 0;
  const findOut = {
    longest: 0, longestDc: Infinity, longestDist: 0,
    codeBest: new Float64Array(29), codeBestDist: new Int32Array(29),
  };
  for (let i = 0; i < n; ) {
    const ci = costs[i];
    if (!Number.isFinite(ci)) { i++; continue; }
    const has = matcher.findInto(i, maxChain, distCost, findOut);
    matcher.insert(i);
    // Literal.
    const lc = ci + litCost[data[i]];
    if (lc < costs[i + 1]) { costs[i + 1] = lc; fromLen[i + 1] = 0; fromDist[i + 1] = 0; fromPos[i + 1] = i; }
    if (!has) { i++; continue; }
    const mLongest = findOut.longest;
    // A very long match is almost surely taken: only consider it, skipping
    // the 29-code sweep in the hot loop.
    if (mLongest >= 64) {
      const c = LEN_CODE_OF_LEN[mLongest];
      const repLen = Math.min(LEN_CODE_MAX_ARR[c], mLongest);
      const tokCost = ci + litCost[257 + c] + LEN_EXTRA[c] + findOut.longestDc;
      const j = i + repLen;
      if (tokCost < costs[j]) { costs[j] = tokCost; fromLen[j] = repLen; fromDist[j] = findOut.longestDist; fromPos[j] = i; }
      i++;
      continue;
    }
    // Short matches: try every length-code representative.
    const cb = findOut.codeBest;
    const cbd = findOut.codeBestDist;
    for (let c = 28; c >= 0; c--) {
      const lo = LEN_BASE[c];
      if (lo > mLongest) continue;
      const bestDistCost = cb[c];
      if (!Number.isFinite(bestDistCost)) continue;
      const repLen = Math.min(LEN_CODE_MAX_ARR[c], mLongest);
      const sym = 257 + c;
      const tokCost = ci + litCost[sym] + LEN_EXTRA[c] + bestDistCost;
      const j = i + repLen;
      if (tokCost < costs[j]) {
        costs[j] = tokCost;
        fromLen[j] = repLen;
        fromDist[j] = cbd[c];
        fromPos[j] = i;
      }
    }
    i++;
  }
  // Backtrack into a token list.
  const tokens = [];
  let j = n;
  while (j > 0) {
    const l = fromLen[j];
    if (l === 0) { tokens.push({ lit: data[j - 1] }); j = fromPos[j]; }
    else { tokens.push({ len: l, dist: fromDist[j] }); j = fromPos[j]; }
  }
  tokens.reverse();
  return { tokens, cost: costs[n] };
}

function fixedCosts() {
  const lit = new Float64Array(288);
  for (let i = 0; i < 144; i++) lit[i] = 8;
  for (let i = 144; i < 256; i++) lit[i] = 9;
  for (let i = 256; i < 280; i++) lit[i] = 7;
  for (let i = 280; i < 288; i++) lit[i] = 8;
  const dist = new Float64Array(30).fill(5);
  return { lit, dist };
}

function tokensToFreqs(tokens) {
  const litFreq = new Float64Array(288);
  const distFreq = new Float64Array(30);
  for (const t of tokens) {
    if (t.lit !== undefined) litFreq[t.lit]++;
    else {
      litFreq[257 + lenCode(t.len)]++;
      distFreq[distCode(t.dist)]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

function costsFromLengths(litLen, distLen) {
  return { lit: Float64Array.from(litLen), dist: Float64Array.from(distLen) };
}

// ---------------- dynamic-block emission ----------------
// RLE-encode a code-length sequence with DEFLATE symbols 16/17/18.
function rleEncode(seq) {
  const rle = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle.push({ sym: 18, extra: take - 11, nbits: 7 }); r -= take; }
      if (r >= 3) { rle.push({ sym: 17, extra: r - 3, nbits: 3 }); r = 0; }
      while (r > 0) { rle.push({ sym: 0 }); r--; }
    } else {
      rle.push({ sym: v });
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle.push({ sym: 16, extra: take - 3, nbits: 2 }); r -= take; }
      while (r > 0) { rle.push({ sym: v }); r--; }
    }
    i += run;
  }
  return rle;
}

// Emit one dynamic block's bits into writer w (BFINAL per `last`).
function emitBlockInto(w, tokens, last) {
  const { litFreq, distFreq } = tokensToFreqs(tokens);
  let litLen = huffmanLengths(litFreq, 15);
  let distLen = huffmanLengths(distFreq, 15);
  if (litLen[256] === 0) litLen[256] = 1;
  let anyDist = false;
  for (const l of distLen) if (l > 0) anyDist = true;
  if (!anyDist) distLen[0] = 1;
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const rle = rleEncode(seq);
  const clFreq = new Float64Array(19);
  for (const e of rle) clFreq[e.sym]++;
  let clLen = huffmanLengths(clFreq, 7);
  let nz = 0;
  for (const l of clLen) if (l > 0) nz++;
  // A canonical code needs at least two non-zero lengths.
  if (nz === 1) { for (let s = 0; s < 19; s++) if (clLen[s] === 0) { clLen[s] = 1; break; } }
  if (nz === 0) { clLen[0] = 1; clLen[1] = 1; }
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.write(last ? 1 : 0, 1); // BFINAL
  w.write(2, 2); // BTYPE dynamic
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  const clCode = canonicalCodes(clLen);
  for (const e of rle) {
    w.writeRev(clCode.codes[e.sym], clLen[e.sym]);
    if (e.nbits) w.write(e.extra, e.nbits);
  }
  const litCode = canonicalCodes(litLen);
  const distCodeT = canonicalCodes(distLen);
  for (const t of tokens) {
    if (t.lit !== undefined) {
      w.writeRev(litCode.codes[t.lit], litLen[t.lit]);
    } else {
      const lc = lenCode(t.len);
      const sym = 257 + lc;
      w.writeRev(litCode.codes[sym], litLen[sym]);
      if (LEN_EXTRA[lc]) w.write(t.len - LEN_BASE[lc], LEN_EXTRA[lc]);
      const dc = distCode(t.dist);
      w.writeRev(distCodeT.codes[dc], distLen[dc]);
      if (DIST_EXTRA[dc]) w.write(t.dist - DIST_BASE[dc], DIST_EXTRA[dc]);
    }
  }
  w.writeRev(litCode.codes[256], litLen[256]);
  if (last) w.align();
}

// Emit tokens as a single final dynamic block.
function emitDynamic(tokens) {
  const w = new BitWriter();
  emitBlockInto(w, tokens, true);
  return w.result();
}

// Re-emit a token list as several dynamic blocks, split evenly by token count.
function emitSplit(tokens, nBlocks) {
  const per = Math.ceil(tokens.length / nBlocks);
  const w = new BitWriter();
  for (let b = 0; b < nBlocks; b++) {
    const part = tokens.slice(b * per, Math.min(tokens.length, (b + 1) * per));
    emitBlockInto(w, part, b === nBlocks - 1);
  }
  return w.result();
}

function wrapZlib(body, data) {
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(body, 2);
  const ad = adler32(data);
  out[2 + body.length] = (ad >>> 24) & 0xff;
  out[2 + body.length + 1] = (ad >>> 16) & 0xff;
  out[2 + body.length + 2] = (ad >>> 8) & 0xff;
  out[2 + body.length + 3] = ad & 0xff;
  return out;
}

// Zopfli-style optimal-parsing deflate: start from fixed-block costs, then
// re-parse with costs derived from the previous parse's Huffman lengths.
function deflateOptimal(data, { iterations = 2, maxChain = 64 } = {}) {
  let { lit, dist } = fixedCosts();
  let tokens = null;
  for (let it = 0; it < iterations; it++) {
    const r = optimalParse(data, lit, dist, maxChain);
    tokens = r.tokens;
    const { litFreq, distFreq } = tokensToFreqs(tokens);
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    if (litLen[256] === 0) litLen[256] = 1;
    let anyDist = false;
    for (const l of distLen) if (l > 0) anyDist = true;
    if (!anyDist) distLen[0] = 1;
    ({ lit, dist } = costsFromLengths(litLen, distLen));
  }
  const body = emitDynamic(tokens);
  return { stream: wrapZlib(body, data), tokens };
}

// ---------------- per-image compression driver ----------------
// Filter sets per form kind. Palette forms skip brute force (it never won
// there in practice) to save wall time; channel forms get the full set.
function filterChoices(form) {
  if (form.colourType === 3) return [0, 1, 2, 4, 'minsum', 'pairs'];
  return [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
}

const Z6 = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function compressImage(rgba, width, height, id) {
  // Screen every form x filter choice with zlib level 6 (fast), then spend
  // the expensive optimal-parsing deflate only on the winner.
  let best = null;
  for (const form of formsOf(rgba)) {
    const chunks = chunkBytes(form);
    const raws = filterChoicesData(form.samples, width, height, form.bpp, filterChoices(form));
    for (const [choice, data] of raws) {
      const zlib = deflateSync(data, Z6);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, zlib, bytes };
      }
    }
  }
  // Best zlib stream of the winner's filtered data over a few configs.
  let bestStream = best.zlib;
  for (const cfg of [
    { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  ]) {
    const z = deflateSync(best.data, cfg);
    if (z.length < bestStream.length) bestStream = z;
  }
  // Optimal-parsing deflate (zopfli-style) on the same filtered data, then
  // try splitting its token stream into several dynamic blocks (per-region
  // Huffman tables).
  const opt = deflateOptimal(best.data, { iterations: 2, maxChain: 128 });
  if (opt.stream.length < bestStream.length) bestStream = opt.stream;
  for (const nb of [2, 4, 8]) {
    const split = wrapZlib(emitSplit(opt.tokens, nb), best.data);
    if (split.length < bestStream.length) bestStream = split;
  }
  if (DEBUG) console.error(`${id}: ${best.form.name} ${best.choice} screen=${best.bytes} final=${bestStream.length + chunkBytes(best.form)}`);
  return pngOfForm(width, height, best.form, bestStream);
}

// ---------------- main: answer every instance in /input ----------------
for (const id of readdirSync(IN_DIR).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN_DIR, id, 'image.png'))));
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(join(OUT_DIR, id, 'image.png'), compressImage(image.rgba, image.width, image.height, id));
}
