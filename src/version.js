'use strict';

// This bot's version, and the check for a newer one. Every guild runs its own copy of this bot: when MycoBridge gets
// new features, the bot needs updating too. Players' mods are told this version (in "hello"), and the guild's owner
// is told in game when their guild's bot is older than Sporax's. Hosts see it here, in the bot's log.
const { IS_SPORAX } = require('./config');

// Same numbers as the MycoBridge version it comes with. Raise it with every bot update.
const BOT_VERSION = '1.0.9.11';
// Where guild bots are published (GitHub releases, tagged like v1.0.9).
const RELEASES = 'https://api.github.com/repos/Batmanos1/mycobridge-guild-host/releases/latest';
// Every hour (GitHub allows far more). On a server, typing "check" in the console checks at once.
const CHECK_EVERY_MS = 60 * 60 * 1000;
// Inside MycoBridge Guild Host (the desktop app), which starts the bot as its own process.
const IN_APP = Boolean(process.parentPort) || typeof process.send === 'function';

const parse = (v) => String(v || '').replace(/^v/i, '').split(/[+-]/)[0].split('.').map((n) => Number(n) || 0);
function newer(a, b) {
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

let told = '';
async function checkForUpdate(manual) {
  try {
    const res = await fetch(RELEASES, {
      headers: { 'User-Agent': `mycobridge-guild-host/${BOT_VERSION}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return; // not published yet, or GitHub is busy: try again later
    const release = await res.json();
    const tag = String(release?.tag_name || '');
    if (!/^v?\d+(\.\d+){1,3}$/.test(tag) || !newer(tag, BOT_VERSION)) {
      if (manual) console.log(`This guild bot (${BOT_VERSION}) is the newest version.`);
      return;
    }
    const version = tag.replace(/^v/i, '');
    if (IN_APP) {
      // The desktop app asks the owner itself (a popup) and installs the update: just note it here.
      if (told !== tag) {
        console.log(`MycoBridge Guild Host ${version} is out: the app will offer to update.`);
        require('./logs').post('bot', `⬆️ MycoBridge Guild Host ${version} is out: the app will offer to update`);
      }
      told = tag;
      return;
    }
    // On a server: asks in the console ([y/N]) and updates the bot's files (updater.js). Asked again at every
    // check until it's updated.
    require('./updater').offer(version, release, manual);
  } catch {
    // offline or blocked: nothing to say, unless asked
    if (manual) console.log('Couldn\'t reach GitHub to check for updates. Try again in a minute.');
  }
}

function startUpdateChecks() {
  console.log(`MycoBridge ${IS_SPORAX ? 'Sporax' : 'guild bot'} ${BOT_VERSION}, by MycoRealm [MYCR]`);
  if (IS_SPORAX) return; // Sporax is updated by hand, together with each MycoBridge release
  // Always on: checked at start and every hour. Updating is only ever done after asking (or AUTO_UPDATE=yes).
  checkForUpdate(false);
  setInterval(() => checkForUpdate(false), CHECK_EVERY_MS).unref();
  // On a server: "check" in the console checks now (the app has its own button and tray menu).
  if (!IN_APP) require('./updater').onCheck(() => checkForUpdate(true));
}

module.exports = { BOT_VERSION, newer, startUpdateChecks };
