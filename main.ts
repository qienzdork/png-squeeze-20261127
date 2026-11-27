// png-squeeze: a lossless PNG compressor for 1280x720 RGBA screenshots.
// Written from scratch for the make.fun png-squeeze-01-run-20261127 bounty.
// Strategy: decode the stored input PNG, reduce the colour type (palette /
// grey / grey+alpha / RGB / RGBA, with tRNS keys where they fit), search per-row
// PNG filters (fixed, minimum-sum, fewest-pairs and brute-force by real zlib
// cost with the preceding 32 KiB as dictionary), then compress the winner
// with zlib level 9. Fully deterministic: fixed work budgets, no clock reads.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const W = 1280;
const H = 720;
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];

// ---- CRC-32 (PNG's ISO 3309) ----
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- PNG writing ----
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}
function pngOfForm(width, height, form, idat) {
  const parts = [SIGNATURE, chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ---- PNG decoding (general: any accepted colour type, any filter) ----
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0, height = 0, colourType = 6, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  // Expand to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i] * 3;
      rgba[d] = palette[e]; rgba[d + 1] = palette[e + 1]; rgba[d + 2] = palette[e + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- Row filtering ----
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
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
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// ---- Image analysis ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([key, count]) => ({
    r: (key >>> 24) & 0xff, g: (key >>> 16) & 0xff, b: (key >>> 8) & 0xff, a: key & 0xff,
    word: key, count,
  }));
  return { opaque, grey, colours };
}

// One fully-transparent value the image may key by tRNS instead of an alpha
// channel: every pixel opaque or that exact value at alpha 0, and no opaque
// pixel of the same value. Null when there is none.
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

// Palette form: transparent entries first (by alpha), then by `order`.
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns });
  return forms;
}

// ---- Filtering an image's samples by a choice ----
// choice: fixed filter 0..4, 'minsum', 'pairs', or 'brute' (per-row zlib cost
// with the preceding 32 KiB of filtered output as dictionary, level 4).
const BRUTE_CONTEXT = 32768;
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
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
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t]);
      else if (choice === 'pairs') cost = pairsOf(trial[t], seen, ++stamp);
      else {
        const rowBuf = new Uint8Array(stride + 1);
        rowBuf[0] = t;
        rowBuf.set(trial[t], 1);
        const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
        cost = deflateSync(rowBuf, before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

// ---- Screening and compression ----
const L6 = { level: 6, memLevel: 8 };
const L6F = { level: 6, memLevel: 8, strategy: constants.Z_FILTERED };
const L9 = { level: 9, memLevel: 9 };
const L9F = { level: 9, memLevel: 9, strategy: constants.Z_FILTERED };
const L9M8 = { level: 9, memLevel: 8 };
const FINAL_CONFIGS = [L6, L6F, L9, L9F, L9M8];
const chunkBytes = (form) => (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);

// Compress one image; returns the finished PNG bytes.
function compressImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Stage 1: screen each form by its minimum-sum filtering at zlib level 6.
  const screened = forms.map((form) => {
    const data = filtered(form.samples, width, height, form.bpp, 'minsum');
    const bytes = deflateSync(data, L6).length + chunkBytes(form);
    return { form, data, bytes };
  });
  screened.sort((a, b) => a.bytes - b.bytes);
  const best1 = screened[0];

  // Stage 2: full filter search on the best form (and on any form within 5%).
  const candidates = [best1];
  for (let i = 1; i < screened.length; i++) {
    if (screened[i].bytes <= best1.bytes * 1.05) candidates.push(screened[i]);
  }
  let winner = null;
  for (const cand of candidates) {
    const { form } = cand;
    const choices = form.colourType === 3 ? [0, 'minsum', 'pairs', 'brute'] : [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];
    for (const choice of choices) {
      let data, bytes;
      if (choice === 'minsum') { data = cand.data; bytes = cand.bytes; }
      else {
        data = filtered(form.samples, width, height, form.bpp, choice);
        bytes = deflateSync(data, L6).length + chunkBytes(form);
      }
      if (winner === null || bytes < winner.bytes) winner = { form, data, bytes };
    }
  }

  // Stage 3: final deflate of the winner under several zlib settings; the
  // smallest stream wins. (Level 6 sometimes beats level 9 on this data, and
  // the filtered strategy often wins big, so never trust one setting.) Then
  // try the optimal-parse deflate and keep it when it is smaller — verified
  // by inflating it back first, so a bad stream can never ship.
  let idat = null;
  for (const cfg of FINAL_CONFIGS) {
    const z = deflateSync(winner.data, cfg);
    if (idat === null || z.length < idat.length) idat = z;
  }
  try {
    const opt = optimalDeflate(winner.data);
    if (opt.length < idat.length) {
      const back = inflateSync(opt);
      if (back.length === winner.data.length && back.equals(winner.data)) idat = opt;
    }
  } catch (e) { /* fall back to zlib's stream */ }
  return pngOfForm(width, height, winner.form, idat);
}

function main() {
  // The process driver maps the mounts through env vars; the docker sandbox
  // mounts the real /input and /output. Paths only, never a source of output
  // variation: the bytes written depend solely on the input bytes.
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  for (const id of IDS) {
    const input = readFileSync(`${inputDir}/${id}/image.png`);
    const { width, height, rgba } = decodePng(input);
    const png = compressImage(rgba, width, height);
    mkdirSync(`${outputDir}/${id}`, { recursive: true });
    writeFileSync(`${outputDir}/${id}/image.png`, png);
  }
}

// ---- Optimal-parse deflate (zopfli-style), written from scratch ----
// A second compressor for the winning filtered data: hash-chain LZ77 match
// finding, optimal parsing by dynamic programming under a Huffman cost
// model (iterated twice: fixed costs, then costs from the first parse's
// symbol frequencies), and a single dynamic-Huffman block. The output is
// kept only when it is smaller than zlib's best stream, so this can never
// make an image worse; it only costs time, bounded by fixed work budgets.
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const LEN_SYM = new Uint16Array(259);
for (let len = 3; len <= 258; len++) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  LEN_SYM[len] = 257 + lo;
}
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= d) lo = mid; else hi = mid - 1; }
  DIST_SYM[d] = lo;
}
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

