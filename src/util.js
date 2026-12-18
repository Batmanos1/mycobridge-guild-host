'use strict';

// Small helpers used all over the bot: text cleaning, URLs, JSON files, rate limits and shared fetches.
const fs = require('fs');
const { AVATAR_URL } = require('./config');

// ---- text ----
// One line of text: every control character (line breaks too) becomes a space.
function cleanText(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

// A block of text: control characters are dropped, but line breaks and tabs are kept.
function cleanBlock(value, max) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

// ---- URLs ----
function safeUrl(value) {
  try {
    const u = new URL(String(value));
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.href.length <= 500 ? u.href : '';
  } catch {
    return '';
  }
}

// An https URL, or null.
function parseUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

const onSite = (host, site) => host === site || host.endsWith(`.${site}`);

// A player's head picture, by UUID (or by name when the UUID isn't known).
const avatarUrl = (key) => AVATAR_URL.replace('{uuid}', encodeURIComponent(key));

// Reads a response body, but never more than max bytes.
async function readCapped(res, max) {
  if (Number(res.headers.get('content-length') || 0) > max) throw new Error('too large');
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > max) throw new Error('too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ---- JSON files ----
// The parsed file, or undefined when it is missing or broken. A data file MongoDB had a newer copy of at startup comes
// from there (datastore.js).
function readJson(file) {
  const restored = require('./datastore').restored(file);
  if (restored !== undefined) return restored;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

// Written to a temporary file first and then renamed, so a crash never leaves half a file, and (a data file) copied to
// MongoDB when it is set up (datastore.js).
function writeJson(file, value, indent) {
  require('./datastore').save(file, value, indent);
}

// ---- concurrency ----
// Players who ask for the same thing at the same moment (everyone reconnecting after a restart, one GIF on several
// screens) share a single fetch instead of each starting their own.
const inFlight = new Map();
function shared(key, fn) {
  let p = inFlight.get(key);
  if (!p) {
    p = fn().finally(() => inFlight.delete(key));
    inFlight.set(key, p);
  }
  return p;
}

// fn over every item, at most `limit` at a time; the results keep the items' order.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ---- rate limits ----
const buckets = new Map();

// True once key has been used more than max times in the last windowMs.
function limited(key, max, windowMs) {
  const now = Date.now();
  const hits = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  hits.push(now);
  buckets.set(key, hits);
  return hits.length > max;
}

// Kept as long as the longest limit (new forum posts, 5 minutes), so no limit is reset early.
function pruneLimits(now) {
  for (const [k, hits] of buckets) if (!hits.some((t) => now - t < 5 * 60 * 1000)) buckets.delete(k);
}

// Drops the entries of a { at, ... } cache that are maxAge or older.
function sweep(map, now, maxAge) {
  for (const [k, v] of map) if (now - v.at >= maxAge) map.delete(k);
}

// ---- WebSocket ----
function send(ws, payload) {
  ws.send(JSON.stringify(payload));
}

function sendIfOpen(ws, payload) {
  if (ws.readyState === 1) ws.send(JSON.stringify(payload));
}

module.exports = {
  cleanText, cleanBlock, safeUrl, parseUrl, onSite, avatarUrl, readCapped,
  readJson, writeJson, shared, mapLimit, limited, pruneLimits, sweep, send, sendIfOpen,
};
