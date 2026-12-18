'use strict';

// MycoBridge Guild Host: a desktop app that runs a guild's MycoBridge bot on the owner's own computer.
// The bot (index.js and src/, the same code server hosts run) runs in its own process; this file starts and stops it,
// keeps its settings, and shows its log and stats. The window only gets what preload.js passes on.
const { app, BrowserWindow, ipcMain, shell, safeStorage, utilityProcess, dialog, net, Menu, Tray, nativeImage } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');
const { verify, assetNames, VERSION_RE } = require('../src/update-verify');

const ROOT = path.join(__dirname, '..');
// The release number (it may have 4 parts, like 1.0.9.1; package.json's own version has 3 for the build tools).
const PKG = require('../package.json');
const VERSION = PKG.mycobridgeVersion || PKG.version;
const REPO = 'Batmanos1/mycobridge-guild-host';
const PAGE = `https://github.com/${REPO}`;

// Only these pages are ever opened, in the player's own browser.
const LINKS = {
  repo: PAGE,
  releases: `${PAGE}/releases`,
  readme: `${PAGE}#readme`,
  license: `${PAGE}/blob/main/LICENSE`,
  discordApps: 'https://discord.com/developers/applications',
};

app.setName('MycoBridge Guild Host');
if (!app.requestSingleInstanceLock()) app.quit();

const USER = () => app.getPath('userData');
const DATA = () => path.join(USER(), 'data');
const SETTINGS_FILE = () => path.join(USER(), 'settings.json');

// ---- settings ----
// Kept in the app's own folder. The token and the MongoDB address are encrypted with the computer's own key store
// (Windows: DPAPI) and are never sent back to the window: it only learns whether they are set.

const SECRET = ['DISCORD_TOKEN', 'MONGODB_URI'];
const FIELDS = ['DISCORD_TOKEN', 'GUILD_NAME', 'GUILD_PREFIX', 'BRIDGE_CHANNEL_ID', 'PUBLIC_URL', 'PORT',
  'DISCORD_INVITE_URL', 'LINKED_ROLE_ID', 'RANK_EDITORS', 'MONGODB_URI', 'MONGODB_DB',
  // The bot's look on Discord (src/profile.js).
  'BOT_NAME', 'BOT_AVATAR', 'BOT_ABOUT', 'BOT_STATUS', 'BOT_ACTIVITY_TYPE', 'BOT_ACTIVITY_TEXT', 'BOT_ACTIVITY_URL'];
const MAX_LEN = { BOT_ABOUT: 800, BOT_ACTIVITY_TEXT: 120, BOT_NAME: 32 };
const KEY_RE = /^[A-Z][A-Z0-9_]{1,40}$/;
// Settings the app sets itself, or that would point the bot somewhere else on this computer.
const NOT_EXTRA = new Set([...FIELDS, 'DATA_DIR', 'DATA_FROM_MONGODB', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE', 'PATH']);

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8'));
  } catch {
    return { values: {}, secrets: {}, extra: '', autoStart: false, autoRestart: true, toTray: true };
  }
}