// Huffman code lengths from frequencies, capped at maxBits. Built as an
// optimal Huffman tree; any length over the cap is repaired by tree surgery
// (collapse the two deepest sibling leaves into one at depth-1, split the
// least-frequent leaf at depth <= maxBits-1), which preserves both the
// symbol count and the Kraft sum (= 1), so the result is always a valid
// complete prefix code.
function buildLengths(freqs, maxBits) {
  const n = freqs.length;
  const len = new Int32Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  if (syms.length === 0) return len;
  if (syms.length === 1) { len[syms[0]] = 1; return len; }
  syms.sort((a, b) => freqs[a] - freqs[b] || a - b);
  const nodes = [];
  const parent = new Int32Array(n + syms.length * 2).fill(-1);
  const q1 = syms.slice();
  let q1i = 0;
  const q2 = [];
  let q2i = 0;
  let nextNode = n;
  const freqOf = (x) => (x < n ? freqs[x] : nodes[x - n].freq);
  const takeMin = () => {
    const a = q1i < q1.length ? q1[q1i] : null;
    const b = q2i < q2.length ? q2[q2i] : null;
    if (a === null) { q2i++; return b; }
    if (b === null) { q1i++; return a; }
    if (freqOf(a) <= freqOf(b)) { q1i++; return a; }
    q2i++; return b;
  };
  while (q1.length - q1i + (q2.length - q2i) > 1) {
    const x = takeMin();
    const y = takeMin();
    nodes.push({ freq: freqOf(x) + freqOf(y) });
    parent[x] = nextNode; parent[y] = nextNode;
    q2.push(nextNode);
    nextNode++;
  }
  for (const s of syms) {
    let d = 0, x = s;
    while (parent[x] !== -1) { d++; x = parent[x]; }
    len[s] = d;
  }
  for (;;) {
    let D = 0;
    for (const s of syms) if (len[s] > D) D = len[s];
    if (D <= maxBits) break;
    let a = -1, b = -1;
    for (const s of syms) {
      if (len[s] !== D) continue;
      if (a === -1 || freqs[s] < freqs[a]) { b = a; a = s; }
      else if (b === -1 || freqs[s] < freqs[b]) b = s;
    }
    const keep = freqs[a] <= freqs[b] ? a : b;
    const disp = keep === a ? b : a;
    len[keep] = D - 1;
    len[disp] = 0;
    let c = -1;
    for (const s of syms) {
      if (s === disp || len[s] < 1 || len[s] > maxBits - 1) continue;
      if (c === -1 || freqs[s] < freqs[c] || (freqs[s] === freqs[c] && len[s] > len[c])) c = s;
    }
    const d = len[c];
    len[c] = d + 1;
    len[disp] = d + 1;
  }
  return len;
}

