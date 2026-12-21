'use strict';

// Updates a guild bot that runs on a server (not in the desktop app, which updates itself). When a newer version is
// out, the console asks "[y/N]"; type y and Enter (on most hosting panels: in the console's command box) to update.
// Type "check" to look for a newer version at once (it is also checked every hour).
//   AUTO_UPDATE=ask  (default) ask every time a newer version is found
//   AUTO_UPDATE=yes  update without asking
//   AUTO_UPDATE=off  only say that a newer version is out
// The update is the release's zip, checked against MycoBridge's signature first (update-verify.js): a changed or fake
// zip is refused. Only the bot's code is replaced. .env, the data files and node_modules are never touched, and the
// files it replaces are kept in update-backup/ first.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { verify, assetNames } = require('./update-verify');
const { readZip } = require('./zip');

const ROOT = path.join(__dirname, '..');
const REPO = 'Batmanos1/mycobridge-guild-host';
const DOWNLOADS = `https://github.com/${REPO}/releases/download/`;
const PAGE = `https://github.com/${REPO}/releases`;

// The only files an update may write.
const CODE_FILE = /^(index\.js|package\.json|package-lock\.json|README\.md|LICENSE|CHANGELOG\.md|VERSION|\.env\.example)$|^src\/([a-z0-9-]+\.js|preset-badges\.json)$/;

function mode() {
  const v = String(process.env.AUTO_UPDATE || '').trim().toLowerCase();
  if (['yes', 'y', 'true', 'on', '1'].includes(v)) return 'yes';
  if (['off', 'no', 'n', 'false', '0'].includes(v)) return 'off';
  return 'ask';
}

let pending = null; // { version, release }
let installed = '';
let busy = false;
let listening = false;
let checkNow = null;
// The same version is asked about again at most every 6 hours (checks run every hour).
const REMIND_MS = 6 * 60 * 60 * 1000;
let toldAt = 0;
let toldVersion = '';

// "check" in the console: looks for a newer version now.
function onCheck(fn) {
  checkNow = fn;
  listen();
}

function listen() {
  if (listening) return;
  listening = true;
  try {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', (line) => {
      const answer = line.trim().toLowerCase();
      if (answer === 'check' || answer === 'update check') {
        if (busy) return console.log('Already updating…');
        console.log('Checking for a newer guild bot…');
        if (checkNow) checkNow();
        return;
      }
      if (!pending || busy) return;
      if (answer === 'y' || answer === 'yes' || answer === 'update') install();
      else if (answer === 'n' || answer === 'no') console.log(`Not updating now. Type "update" whenever you want version ${pending.version}.`);
    });
    rl.on('error', () => {});
  } catch {
    // no console input on this host: the log line is all it can do
  }
}

// Called by version.js with GitHub's newest release, when it is newer than this bot.
function offer(version, release, manual) {
  if (busy || installed === version) return;
  pending = { version, release };
  const m = mode();
  const now = Date.now();
  if (m !== 'yes' && !manual && toldVersion === version && now - toldAt < REMIND_MS) return;
  toldVersion = version;
  toldAt = now;
  if (m === 'off') {
    console.warn(`A newer MycoBridge guild bot is out: ${version} (this one is ${require('./version').BOT_VERSION}). `
      + `Update it so every feature in the newest MycoBridge works: ${PAGE}`);
    return;
  }
  if (m === 'yes') {
    console.log(`A newer MycoBridge guild bot is out: ${version}. Updating (AUTO_UPDATE=yes)…`);
    install();
    return;
  }
  listen();
  console.warn(`A newer MycoBridge guild bot is out: ${version}. Your settings and data are kept.`);
  console.warn(`Update now? Type y and press Enter to update, or n to skip. [y/N]`);
}