function writeSettings(s) {
  fs.mkdirSync(USER(), { recursive: true });
  const tmp = `${SETTINGS_FILE()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SETTINGS_FILE());
}

function secret(s, key) {
  const v = s.secrets?.[key];
  if (!v) return '';
  try {
    return safeStorage.decryptString(Buffer.from(v, 'base64'));
  } catch {
    return '';
  }
}

// "KEY=value" lines from the Advanced box, checked.
function extraLines(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    const key = at > 0 ? line.slice(0, at).trim() : '';
    if (!KEY_RE.test(key) || NOT_EXTRA.has(key)) continue;
    out[key] = line.slice(at + 1).trim().slice(0, 2000);
  }
  return out;
}

function forWindow() {
  const s = readSettings();
  const values = {};
  for (const k of FIELDS) if (!SECRET.includes(k)) values[k] = String(s.values?.[k] ?? '');
  return {
    values,
    set: Object.fromEntries(SECRET.map((k) => [k, Boolean(s.secrets?.[k])])),
    extra: String(s.extra || ''),
    autoStart: s.autoStart === true,
    autoRestart: s.autoRestart !== false,
    toTray: s.toTray !== false,
    fromMongoNext: s.fromMongoNext === true,
    canEncrypt: safeStorage.isEncryptionAvailable(),
  };
}

function check(values) {
  const v = (k) => String(values[k] || '').trim();
  if (v('BRIDGE_CHANNEL_ID') && !/^\d{5,25}$/.test(v('BRIDGE_CHANNEL_ID'))) return 'The guild chat channel must be a channel ID (a long number).';
  if (v('LINKED_ROLE_ID') && !/^\d{5,25}$/.test(v('LINKED_ROLE_ID'))) return 'The linked role must be a role ID (a long number).';
  if (v('PUBLIC_URL') && !/^wss:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[^\s]*)?$/.test(v('PUBLIC_URL'))) return 'The public address must start with wss://';
  if (v('PORT') && !(/^\d{1,5}$/.test(v('PORT')) && Number(v('PORT')) > 0 && Number(v('PORT')) < 65536)) return 'The port must be a number from 1 to 65535.';
  if (v('GUILD_PREFIX') && !/^[A-Za-z]{2,4}$/.test(v('GUILD_PREFIX'))) return 'The guild tag is 2 to 4 letters.';
  if (v('MONGODB_DB') && !/^[A-Za-z0-9_-]{1,38}$/.test(v('MONGODB_DB'))) return 'The database name can only have letters, numbers, - and _.';
  if (v('BOT_NAME') && v('BOT_NAME').length < 2) return 'The bot\'s name needs at least 2 characters.';
  if (v('BOT_AVATAR') && !AVATAR_RE.test(v('BOT_AVATAR'))) return 'Choose the profile picture with the button.';
  if (v('BOT_STATUS') && !['online', 'idle', 'dnd', 'invisible'].includes(v('BOT_STATUS'))) return 'Pick a status from the list.';
  if (v('BOT_ACTIVITY_TYPE') && !['playing', 'watching', 'listening', 'competing', 'streaming', 'custom', 'none'].includes(v('BOT_ACTIVITY_TYPE'))) return 'Pick an activity from the list.';
  if (v('BOT_ACTIVITY_URL') && !/^https:\/\/(www\.)?(twitch\.tv|youtube\.com)\/\S{1,200}$/.test(v('BOT_ACTIVITY_URL'))) return 'The stream link must be a twitch.tv or youtube.com link.';
  return '';
}

function saveFromWindow(input) {
  const s = readSettings();
  const values = { ...(s.values || {}) };
  for (const k of FIELDS) {
    if (SECRET.includes(k) || input?.values?.[k] === undefined) continue;
    // About me keeps its new lines (written as \n, as in .env).
    const text = k === 'BOT_ABOUT' ? String(input.values[k]).replace(/\r?\n/g, '\\n') : String(input.values[k]).replace(/[\r\n]/g, '');
    values[k] = text.trim().slice(0, MAX_LEN[k] || 300);
  }
  const problem = check(values);
  if (problem) return { ok: false, message: problem };
  const secrets = { ...(s.secrets || {}) };
  for (const k of SECRET) {
    const typed = input?.secrets?.[k];
    if (typed === undefined || typed === null) continue; // left as it is
    const clean = String(typed).replace(/[\r\n]/g, '').trim();
    if (!clean) delete secrets[k];
    else {
      if (!safeStorage.isEncryptionAvailable()) return { ok: false, message: 'This computer can\'t encrypt the token, so it wasn\'t saved.' };
      secrets[k] = safeStorage.encryptString(clean.slice(0, 500)).toString('base64');
    }
  }
  writeSettings({
    ...s,
    values,
    secrets,
    extra: String(input?.extra ?? s.extra ?? '').slice(0, 10000),
    autoStart: input?.autoStart === true,
    autoRestart: input?.autoRestart !== false,
    toTray: input?.toTray !== false,
  });
  updateTray();
  return { ok: true, message: running() ? 'Saved. Restart the bot to use the new settings.' : 'Saved.' };
}

// The profile picture is copied into the bot's data folder (avatar.png and the like), never read from elsewhere.
const AVATAR_RE = /^avatar\.(png|jpe?g|gif|webp)$/;
async function pickAvatar() {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose the bot\'s profile picture',
    properties: ['openFile'],
    filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, message: '' };
  const from = r.filePaths[0];
  const ext = path.extname(from).slice(1).toLowerCase();
  if (!/^(png|jpe?g|gif|webp)$/.test(ext)) return { ok: false, message: 'Use a png, jpg, gif or webp picture.' };
  if (fs.statSync(from).size > 8 * 1024 * 1024) return { ok: false, message: 'The picture must be under 8 MB.' };
  fs.mkdirSync(DATA(), { recursive: true });
  for (const old of fs.readdirSync(DATA())) if (AVATAR_RE.test(old)) fs.rmSync(path.join(DATA(), old), { force: true });
  const name = `avatar.${ext}`;
  fs.copyFileSync(from, path.join(DATA(), name));
  return { ok: true, name, message: 'Picture chosen. Save, then (re)start the bot to use it.' };
}

// Moving hosts: the next start takes MongoDB's copy of the data (once).
function setFromMongo(on) {
  const s = readSettings();
  if (on && !secret(s, 'MONGODB_URI')) return { ok: false, message: 'Set the MongoDB address in Settings first.' };
  writeSettings({ ...s, fromMongoNext: on === true });
  return { ok: true, message: on ? 'At the next start the bot takes the data from MongoDB (the files here are backed up first).' : 'Turned off.' };
}

// ---- getting started ----
// What's done so far (no secrets: only whether they are set), and the invite link for the bot. The bot's application
// ID is the first part of its token; only the ID leaves this process, never the token.
const INVITE_PERMISSIONS = '17985293312'; // View Channels, Send Messages, Read Message History, Manage Webhooks,
// Attach Files, Embed Links, Manage Roles, Manage Threads

// The address members' games use: the public address if one is set, else this bot's address through Sporax (made
// from the public half of its key, tunnel-key.json in the data folder, which the bot makes when it first starts).
function memberAddress() {
  const s = readSettings();
  const own = String(s.values?.PUBLIC_URL || '').trim();
  if (own) return own;
  if (stats?.connection?.mode === 'tunnel' && stats.connection.address) return stats.connection.address;
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(DATA(), 'tunnel-key.json'), 'utf8'));
    const raw = crypto.createPublicKey(crypto.createPrivateKey(saved.key)).export({ format: 'der', type: 'spki' }).subarray(12);
    return `wss://sporax.apps.bot-hosting.cloud/via/${raw.toString('base64url')}`;
  } catch {
    return '';
  }
}