function canonicalCodes(lengths) {
  const max = Math.max(...lengths);
  const blCount = new Int32Array(max + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(max + 2);
  let code = 0;
  for (let bits = 1; bits <= max; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = nextCode[l]++;
  }
  return codes;
}

class BitWriter {
  constructor() { this.bytes = []; this.buf = 0; this.cnt = 0; }
  write(value, n) {
    this.buf |= value << this.cnt;
    this.cnt += n;
    while (this.cnt >= 8) {
      this.bytes.push(this.buf & 0xff);
      this.buf >>>= 8;
      this.cnt -= 8;
    }
  }
  writeCode(code, len) {
    // Huffman codes go out most-significant bit first.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.cnt > 0) { this.bytes.push(this.buf & 0xff); this.buf = 0; this.cnt = 0; }
    return Uint8Array.from(this.bytes);
  }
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

// LZ77 match finding with hash chains: for every position, the longest match
// within the 32 KiB window (chain walk capped at 64 candidates, stopping
// early on a 258-byte match). Deterministic: fixed budgets, no clock.
const HASH_MASK = 32767, WINDOW = 32768, OPT_CHAIN = 64;
function findMatches(data) {
  const n = data.length;
  const bestLen = new Uint16Array(n);
  const bestDist = new Uint16Array(n);
  const head = new Int32Array(HASH_MASK + 1).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i + 2 < n; i++) {
    const h = ((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & HASH_MASK;
    let cand = head[h];
    let steps = 0;
    let bl = 0, bd = 0;
    const maxLen = Math.min(258, n - i);
    while (cand >= 0 && i - cand <= WINDOW && steps < OPT_CHAIN) {
      steps++;
      if (bl === 0 || data[cand + bl] === data[i + bl]) {
        let l = 0;
        while (l < maxLen && data[cand + l] === data[i + l]) l++;
        if (l > bl && l >= 3) { bl = l; bd = i - cand; if (l === maxLen) break; }
      }
      cand = prev[cand];
    }
    bestLen[i] = bl;
    bestDist[i] = bd;
    prev[i] = head[h];
    head[h] = i;
  }
  return { bestLen, bestDist };
}

// Optimal parsing: forward dynamic programming over the match table. At each
// position, a literal, or a match (the longest found, plus shorter lengths at
// length-code boundaries, at most 5 candidates). Costs are integer bit counts
// from the Huffman code lengths. Symbols are written into flat arrays from
// the end (backtrack order), so no per-symbol objects are allocated.
function optimalParse(data, matches, litCost, lenCostArr, distCostArr) {
  const n = data.length;
  const { bestLen, bestDist } = matches;
  const INF = 1e9;
  const cost = new Int32Array(n + 1).fill(INF);
  const choiceLen = new Int16Array(n + 1);
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; choiceLen[i + 1] = 0; }
    const ml = bestLen[i];
    if (ml >= 3) {
      const dist = bestDist[i];
      const dc = distCostArr[dist];
      let cand = ml;
      let tried = 0;
      for (;;) {
        const mc = c + lenCostArr[cand] + dc;
        if (mc < cost[i + cand]) { cost[i + cand] = mc; choiceLen[i + cand] = cand; choiceDist[i + cand] = dist; }
        tried++;
        if (tried >= 5 || cand <= 3) break;
        let b = cand - 1;
        while (b > 3 && LEN_SYM[b] === LEN_SYM[b + 1]) b--;
        if (b === cand) break;
        cand = b;
      }
    }
  }
  const kind = new Uint8Array(n);
  const a = new Int32Array(n);
  const b = new Int32Array(n);
  let pos = n;
  let j = n;
  while (j > 0) {
    const len = choiceLen[j];
    pos--;
    if (len === 0) { kind[pos] = 0; a[pos] = data[j - 1]; j -= 1; }
    else { kind[pos] = 1; a[pos] = len; b[pos] = choiceDist[j]; j -= len; }
  }
  return { kind, a, b, start: pos, count: n - pos };
}

function costsFromLengths(litLen, distLen) {
  const litCost = new Int32Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] > 0 ? litLen[i] : 15;
  const lenCostArr = new Int32Array(259);
  for (let len = 3; len <= 258; len++) {
    const s = LEN_SYM[len];
    lenCostArr[len] = litCost[s] + LEN_EXTRA[s - 257];
  }
  const distCostArr = new Int32Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distCostArr[d] = (distLen[s] > 0 ? distLen[s] : 15) + DIST_EXTRA[s];
  }
  return { litCost, lenCostArr, distCostArr };
}

