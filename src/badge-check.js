'use strict';

// Which custom badges are allowed to show: only badges of themes in the theme catalogue (the mod itself also allows
// its built-in themes' badges). A badge from any other theme shows as the normal mushroom, so nobody can put a badge
// on their name that no one has checked.
//
// The badge of each catalogue theme is read from its .mycotheme file (a zip with mushroom.png in it): when it is
// shared, and for older posts the first time someone shows a badge that isn't known yet. Only the badges' pixels are
// kept, in memory, never the files.
const zlib = require('zlib');

const W = 8;
const H = 7;
const MAX_FILE = 1536 * 1024;

// post id -> the badge pixels of its theme ('' when it has none)
const byPost = new Map();
let approved = new Set();
const rebuild = () => { approved = new Set([...byPost.values()].filter(Boolean)); };

const isApproved = (px) => Boolean(px) && approved.has(px);

// The badges of the mod's own themes (preset-badges.json, read from the released mod). Only needed for mods older
// than 1.0.8, which can't check badges themselves: they are sent only badges that are checked or one of these.
const PRESETS = new Set(Object.values(require('./preset-badges.json')));
const isPreset = (px) => Boolean(px) && PRESETS.has(px);

// A badge as one mod gets it. Mods from 1.0.8 on (checks: true) get every badge with ok, and decide themselves
// (they also know the built-in ones). Older mods would show any badge, so they only get the allowed ones.
function badgeFor(checks, badge) {
  if (!badge || !badge.px) return null;
  const ok = isApproved(badge.px);
  if (checks) return { ...badge, ok };
  return ok || isPreset(badge.px) ? { ...badge, ok } : null;
}

// ---- reading a theme file ----
// One file from a zip, or null. Only what the mod writes is needed: stored or deflated entries.
function unzipOne(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && at + 46 <= buf.length; n += 1) {
    if (buf.readUInt32LE(at) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    at += 46 + nameLen + extraLen + commentLen;
    if (name !== wanted) continue;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50 || size > 64 * 1024) return null;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) return data;
    if (method === 8) return zlib.inflateRawSync(data, { maxOutputLength: 64 * 1024 });
    return null;
  }
  return null;
}

// An 8x7 PNG as the mod's badge text: each pixel as RRGGBB, or "------" when it is mostly see-through. Null when it
// isn't an 8-bit RGBA or RGB picture of that size.
function badgeOfPng(png) {
  if (!png || png.length < 33 || png.readUInt32BE(0) !== 0x89504e47) return null;
  let at = 8;
  let w = 0;
  let h = 0;
  let type = -1;
  const idat = [];
  while (at + 8 <= png.length) {
    const len = png.readUInt32BE(at);
    const kind = png.toString('latin1', at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') {
      w = body.readUInt32BE(0);
      h = body.readUInt32BE(4);
      if (body[8] !== 8 || body[12] !== 0) return null;
      type = body[9];
    } else if (kind === 'IDAT') {
      idat.push(body);
    } else if (kind === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (w !== W || h !== H || !bpp) return null;
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: 4096 });
  const stride = W * bpp;
  const out = Buffer.alloc(stride * H);
  for (let y = 0; y < H; y += 1) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x += 1) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= bpp ? out[y * stride + x - bpp] : 0;
      const b = y > 0 ? out[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[(y - 1) * stride + x - bpp] : 0;
      let p = 0;
      if (filter === 1) p = a;
      else if (filter === 2) p = b;
      else if (filter === 3) p = (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[y * stride + x] = (v + p) & 255;
    }
  }
  let text = '';
  for (let i = 0; i < W * H; i += 1) {
    const alpha = bpp === 4 ? out[i * 4 + 3] : 255;
    text += alpha < 128 ? '------' : out.subarray(i * bpp, i * bpp + 3).toString('hex').toUpperCase();
  }
  return text;
}

// The badge of a .mycotheme file ('' when it has none or it can't be read).
function badgeOfTheme(file) {
  try {
    return badgeOfPng(unzipOne(file, 'mushroom.png')) || '';
  } catch {
    return '';
  }
}

// ---- the catalogue's badges ----
// A theme was shared (its file is at hand) or a post is known.
function addPost(id, file) {
  byPost.set(id, badgeOfTheme(file));
  rebuild();
}

function removePost(id) {
  if (byPost.delete(id)) rebuild();
}

// Reads the badges of catalogue posts not read yet. posts: [{ id, file (url) }]. Few at a time, each file once.
let scanning = null;
async function scan(posts, download) {
  if (scanning) return scanning;
  scanning = (async () => {
    for (const p of posts) {
      if (byPost.has(p.id) || !p.file) continue;
      try {
        byPost.set(p.id, badgeOfTheme(await download(p.file, MAX_FILE)));
      } catch {
        // tried again on the next scan
      }
    }
    // Posts that are gone (or hidden) no longer count.
    const live = new Set(posts.map((p) => p.id));
    for (const id of [...byPost.keys()]) if (!live.has(id)) byPost.delete(id);
    rebuild();
  })().finally(() => { scanning = null; });
  return scanning;
}

module.exports = { isApproved, isPreset, badgeFor, addPost, removePost, scan, badgeOfTheme, badgeOfPng };