function setupState() {
  const s = readSettings();
  const v = (k) => String(s.values?.[k] || '').trim();
  return {
    token: Boolean(secret(s, 'DISCORD_TOKEN')),
    invited: s.invited === true,
    guild: Boolean(v('GUILD_NAME') && v('GUILD_PREFIX')),
    missing: [['GUILD_NAME', 'guild name'], ['GUILD_PREFIX', 'guild tag']].filter(([k]) => !v(k)).map(([, l]) => l),
    address: memberAddress(),
    tunnel: !v('PUBLIC_URL'),
    running: status === 'running',
    ready: missing().length === 0,
  };
}

function inviteBot() {
  const s = readSettings();
  const token = secret(s, 'DISCORD_TOKEN');
  if (!token) return { ok: false, message: 'Paste the bot token in Settings first (step 1).' };
  let id = '';
  try { id = Buffer.from(token.split('.')[0], 'base64').toString('utf8'); } catch { /* checked below */ }
  if (!/^\d{15,25}$/.test(id)) return { ok: false, message: 'That token doesn\'t look right. Copy it again from the Developer Portal (Bot > Reset Token).' };
  shell.openExternal(`https://discord.com/oauth2/authorize?client_id=${id}&scope=bot%20applications.commands&permissions=${INVITE_PERMISSIONS}`);
  writeSettings({ ...s, invited: true });
  return { ok: true, message: 'Opened in your browser: pick your server and press Authorize.' };
}

