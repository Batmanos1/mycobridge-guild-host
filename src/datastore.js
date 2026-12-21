'use strict';

// Where the bot's data lives. Each data file (links, nicknames, the opt-out lists, catalogue likes, ranks, channels) is
// kept in memory by its own module and written to disk as before. With MONGODB_URI set, every file is also copied to
// MongoDB, so the data survives losing the host:
// - at startup the newer copy of each file wins (disk or MongoDB) and the other side is brought up to date;
// - every save goes to MongoDB a second later (saves close together go once), retried until it gets there;
// - MongoDB keeps older versions of each file in file_history (one every 10 minutes at most, the last 50 per file);
// - when the disk is (nearly) full, files stop being written to it and MongoDB holds them; once there is room again
//   the disk copies are brought up to date;
// - when memory runs high, the caches that can be fetched again (pictures, message history, forum lists) are dropped.
// Without MONGODB_URI (or the mongodb package) the bot keeps its data on disk only, exactly as before.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const v8 = require('v8');
const config = require('./config');

const FILES = {
  links: config.LINKS_FILE,
  nicks: config.NICKS_FILE,
  optout: config.OPTOUT_FILE,
  relayOptout: config.RELAY_OPTOUT_FILE,
  catalogueLikes: config.CATALOGUE_LIKES_FILE,
  catalogueReports: config.CATALOGUE_REPORTS_FILE,
  ranks: config.RANKS_FILE,
  channels: config.CHANNELS_FILE,
  guildBots: config.DIRECTORY_FILE,
  guildPills: config.GUILD_PILLS_FILE,
  globalBadges: config.GLOBAL_BADGES_FILE,
  logs: config.LOGS_FILE,
  gameLogs: config.GAME_LOGS_FILE,
  tunnelKey: config.TUNNEL_KEY_FILE,
};
const nameOf = new Map(Object.entries(FILES).map(([name, file]) => [path.resolve(file), name]));

const SAVE_DELAY_MS = 1000;
const RETRY_MAX_MS = 60 * 1000;
const RECONNECT_MS = 30 * 1000;
const RECONNECT_MAX_MS = 5 * 60 * 1000;
const HISTORY_EVERY_MS = 10 * 60 * 1000;
const HISTORY_KEEP = 50;
// Below this much free disk, data files are left to MongoDB.
const LOW_DISK_BYTES = 50 * 1024 * 1024;
// Memory use (of the heap, or of the container's limit) above which the caches are dropped.
const HIGH_MEMORY = 0.85;
const WATCH_MS = 30 * 1000;
const PRESSURE_LOG_MS = 10 * 60 * 1000;

let client = null;
// The MongoDB collections, while connected: one document per data file, and their older versions.
let files = null;
let history = null;
// name -> JSON loaded from MongoDB at startup because it was newer than the disk (read by readJson).
const restoredJson = new Map();
// name -> JSON saved since, not yet in MongoDB.
const pending = new Map();
// Files that were missing on disk while MongoDB couldn't be reached at startup: the bot started them empty, so they are
// never sent over a copy MongoDB already has (that one is the real data: restart the bot to get it back).
const missingAtStart = new Set();
const held = new Set();
const lastHistory = new Map();
// name -> { file, json } not written to disk while it was full, written once there is room again.
const skippedOnDisk = new Map();
let diskLow = false;
let lastDiskTry = 0;
const DISK_RETRY_MS = 5 * 60 * 1000;
let saveTimer = null;
let retryMs = SAVE_DELAY_MS;
let flushing = null;
let reconnectMs = RECONNECT_MS;
const lowMemoryHooks = [];
let lastPressureLog = 0;

const hashOf = (json) => crypto.createHash('sha256').update(json).digest('hex');
const enabled = () => client !== null;

