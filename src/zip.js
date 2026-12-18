'use strict';

// Reads a .zip (the bot's update) in memory, with limits. Only plain files come out, with checked relative names:
// nothing can point outside the bot's folder. Used only after the zip's signature was checked (update-verify.js).
const zlib = require('zlib');

const MAX_FILES = 2000;
const MAX_TOTAL = 60 * 1024 * 1024;

function safeName(name) {
  if (!name || name.length > 300 || /[\\:\u0000-\u001f]/.test(name) || name.startsWith('/')) return false;
  return name.split('/').every((part) => part !== '..' && part !== '.');
}

// Returns [{ name, data }] for every file (folders are left out). Throws if the zip is damaged or breaks a limit.
function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('not a zip');
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  if (count > MAX_FILES) throw new Error('too many files');
  const out = [];
  let total = 0;
  for (let n = 0; n < count; n += 1) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged zip');
    const flags = buf.readUInt16LE(at + 8);
    const method = buf.readUInt16LE(at + 10);
    const packed = buf.readUInt32LE(at + 20);
    const size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const skip = nameLen + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    at += 46 + skip;
    if (name.endsWith('/')) continue; // a folder
    if (!safeName(name)) throw new Error(`unsafe file name in zip: ${JSON.stringify(name.slice(0, 80))}`);
    if (flags & 1) throw new Error('encrypted zip');
    total += size;
    if (total > MAX_TOTAL || packed > MAX_TOTAL) throw new Error('zip too big');
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new Error('damaged zip');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    if (start + packed > buf.length) throw new Error('damaged zip');
    const raw = buf.subarray(start, start + packed);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = zlib.inflateRawSync(raw, { maxOutputLength: size + 1 });
    else throw new Error('unsupported zip');
    if (data.length !== size) throw new Error('damaged zip');
    out.push({ name, data });
  }
  return out;
}

module.exports = { readZip, safeName };