// ---- the bot ----

let bot = null;
let status = 'stopped'; // stopped, starting, running, stopping, crashed
let stats = null;
let stopping = false;
let startedAt = 0;
const crashes = [];
const LOG_MAX = 2000;
const log = [];
let win = null;
let updating = false;

const running = () => bot !== null;

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

function setStatus(next) {
  status = next;
  send('status', status);
  updateTray();
}

// Secrets never reach the log the window shows, even if something prints them.
function redact(text) {
  let out = String(text);
  const s = readSettings();
  for (const k of SECRET) {
    const v = secret(s, k);
    if (v && v.length >= 6) out = out.split(v).join('[hidden]');
  }
  return out.replace(/[MNO][A-Za-z\d_-]{23,25}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}/g, '[hidden]');
}

function addLog(kind, text) {
  for (const line of redact(text).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = { at: Date.now(), kind, text: line.slice(0, 4000) };
    log.push(entry);
    if (log.length > LOG_MAX) log.shift();
    send('log', entry);
  }
}

function botEnv() {
  const s = readSettings();
  const env = {
    NODE_ENV: 'production',
    DATA_DIR: DATA(),
    // What a Node program needs from the computer, nothing more.
    SYSTEMROOT: process.env.SYSTEMROOT || '',
    TEMP: process.env.TEMP || '',
    TMP: process.env.TMP || '',
    HOME: process.env.HOME || process.env.USERPROFILE || '',
    USERPROFILE: process.env.USERPROFILE || '',
    APPDATA: process.env.APPDATA || '',
    LOCALAPPDATA: process.env.LOCALAPPDATA || '',
    ...extraLines(s.extra),
  };
  if (s.fromMongoNext === true) env.DATA_FROM_MONGODB = 'yes';
  // Same database name as the .env example for servers, so the data moves between the app and a server as it is.
  if (env.MONGODB_URI && !env.MONGODB_DB) env.MONGODB_DB = 'mycobridge';
  for (const k of FIELDS) {
    const v = SECRET.includes(k) ? secret(s, k) : String(s.values?.[k] ?? '').trim();
    if (v) env[k] = v;
  }
  return env;
}

function missing() {
  const s = readSettings();
  const need = [];
  if (!secret(s, 'DISCORD_TOKEN')) need.push('Discord bot token');
  for (const [k, label] of [['GUILD_NAME', 'guild name'], ['GUILD_PREFIX', 'guild tag']]) {
    if (!String(s.values?.[k] || '').trim()) need.push(label);
  }
  return need;
}