// ---- startup ----
// Connects to MongoDB and brings both copies of every file in step. Call it (and wait for it) before any module that
// loads data is required. Never throws: without MongoDB the bot starts from disk and keeps trying in the background.
async function init() {
  // In the desktop app, Stop asks the bot to finish its saves first.
  process.parentPort?.on('message', (e) => { if (e?.data?.type === 'stop') shutdown('stop'); });
  if (!config.MONGODB_URI) {
    console.log('data: MONGODB_URI is not set, data is kept on disk only');
    return;
  }
  let mongodb;
  try {
    mongodb = require('mongodb');
  } catch {
    console.error('data: the "mongodb" package is missing (npm install), data is kept on disk only');
    return;
  }
  client = new mongodb.MongoClient(config.MONGODB_URI, { serverSelectionTimeoutMS: 10000, appName: 'sporax' });
  startWatching();
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  try {
    await connect(true);
  } catch (err) {
    for (const [name, file] of Object.entries(FILES)) if (!readLocal(file)) missingAtStart.add(name);
    console.error(`data: MongoDB can't be reached (${err.message}). Starting from the files on disk, trying again in`
      + ` ${RECONNECT_MS / 1000}s.`);
    scheduleReconnect();
  }
}

// startup: the bot hasn't loaded its data yet, so a newer copy in MongoDB is used. Later (a reconnect) the bot already
// runs on its own copy, which is then the one kept (MongoDB's older one goes to file_history).
async function connect(startup) {
  await client.connect();
  const db = client.db(config.MONGODB_DB);
  const col = db.collection('files');
  const hist = db.collection('file_history');
  await hist.createIndex({ file: 1, savedAt: -1 });
  const remote = new Map((await col.find({ _id: { $in: Object.keys(FILES) } }).toArray()).map((d) => [d._id, d]));
  let restored = 0;
  let toSend = 0;
  for (const [name, file] of Object.entries(FILES)) {
    if (pending.has(name)) continue;
    const doc = remote.get(name);
    const local = readLocal(file);
    if (!doc) {
      if (local) {
        pending.set(name, local.json);
        toSend++;
      }
      continue;
    }
    if (local && local.hash === doc.hash) continue;
    if (startup && (!local || config.DATA_FROM_MONGODB || doc.updatedAt > local.mtime)) {
      // The disk's copy is kept before MongoDB's replaces it.
      if (local) backupLocal(file);
      restoredJson.set(name, doc.json);
      writeLocal(file, pretty(doc.json));
      restored++;
    } else if (!startup && missingAtStart.has(name)) {
      held.add(name);
      console.error(`data: ${name} was missing on disk when the bot started, but MongoDB has it. Restart the bot to`
        + ' load it from MongoDB (until then it is not saved there, so MongoDB\'s copy stays as it is).');
    } else if (local) {
      pending.set(name, local.json);
      toSend++;
    }
  }
  files = col;
  history = hist;
  reconnectMs = RECONNECT_MS;
  console.log(`data: MongoDB connected (${config.MONGODB_DB}): ${restored} file(s) restored from it, ${toSend} to send`
    + (startup && config.DATA_FROM_MONGODB ? ' (DATA_FROM_MONGODB: MongoDB\'s copy was used, the old files are in data-backup/)' : ''));
  startHostCheck(db);
  if (pending.size) await flush();
}

// ---- moving hosts ----
// The same MongoDB data used by two running copies of the bot (say the old host was left on after moving) would have
// each overwrite the other's changes. Each copy notes itself in MongoDB every minute; a copy that sees another one
// active says so in its log.
const HOST_ID = crypto.randomBytes(8).toString('hex');
const HOST_EVERY_MS = 60 * 1000;
let hostTimer = null;
let toldOtherHost = 0;
function startHostCheck(db) {
  const col = db.collection('active_host');
  const beat = async () => {
    try {
      const now = Date.now();
      const other = await col.findOne({ _id: 'bot' });
      if (other && other.id !== HOST_ID && now - other.seenAt < HOST_EVERY_MS * 2.5 && now - toldOtherHost > 30 * 60 * 1000) {
        toldOtherHost = now;
        console.error('data: another copy of this bot is using the same MongoDB data right now (on another computer or'
          + ' host). Stop the one you don\'t use, or the two will overwrite each other\'s changes.');
      }
      await col.updateOne({ _id: 'bot' }, { $set: { id: HOST_ID, seenAt: now, kind: process.parentPort ? 'app' : 'server' } }, { upsert: true });
    } catch {
      // checked again next minute
    }
  };
  beat();
  if (!hostTimer) hostTimer = setInterval(beat, HOST_EVERY_MS).unref();
}