async function download(url, max) {
  if (!String(url).startsWith(DOWNLOADS)) throw new Error('the download isn\'t on MycoBridge Guild Host\'s GitHub page');
  const res = await fetch(url, { headers: { 'User-Agent': 'mycobridge-guild-host' }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > max) throw new Error('the download is too big');
  return bytes;
}

function npmInstall() {
  return new Promise((resolve) => {
    // One fixed command, nothing from outside in it (a shell finds npm on every system, npm.cmd on Windows).
    const child = spawn('npm install --omit=dev --no-audit --no-fund', { cwd: ROOT, stdio: 'inherit', shell: true });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

async function install() {
  if (busy || !pending) return;
  busy = true;
  const { version, release } = pending;
  const names = assetNames(version);
  const backupDir = path.join(ROOT, 'update-backup', require('./version').BOT_VERSION);
  const written = [];
  try {
    const assets = Array.isArray(release?.assets) ? release.assets : [];
    const zipAsset = assets.find((a) => a.name === names.zip);
    const sigAsset = assets.find((a) => a.name === `${names.zip}.sig`);
    if (!zipAsset || !sigAsset) throw new Error(`this release has no signed bot update. Download it by hand: ${PAGE}`);

    console.log(`Downloading the guild bot ${version}…`);
    const zip = await download(zipAsset.browser_download_url, 30 * 1024 * 1024);
    const sig = (await download(sigAsset.browser_download_url, 1024)).toString('utf8');
    if (!verify(zip, sig, names.zip, version)) throw new Error('its signature is wrong, so it may not come from MycoBridge. Nothing was changed');

    // Every file sits in one top folder (mycobridge-guild-host-<version>/): take what's inside it.
    const entries = readZip(zip);
    const top = entries[0]?.name.split('/')[0];
    if (!top || entries.some((e) => !e.name.startsWith(`${top}/`))) throw new Error('the zip isn\'t laid out as expected');
    const files = entries.map((e) => ({ rel: e.name.slice(top.length + 1), data: e.data })).filter((f) => CODE_FILE.test(f.rel));
    for (const must of ['index.js', 'package.json', 'src/start.js', 'src/version.js']) {
      if (!files.some((f) => f.rel === must)) throw new Error(`the zip has no ${must}`);
    }
    const versionFile = files.find((f) => f.rel === 'src/version.js').data.toString('utf8');
    if (!versionFile.includes(`BOT_VERSION = '${version}'`)) throw new Error('the zip is for another version');

    const deps = (p) => { try { const j = JSON.parse(p); return JSON.stringify([j.dependencies, j.optionalDependencies]); } catch { return ''; } };
    const oldPkg = fs.existsSync(path.join(ROOT, 'package.json')) ? fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8') : '';
    const newPkg = files.find((f) => f.rel === 'package.json').data.toString('utf8');

    // Keep what is replaced, then write each file next to its place and swap it in.
    fs.mkdirSync(backupDir, { recursive: true });
    for (const f of files) {
      const to = path.join(ROOT, ...f.rel.split('/'));
      if (fs.existsSync(to)) {
        fs.mkdirSync(path.dirname(path.join(backupDir, f.rel)), { recursive: true });
        fs.copyFileSync(to, path.join(backupDir, ...f.rel.split('/')));
      }
    }
    for (const f of files) {
      const to = path.join(ROOT, ...f.rel.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(`${to}.update`, f.data);
      fs.renameSync(`${to}.update`, to);
      written.push(f.rel);
    }
    installed = version;
    pending = null;
    console.log(`Guild bot ${version} installed (${files.length} files). The old files are in update-backup/.`);
    require('./logs').post('bot', `⬆️ Guild bot ${version} installed. Restart the bot to use it`);

    if (deps(oldPkg) !== deps(newPkg)) {
      console.log('Installing the packages it needs (npm install)…');
      if (!(await npmInstall())) console.error('npm install didn\'t work: run "npm install --omit=dev" in the bot\'s folder before restarting.');
    }
    console.log('Restart the bot (stop it and start it again) to use the new version.');
  } catch (e) {
    // Put back anything already replaced.
    for (const rel of written) {
      const saved = path.join(backupDir, ...rel.split('/'));
      try { if (fs.existsSync(saved)) fs.copyFileSync(saved, path.join(ROOT, ...rel.split('/'))); } catch { /* keep going */ }
    }
    console.error(`The update didn't work: ${e.message}.${written.length ? ' The old files were put back.' : ''}`);
  } finally {
    busy = false;
  }
}

module.exports = { offer, onCheck, CODE_FILE };