function start() {
  if (running()) return { ok: true };
  const need = missing();
  if (need.length) return { ok: false, message: `Fill in first (Settings): ${need.join(', ')}.` };
  fs.mkdirSync(DATA(), { recursive: true });
  stopping = false;
  startedAt = Date.now();
  stats = null;
  setStatus('starting');
  addLog('app', `Starting the bot (MycoBridge Guild Host ${VERSION})`);
  const env = botEnv();
  if (env.DATA_FROM_MONGODB) {
    addLog('app', 'Taking the data from MongoDB on this start (the files here are backed up to data-backup first).');
    writeSettings({ ...readSettings(), fromMongoNext: false });
  }
  bot = utilityProcess.fork(path.join(ROOT, 'index.js'), [], {
    cwd: DATA(),
    env,
    stdio: 'pipe',
    serviceName: 'MycoBridge guild bot',
  });
  bot.stdout?.on('data', (d) => addLog('out', d.toString()));
  bot.stderr?.on('data', (d) => addLog('err', d.toString()));
  bot.on('message', (m) => {
    if (m && m.type === 'stats') {
      stats = m;
      if (status === 'starting' && m.discord) setStatus('running');
      send('stats', stats);
    }
  });
  bot.on('spawn', () => { if (status === 'starting') setStatus('running'); });
  bot.on('exit', (code) => {
    bot = null;
    stats = null;
    send('stats', null);
    if (stopping) {
      addLog('app', 'The bot stopped.');
      setStatus('stopped');
      return;
    }
    addLog('app', `The bot stopped by itself (code ${code}).`);
    setStatus('crashed');
    // Restart on its own, unless it keeps failing: then it's left for the owner to look at the log.
    const now = Date.now();
    crashes.push(now);
    while (crashes.length && now - crashes[0] > 10 * 60 * 1000) crashes.shift();
    // Stopping within 30 seconds of starting is almost always a setting (a wrong token, a missing value).
    const quick = now - startedAt < 30000;
    if (quick) {
      addLog('app', 'It stopped right after starting, usually because of a setting. Check the log above, fix it in Settings and press Start.');
    } else if (readSettings().autoRestart !== false && crashes.length <= 3) {
      addLog('app', 'Starting it again in 10 seconds…');
      setTimeout(() => { if (!running() && status === 'crashed') start(); }, 10000);
    } else {
      addLog('app', 'It stopped several times in a few minutes, so it wasn\'t started again. Check the log above.');
    }
  });
  return { ok: true };
}

function stop() {
  if (!running()) return Promise.resolve();
  stopping = true;
  setStatus('stopping');
  return new Promise((resolve) => {
    const b = bot;
    // Asked first, so it finishes saving (to MongoDB too); forced after 8 seconds.
    const timer = setTimeout(() => { try { b.kill(); } catch { /* gone */ } }, 8000);
    b.once('exit', () => { clearTimeout(timer); resolve(); });
    try { b.postMessage({ type: 'stop' }); } catch { try { b.kill(); } catch { resolve(); } }
  });
}

// ---- files ----

const FILE_INFO = {
  'ranks.json': 'Ranks, badges and who holds them',
  'channels.json': 'Channels shown in the game and who may see them',
  'links.json': 'Discord accounts linked to Minecraft accounts',
  'nicks.json': 'Nicknames for the guild chat relay',
  'optout.json': 'Discord users who opted out of the game',
  'relay-optout.json': 'Players who opted out of the relay',
  'bot-profile.json': 'The name and picture the bot last set on Discord',
};