// A copy of a data file, before MongoDB's copy replaces it at startup.
let backupDir = '';
function backupLocal(file) {
  try {
    if (!backupDir) backupDir = path.join(config.DATA, 'data-backup', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(file, path.join(backupDir, path.basename(file)));
  } catch (err) {
    console.error(`data: couldn't back up ${path.basename(file)} (${err.message})`);
  }
}

function scheduleReconnect() {
  setTimeout(() => {
    connect(false).catch((err) => {
      reconnectMs = Math.min(reconnectMs * 2, RECONNECT_MAX_MS);
      console.error(`data: MongoDB still can't be reached (${err.message}), trying again in ${reconnectMs / 1000}s`);
      scheduleReconnect();
    });
  }, reconnectMs).unref();
}

// ---- reading and saving (util.readJson and util.writeJson come here) ----
// A data file as MongoDB had it at startup when that was newer than the disk, else undefined (read the disk).
function restored(file) {
  const name = nameOf.get(path.resolve(file));
  const json = name && restoredJson.get(name);
  return json === undefined || json === null ? undefined : JSON.parse(json);
}

// Writes a file to disk (unless the disk is full and MongoDB has it) and, for a data file, sends it to MongoDB.
function save(file, value, indent) {
  const text = JSON.stringify(value, null, indent);
  const name = nameOf.get(path.resolve(file));
  if (diskLow && enabled() && name) skippedOnDisk.set(name, { file, json: text });
  else if (writeLocal(file, text) && name) skippedOnDisk.delete(name);
  else if (name && enabled()) skippedOnDisk.set(name, { file, json: text });
  if (!name || !enabled()) return;
  restoredJson.delete(name);
  pending.set(name, JSON.stringify(value));
  scheduleSave(SAVE_DELAY_MS);
}

// ---- disk ----
function readLocal(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const json = JSON.stringify(parsed);
    return { json, hash: hashOf(json), mtime: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

const pretty = (json) => JSON.stringify(JSON.parse(json), null, 2);

// Written to a temporary file first and then renamed, so a crash never leaves half a file. Only the bot's user can
// read it. Returns whether it was written.
function writeLocal(file, text) {
  const tmp = `${file}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // nothing to clean up
    }
    if (err.code === 'ENOSPC' || err.code === 'EDQUOT') {
      if (!diskLow) {
        console.error(`data: the disk is full${enabled() ? ', data files are kept in MongoDB' : ''}`);
        require('./logs').post('bot', `💾 The disk is full${enabled() ? ': data files are kept in MongoDB' : ': data may not be saved'}`);
      }
      diskLow = true;
    } else {
      console.error(`data: couldn't write ${path.basename(file)}: ${err.message}`);
    }
    return false;
  }
}

// ---- MongoDB ----
function scheduleSave(ms) {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush();
  }, ms);
}

const waiting = () => [...pending.keys()].some((name) => !held.has(name));

// Sends every waiting file to MongoDB. Saves made meanwhile go in the next round.
function flush() {
  if (flushing) return flushing;
  if (!files) return Promise.resolve();
  flushing = (async () => {
    for (const [name, json] of [...pending]) {
      if (held.has(name)) continue;
      await upload(name, json);
      if (pending.get(name) === json) pending.delete(name);
    }
    retryMs = SAVE_DELAY_MS;
  })()
    .catch((err) => {
      console.error(`data: saving to MongoDB failed (${err.message}), trying again in ${retryMs / 1000}s`);
      const wait = retryMs;
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
      scheduleSave(wait);
    })
    .finally(() => {
      flushing = null;
      if (waiting()) scheduleSave(SAVE_DELAY_MS);
    });
  return flushing;
}