function symbolFreqs(sym, litFreq, distFreq) {
  const { kind, a, b, start, count } = sym;
  for (let k = start; k < start + count; k++) {
    if (kind[k] === 0) litFreq[a[k]]++;
    else { litFreq[LEN_SYM[a[k]]]++; distFreq[DIST_SYM[b[k]]]++; }
  }
}

// One dynamic-Huffman deflate block holding the symbol stream.
function encodeDynamic(sym) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  symbolFreqs(sym, litFreq, distFreq);
  litFreq[256]++;
  if (distFreq.every((x) => x === 0)) distFreq[0] = 1;
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  let hlit = 257;
  for (let i = 285; i >= 257; i--) if (litLen[i] > 0) { hlit = i + 1; break; }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) if (distLen[i] > 0) { hdist = i + 1; break; }
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  const items = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); items.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { items.push([17, r - 3, 3]); r = 0; }
      while (r-- > 0) items.push([0, 0, 0]);
    } else {
      items.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); items.push([16, take - 3, 2]); r -= take; }
      while (r-- > 0) items.push([v, 0, 0]);
    }
    i += run;
  }
  const clFreq = new Int32Array(19);
  for (const [s] of items) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 4;
  for (let k = 18; k >= 4; k--) if (clLen[ORDER[k]] > 0) { hclen = k + 1; break; }
  const clCode = canonicalCodes(clLen);
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  const w = new BitWriter();
  w.write(1, 1);
  w.write(2, 2);
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[ORDER[k]], 3);
  for (const [s, extra, bits] of items) {
    w.writeCode(clCode[s], clLen[s]);
    if (bits > 0) w.write(extra, bits);
  }
  const { kind, a, b, start, count } = sym;
  for (let k = start; k < start + count; k++) {
    if (kind[k] === 0) {
      w.writeCode(litCode[a[k]], litLen[a[k]]);
    } else {
      const len = a[k];
      const ls = LEN_SYM[len];
      w.writeCode(litCode[ls], litLen[ls]);
      const le = LEN_EXTRA[ls - 257];
      if (le > 0) w.write(len - LEN_BASE[ls - 257], le);
      const ds = DIST_SYM[b[k]];
      w.writeCode(distCode[ds], distLen[ds]);
      const de = DIST_EXTRA[ds];
      if (de > 0) w.write(b[k] - DIST_BASE[ds], de);
    }
  }
  w.writeCode(litCode[256], litLen[256]);
  return w.finish();
}

// The optimal-parse zlib stream of `data` (two cost-model passes), or null
// if anything about it looks off (defensive: the caller falls back to zlib).
function optimalDeflate(data) {
  const matches = findMatches(data);
  let costs = costsFromLengths(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let sym = optimalParse(data, matches, costs.litCost, costs.lenCostArr, costs.distCostArr);
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  symbolFreqs(sym, litFreq, distFreq);
  litFreq[256]++;
  if (distFreq.every((x) => x === 0)) distFreq[0] = 1;
  costs = costsFromLengths(buildLengths(litFreq, 15), buildLengths(distFreq, 15));
  sym = optimalParse(data, matches, costs.litCost, costs.lenCostArr, costs.distCostArr);
  const raw = encodeDynamic(sym);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// Entry point last: everything above (including the deflate tables) must be
// evaluated first, or the consts are still in their temporal dead zone.
main();