function listFiles() {
  fs.mkdirSync(DATA(), { recursive: true });
  return fs.readdirSync(DATA(), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.json'))
    .map((e) => {
      const st = fs.statSync(path.join(DATA(), e.name));
      return { name: e.name, size: st.size, modified: st.mtimeMs, about: FILE_INFO[e.name] || '' };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function backup() {
  const files = listFiles();
  if (!files.length) return { ok: false, message: 'There are no files to back up yet.' };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(USER(), 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) fs.copyFileSync(path.join(DATA(), f.name), path.join(dir, f.name));
  return { ok: true, message: `Backed up ${files.length} files.`, dir };
}

// ---- GitHub: newer versions, the changelog, and this version's source ----

async function github(pathPart) {
  const res = await net.fetch(`https://api.github.com/repos/${REPO}/${pathPart}`, {
    headers: { 'User-Agent': `mycobridge-guild-host/${VERSION}`, Accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

const newer = (a, b) => {
  const p = (v) => String(v || '').replace(/^v/i, '').split(/[+-]/)[0].split('.').map((n) => Number(n) || 0);
  const x = p(a);
  const y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

async function releases() {
  const list = await github('releases?per_page=20');
  return (Array.isArray(list) ? list : [])
    .filter((r) => !r.draft && /^v?\d+(\.\d+){1,3}$/.test(String(r.tag_name)))
    .map((r) => ({ tag: String(r.tag_name), name: String(r.name || r.tag_name).slice(0, 100), date: String(r.published_at || ''),
      body: String(r.body || '').slice(0, 20000), pre: r.prerelease === true }));
}

async function downloadSource() {
  const url = `https://github.com/${REPO}/archive/refs/tags/v${VERSION}.zip`;
  const res = await net.fetch(url, { headers: { 'User-Agent': `mycobridge-guild-host/${VERSION}` } });
  if (!res.ok) return { ok: false, message: `Couldn't download it (GitHub answered ${res.status}).` };
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > 50 * 1024 * 1024 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) return { ok: false, message: 'GitHub sent something that isn\'t a zip.' };
  const to = path.join(app.getPath('downloads'), `mycobridge-guild-host-${VERSION}-source.zip`);
  fs.writeFileSync(to, bytes);
  shell.showItemInFolder(to);
  return { ok: true, message: `Saved to Downloads: ${path.basename(to)} (the licence is inside).` };
}

// ---- updates ----
// Always on: checked when the app opens, every 30 minutes, and when the window is opened from the tray. A popup asks before anything is installed. The new
// installer must carry MycoBridge's signature (update-verify.js), or it is refused and nothing runs.

const DOWNLOADS = `https://github.com/${REPO}/releases/download/`;
const CHECK_EVERY_MS = 30 * 60 * 1000;
let update = { state: 'none', version: '', message: '' }; // none, available, downloading, installing, failed
let updateRelease = null;
let asking = false;

function setUpdate(next) {
  update = { ...update, ...next };
  send('update', update);
  updateTray();
}

async function checkForUpdate(manual) {
  if (['downloading', 'installing'].includes(update.state)) return update;
  try {
    const r = await github('releases/latest');
    const tag = String(r?.tag_name || '');
    if (!/^v?\d+(\.\d+){1,3}$/.test(tag) || !newer(tag, VERSION)) {
      if (manual) setUpdate({ state: 'none', version: '', message: 'You have the newest version.' });
      return update;
    }
    updateRelease = r;
    setUpdate({ state: 'available', version: tag.replace(/^v/i, ''), message: '' });
    askToUpdate();
  } catch (e) {
    if (manual) setUpdate({ message: `Couldn't reach GitHub (${e.message}).` });
  }
  return update;
}

let toldInTray = '';
async function askToUpdate() {
  if (asking || !win || win.isDestroyed() || update.state !== 'available') return;
  // Running in the tray: a notification now, the question when the window is opened.
  if (!win.isVisible()) {
    if (toldInTray !== update.version) {
      toldInTray = update.version;
      notify(`MycoBridge Guild Host ${update.version} is out`, 'Open the app to update it. Your settings and data are kept.');
    }
    updateTray();
    return;
  }
  asking = true;
  try {
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      buttons: ['Update now', 'Later'],
      defaultId: 0,
      cancelId: 1,
      title: 'Update available',
      message: `MycoBridge Guild Host ${update.version} is out`,
      detail: 'Update to keep every MycoBridge feature working. The bot stops for a moment while the new version is '
        + 'downloaded, checked and installed, then the app opens again. Your settings and data are kept.',
    });
    if (response === 0) installUpdate();
  } finally {
    asking = false;
  }
}

async function fetchAsset(url, max, onProgress) {
  if (!String(url).startsWith(DOWNLOADS)) throw new Error('the download isn\'t on this app\'s GitHub page');
  const res = await net.fetch(url, { headers: { 'User-Agent': `mycobridge-guild-host/${VERSION}` } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (total > max) throw new Error('the download is too big');
  const parts = [];
  let got = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (got > max) throw new Error('the download is too big');
    parts.push(Buffer.from(value));
    if (onProgress && total) onProgress(got / total);
  }
  return Buffer.concat(parts);
}

async function installUpdate() {
  if (update.state !== 'available' || !updateRelease) return { ok: false, message: 'There is no update to install.' };
  const version = update.version;
  if (!VERSION_RE.test(version)) return { ok: false, message: 'That version number looks wrong.' };
  if (!app.isPackaged) {
    shell.openExternal(LINKS.releases);
    return { ok: false, message: 'Running from the source: get the new version from the releases page.' };
  }
  const name = assetNames(version).installer;
  const assets = Array.isArray(updateRelease.assets) ? updateRelease.assets : [];
  const exe = assets.find((a) => a.name === name);
  const sig = assets.find((a) => a.name === `${name}.sig`);
  if (!exe || !sig) {
    shell.openExternal(LINKS.releases);
    setUpdate({ message: 'This version has no signed installer: get it from the releases page.' });
    return { ok: false, message: update.message };
  }
  try {
    setUpdate({ state: 'downloading', message: 'Downloading… 0%' });
    addLog('app', `Downloading MycoBridge Guild Host ${version}…`);
    let shown = -1;
    const bytes = await fetchAsset(exe.browser_download_url, 400 * 1024 * 1024, (p) => {
      const pct = Math.floor(p * 100);
      if (pct !== shown) { shown = pct; setUpdate({ message: `Downloading… ${pct}%` }); }
    });
    const signature = (await fetchAsset(sig.browser_download_url, 1024)).toString('utf8');
    if (!verify(bytes, signature, name, version)) throw new Error('its signature is wrong, so it may not come from MycoBridge. Nothing was installed');
    addLog('app', 'The download is signed by MycoBridge. Installing…');
    setUpdate({ state: 'installing', message: 'Installing… the app opens again by itself.' });
    const dir = path.join(app.getPath('temp'), `mycobridge-guild-host-update-${version}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    updating = true;
    await stop();
    // The installer updates the app quietly (/S) and opens it again (--force-run) once it's done.
    spawn(file, ['/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    setTimeout(() => app.quit(), 500);
    return { ok: true };
  } catch (e) {
    updating = false;
    addLog('err', `The update didn't work: ${e.message}.`);
    setUpdate({ state: 'available', message: `The update didn't work: ${e.message}.` });
    return { ok: false, message: update.message };
  }
}

// ---- the window ----

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 720,
    minWidth: 860,
    minHeight: 560,
    backgroundColor: '#313338',
    icon: path.join(__dirname, 'ui', 'icon.png'),
    title: 'MycoBridge Guild Host',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  // The window never navigates anywhere or opens other windows.
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('close', async (e) => {
    if (quitting || updating) return;
    // Keep running in the tray: the window only hides.
    if (readSettings().toTray !== false) {
      e.preventDefault();
      createTray();
      win.hide();
      if (!toldTray) {
        toldTray = true;
        notify('Still running in the tray', running() ? 'The bot keeps running. Click the icon to open the app, or right-click to quit.' : 'Click the icon to open the app, or right-click to quit.');
      }
      return;
    }
    if (!running()) return;
    e.preventDefault();
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Stop the bot and close', 'Cancel'], defaultId: 1, cancelId: 1,
      message: 'The bot is running.', detail: 'Closing the app stops it, and your members lose the Discord features until it runs again.',
    });
    if (response === 0) {
      quitting = true;
      await stop();
      win.destroy();
    }
  });
}

// ---- the system tray ----
// With "Keep running in the tray" on (the default), closing the window only hides it: the bot keeps running, and the
// tray icon opens the window again, starts or stops the bot, checks for updates, or quits.

let tray = null;
let quitting = false;
let toldTray = false;

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  // Opened again: a quick update check, and the question if one is waiting.
  if (update.state === 'available') askToUpdate();
  else checkForUpdate(false);
}

function notify(title, content) {
  if (tray && process.platform === 'win32') tray.displayBalloon({ title, content, iconType: 'info' });
}

const STATUS_TEXT = { running: 'Bot running', starting: 'Bot starting…', stopping: 'Bot stopping…', crashed: 'Bot stopped (crashed)', stopped: 'Bot stopped' };

function updateTray() {
  if (!tray) return;
  const on = running();
  tray.setToolTip(`MycoBridge Guild Host: ${(STATUS_TEXT[status] || STATUS_TEXT.stopped).toLowerCase()}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open MycoBridge Guild Host', click: showWindow },
    { type: 'separator' },
    { label: STATUS_TEXT[status] || STATUS_TEXT.stopped, enabled: false },
    { label: on ? 'Stop the bot' : 'Start the bot', enabled: !['starting', 'stopping'].includes(status), click: () => {
      if (on) stop();
      else {
        const r = start();
        if (r && r.ok === false) { showWindow(); notify('The bot didn\'t start', r.message); }
      }
    } },
    { label: update.state === 'available' ? `Update to ${update.version}…` : 'Check for updates', click: () => {
      if (update.state === 'available') showWindow();
      else checkForUpdate(true).then((u) => { if (u.state !== 'available') notify('MycoBridge Guild Host', u.message || 'You have the newest version.'); });
    } },
    { type: 'separator' },
    { label: 'Quit (stops the bot)', click: () => quitApp() },
  ]));
}

function createTray() {
  if (tray) return;
  const icon = nativeImage.createFromPath(path.join(__dirname, 'ui', 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(icon);
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);
  updateTray();
}

async function quitApp() {
  if (quitting) return;
  if (running()) {
    if (win && !win.isVisible()) showWindow();
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Stop the bot and quit', 'Cancel'], defaultId: 1, cancelId: 1,
      message: 'The bot is running.', detail: 'Quitting stops it, and your members lose the Discord features until it runs again.',
    });
    if (response !== 0) return;
  }
  quitting = true;
  await stop();
  tray?.destroy();
  tray = null;
  app.quit();
}

// Only this app's own window may call these.
function handle(name, fn) {
  ipcMain.handle(name, (event, ...args) => {
    if (!win || event.sender !== win.webContents) throw new Error('not allowed');
    return fn(...args);
  });
}

handle('info', () => ({ version: VERSION, dataDir: DATA(), status, stats, platform: process.platform }));
handle('settings:get', () => forWindow());
handle('settings:save', (input) => saveFromWindow(input));
handle('bot:start', () => start());
handle('bot:stop', async () => { await stop(); return { ok: true }; });
handle('bot:restart', async () => { await stop(); return start(); });
handle('log:get', () => log.slice());
handle('log:clear', () => { log.length = 0; return true; });
handle('files:list', () => listFiles());
handle('files:open', () => { fs.mkdirSync(DATA(), { recursive: true }); shell.openPath(DATA()); return true; });
handle('files:backup', () => backup());
handle('files:openBackups', () => { const d = path.join(USER(), 'backups'); fs.mkdirSync(d, { recursive: true }); shell.openPath(d); return true; });
handle('changelog:local', () => { try { return fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8'); } catch { return ''; } });
handle('changelog:releases', async () => {
  try {
    const list = await releases();
    const latest = list.find((r) => !r.pre);
    return { ok: true, list, newer: latest && newer(latest.tag, VERSION) ? latest.tag : '' };
  } catch (e) {
    return { ok: false, message: `Couldn't reach GitHub (${e.message}).`, list: [], newer: '' };
  }
});
handle('source:download', async () => {
  try {
    return await downloadSource();
  } catch (e) {
    return { ok: false, message: `Couldn't download it (${e.message}).` };
  }
});
handle('profile:pickAvatar', () => pickAvatar());
handle('setup:state', () => setupState());
handle('setup:invite', () => inviteBot());
handle('data:fromMongo', (on) => setFromMongo(on === true));
handle('update:get', () => update);
handle('update:check', () => checkForUpdate(true));
handle('update:install', () => installUpdate());
handle('link', (name) => {
  if (Object.prototype.hasOwnProperty.call(LINKS, name)) shell.openExternal(LINKS[name]);
  return true;
});

app.on('second-instance', () => showWindow());
// The update installer, or Windows shutting down: closing is allowed then.
app.on('before-quit', () => { quitting = true; });
app.whenReady().then(() => {
  createWindow();
  if (readSettings().toTray !== false) createTray();
  if (readSettings().autoStart) win.webContents.once('did-finish-load', () => start());
  win.webContents.once('did-finish-load', () => setTimeout(() => checkForUpdate(false), 3000));
  setInterval(() => checkForUpdate(false), CHECK_EVERY_MS);
});
app.on('window-all-closed', async () => {
  if (updating) return;
  await stop();
  app.quit();
});