async function upload(name, json) {
  const hash = hashOf(json);
  const now = Date.now();
  const prev = await files.findOne({ _id: name });
  if (prev && prev.hash === hash) return;
  // The copy being replaced becomes a version in file_history (at most one every HISTORY_EVERY_MS per file).
  if (prev && now - (lastHistory.get(name) || 0) >= HISTORY_EVERY_MS) {
    await history.insertOne({ file: name, json: prev.json, hash: prev.hash, updatedAt: prev.updatedAt, savedAt: now });
    lastHistory.set(name, now);
    const old = await history.find({ file: name }, { projection: { _id: 1 } }).sort({ savedAt: -1 })
      .skip(HISTORY_KEEP).toArray();
    if (old.length) await history.deleteMany({ _id: { $in: old.map((d) => d._id) } });
  }
  // Stored as JSON text: player names and ids are used as keys, and MongoDB is picky about some key names.
  await files.replaceOne({ _id: name }, { json, hash, updatedAt: now, bytes: json.length }, { upsert: true });
}

// ---- watching disk and memory ----
function startWatching() {
  setInterval(() => {
    checkDisk();
    checkMemory();
  }, WATCH_MS).unref();
}

function checkDisk() {
  let free;
  try {
    const s = fs.statfsSync(path.dirname(path.resolve(config.LINKS_FILE)));
    free = s.bavail * s.bsize;
  } catch {
    return;
  }
  const low = free < LOW_DISK_BYTES;
  if (low && !diskLow) {
    console.error(`data: under ${LOW_DISK_BYTES / 1024 / 1024} MB of disk left, data files are kept in MongoDB`);
    diskLow = true;
  }
  // Room again: the files kept back are written (tried at most every 5 minutes, as a full quota looks like room).
  const now = Date.now();
  if (!low && diskLow && now - lastDiskTry >= DISK_RETRY_MS) {
    lastDiskTry = now;
    diskLow = false;
    for (const [name, { file, json }] of [...skippedOnDisk]) if (writeLocal(file, json)) skippedOnDisk.delete(name);
    if (!diskLow) {
      console.log('data: there is room on the disk again, the data files there are up to date');
      require('./logs').post('bot', '💾 There is room on the disk again');
    }
  }
}

// The container's memory limit (Linux cgroups), or 0 when there is none to find.
function containerLimit() {
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const n = Number(fs.readFileSync(f, 'utf8').trim());
      if (Number.isFinite(n) && n > 0 && n < 2 ** 50) return n;
    } catch {
      // not there
    }
  }
  return 0;
}

function checkMemory() {
  const { heapUsed, rss } = process.memoryUsage();
  const heapShare = heapUsed / v8.getHeapStatistics().heap_size_limit;
  const limit = containerLimit();
  const rssShare = limit ? rss / limit : 0;
  if (Math.max(heapShare, rssShare) < HIGH_MEMORY) return;
  for (const hook of lowMemoryHooks) {
    try {
      hook();
    } catch (err) {
      console.error('data: dropping a cache failed:', err.message);
    }
  }
  const now = Date.now();
  if (now - lastPressureLog >= PRESSURE_LOG_MS) {
    lastPressureLog = now;
    const mb = (n) => Math.round(n / 1024 / 1024);
    console.error(`data: memory is high (heap ${mb(heapUsed)} MB, total ${mb(rss)} MB${limit ? ` of ${mb(limit)} MB` : ''}),`
      + ' dropped the caches that can be fetched again');
  }
}

// Something to run when memory runs high: drop a cache whose contents can be fetched again.
function onLowMemory(hook) {
  lowMemoryHooks.push(hook);
}

// ---- shutting down ----
// Sends what is still waiting to MongoDB (for up to 5 seconds) before the bot stops.
async function shutdown(signal) {
  if (files && waiting()) {
    console.log(`data: ${signal}: saving to MongoDB before stopping`);
    clearTimeout(saveTimer);
    saveTimer = null;
    await Promise.race([flush(), new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
  // No longer the active copy: moving to another host right away gives no warning there.
  if (files) {
    await Promise.race([
      client.db(config.MONGODB_DB).collection('active_host').deleteOne({ _id: 'bot', id: HOST_ID }).catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
  await client?.close().catch(() => {});
  process.exit(0);
}

module.exports = { init, restored, save, onLowMemory };
