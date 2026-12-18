'use strict';

// The window. Everything goes through window.host (preload.js). Text from the bot or GitHub is only ever put on the
// page as text, never as HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

let info = { version: '', status: 'stopped', stats: null };
let status = 'stopped';
let stats = null;
let logLines = [];

// ---- pages ----

function show(page) {
  for (const b of document.querySelectorAll('.nav-item')) b.classList.toggle('active', b.dataset.page === page);
  for (const p of document.querySelectorAll('.page')) p.classList.toggle('hidden', p.id !== `page-${page}`);
  if (page === 'files') loadFiles();
  if (page === 'changelog') loadChangelog();
  if (page === 'settings') loadSettings();
  if (page === 'console') renderLog();
  if (page === 'setup') loadSetup();
}
for (const b of document.querySelectorAll('.nav-item')) b.addEventListener('click', () => show(b.dataset.page));
for (const b of document.querySelectorAll('[data-goto]')) b.addEventListener('click', () => show(b.dataset.goto));
for (const b of document.querySelectorAll('[data-link]')) b.addEventListener('click', () => window.host.link(b.dataset.link));

// ---- status and stats ----

const STATUS = {
  stopped: ['Stopped', 'Not running'],
  starting: ['Starting', 'Connecting to Discord…'],
  running: ['Running', 'Your members can connect'],
  stopping: ['Stopping', 'Closing connections…'],
  crashed: ['Stopped by itself', 'See the console'],
};

function renderStatus() {
  const [name, sub] = STATUS[status] || STATUS.stopped;
  $('statusName').textContent = name;
  $('statusSub').textContent = status === 'running' && stats ? `Up ${duration(Date.now() - stats.startedAt)}` : sub;
  $('statusDot').className = `status-dot ${status}`;
  const btn = $('startStop');
  const on = status === 'running' || status === 'starting';
  btn.textContent = on ? 'Stop' : 'Start';
  btn.className = `btn small ${on ? 'red' : 'green'}`;
  btn.disabled = status === 'stopping';
  renderCards();
}

function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function card(label, value, hint) {
  const c = el('div', 'card');
  c.append(el('div', 'label', label), el('div', 'value', value), el('div', 'hint', hint || ''));
  return c;
}

function renderCards() {
  const box = $('cards');
  box.replaceChildren();
  const s = stats;
  const live = status === 'running' && s;
  box.append(
    card('Status', (STATUS[status] || STATUS.stopped)[0], live ? `Bot ${s.version}` : ''),
    card('Uptime', live ? duration(Date.now() - s.startedAt) : '–'),
    card('Discord', live ? (s.discord ? 'Connected' : 'Connecting') : '–', live && s.discord ? `${s.server || ''}${s.ping >= 0 ? ` · ${s.ping} ms` : ''}` : ''),
    card('Players connected', live ? String(s.players) : '–', live ? `${s.visitors} visitor${s.visitors === 1 ? '' : 's'}` : ''),
    card('Guild members', live ? String(s.members) : '–', 'From Wynncraft'),
    card('Guild chat relayed', live ? String(s.relay?.posted ?? 0) : '–', live ? `${s.relay?.duplicates ?? 0} duplicates removed` : 'Since the bot started'),
    card('Memory', live ? `${Math.round(s.memory / 1048576)} MB` : '–'),
  );
}

$('startStop').addEventListener('click', async () => {
  const on = status === 'running' || status === 'starting';
  const r = on ? await window.host.bot.stop() : await window.host.bot.start();
  if (r && r.ok === false) {
    addLocal('app', r.message);
    show('settings');
    msg('settingsMsg', r.message, false);
  }
});

// ---- log ----

function time(at) {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function kindOf(entry) {
  if (entry.kind === 'err') return 'err';
  if (entry.kind === 'app') return 'app';
  return /\b(warn|warning|could not|couldn't|failed|error)\b/i.test(entry.text) ? 'warn' : '';
}

function line(entry) {
  const d = el('div', `log-line ${kindOf(entry)}`);
  d.append(el('span', 'time', time(entry.at)), document.createTextNode(entry.text));
  return d;
}

function wanted(entry) {
  const f = $('logFilter').value.trim().toLowerCase();
  if ($('logErrors').checked && !['err', 'warn'].includes(kindOf(entry))) return false;
  return !f || entry.text.toLowerCase().includes(f);
}

function renderLog() {
  const box = $('log');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.replaceChildren(...logLines.filter(wanted).map(line));
  if (atEnd) box.scrollTop = box.scrollHeight;
  const recent = $('recentLog');
  recent.replaceChildren(...logLines.slice(-12).map(line));
  recent.scrollTop = recent.scrollHeight;
}

function addLocal(kind, text) {
  logLines.push({ at: Date.now(), kind, text });
  renderLog();
}

let logTimer = null;
window.host.onLog((entry) => {
  logLines.push(entry);
  if (logLines.length > 2000) logLines.shift();
  if (!logTimer) logTimer = setTimeout(() => { logTimer = null; renderLog(); }, 150);
});
$('logFilter').addEventListener('input', renderLog);
$('logErrors').addEventListener('change', renderLog);
$('logClear').addEventListener('click', async () => { await window.host.log.clear(); logLines = []; renderLog(); });
$('logCopy').addEventListener('click', () => {
  navigator.clipboard.writeText(logLines.filter(wanted).map((e) => `${time(e.at)} ${e.text}`).join('\n'));
});

// ---- get started ----

async function loadSetup() {
  const s = await window.host.setup.state();
  const done = { step1: s.token, step2: s.invited, step3: s.guild, step4: true, step5: s.running, step6: false };
  for (const [id, ok] of Object.entries(done)) $(id).classList.toggle('done', ok);
  $('step3Missing').textContent = s.missing.length ? `Still missing: ${s.missing.join(', ')}.` : '';
  $('setupAddress').textContent = s.address || 'Start the bot once: its address shows here';
  $('copyAddress').disabled = !s.address;
  $('setupStart').disabled = s.running || !s.ready;
}
$('inviteBot').addEventListener('click', async () => {
  const r = await window.host.setup.invite();
  msg('inviteMsg', r.message, r.ok);
  loadSetup();
});
$('setupStart').addEventListener('click', async () => {
  const r = await window.host.bot.start();
  if (!r.ok) alert(r.message);
  show('console');
});
$('copyAddress').addEventListener('click', () => {
  navigator.clipboard.writeText($('setupAddress').textContent);
  $('copyAddress').textContent = 'Copied';
  setTimeout(() => { $('copyAddress').textContent = 'Copy'; }, 1500);
});

// ---- settings ----

const FIELDS = ['GUILD_NAME', 'GUILD_PREFIX', 'BRIDGE_CHANNEL_ID', 'PUBLIC_URL', 'PORT', 'DISCORD_INVITE_URL', 'LINKED_ROLE_ID', 'RANK_EDITORS',
  'MONGODB_DB', 'BOT_NAME', 'BOT_AVATAR', 'BOT_ABOUT', 'BOT_STATUS', 'BOT_ACTIVITY_TYPE', 'BOT_ACTIVITY_TEXT', 'BOT_ACTIVITY_URL'];
const CREDIT = 'Using MycoBridge by MycoRealm [MYCR]';

// How the activity will look on Discord.
function activityPreview() {
  const type = $('BOT_ACTIVITY_TYPE').value;
  const text = $('BOT_ACTIVITY_TEXT').value.trim();
  const words = { playing: 'Playing', watching: 'Watching', listening: 'Listening to', competing: 'Competing in', streaming: 'Streaming' };
  $('streamField').classList.toggle('hidden', type !== 'streaming');
  let line;
  if (type === 'none') line = 'No activity.';
  else if (type === 'custom' && text) line = `Shows: "${text}"`;
  else if (words[type] && text) line = `Shows: "${words[type]} ${text}", with "${CREDIT}" in small under it.`;
  else line = `Shows: "${CREDIT}"${type ? ' (write the activity text to show yours)' : ''}.`;
  $('activityPreview').textContent = line;
}
$('BOT_ACTIVITY_TYPE').addEventListener('change', activityPreview);
$('BOT_ACTIVITY_TEXT').addEventListener('input', activityPreview);
function avatarLabel() {
  $('avatarName').textContent = $('BOT_AVATAR').value ? `${$('BOT_AVATAR').value} (in the bot's data folder)` : 'None chosen';
}
$('avatarPick').addEventListener('click', async () => {
  const r = await window.host.settings.pickAvatar();
  if (r.ok) $('BOT_AVATAR').value = r.name;
  avatarLabel();
  if (r.message) msg('settingsMsg', r.message, r.ok);
});
$('avatarClear').addEventListener('click', () => { $('BOT_AVATAR').value = ''; avatarLabel(); });

function msg(id, text, ok) {
  const m = $(id);
  m.textContent = text || '';
  m.className = `${m.className.split(' ')[0]} ${ok === true ? 'ok' : ok === false ? 'bad' : ''}`;
}

async function loadSettings() {
  const s = await window.host.settings.get();
  for (const k of FIELDS) $(k).value = s.values[k] || '';
  $('BOT_ABOUT').value = $('BOT_ABOUT').value.replace(/\\n/g, '\n');
  if (!$('BOT_STATUS').value) $('BOT_STATUS').value = 'online';
  avatarLabel();
  activityPreview();
  $('DISCORD_TOKEN').value = '';
  $('MONGODB_URI').value = '';
  $('DISCORD_TOKEN').placeholder = s.set.DISCORD_TOKEN ? 'Saved (hidden). Paste a new token to change it' : 'Paste your bot token';
  $('MONGODB_URI').placeholder = s.set.MONGODB_URI ? 'Saved (hidden). Paste to change it' : 'Optional';
  $('extra').value = s.extra;
  $('autoStart').checked = s.autoStart;
  $('toTray').checked = s.toTray;
  $('autoRestart').checked = s.autoRestart;
  if (!s.canEncrypt) msg('settingsMsg', 'This computer can\'t encrypt secrets, so the token can\'t be saved.', false);
}

$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const values = {};
  for (const k of FIELDS) values[k] = $(k).value;
  const secrets = {};
  // Empty boxes leave a saved secret as it is.
  for (const k of ['DISCORD_TOKEN', 'MONGODB_URI']) if ($(k).value.trim()) secrets[k] = $(k).value;
  const r = await window.host.settings.save({ values, secrets, extra: $('extra').value, autoStart: $('autoStart').checked, autoRestart: $('autoRestart').checked, toTray: $('toTray').checked });
  msg('settingsMsg', r.message, r.ok);
  if (r.ok) loadSettings();
});

// ---- files ----

function size(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

$('fromMongo').addEventListener('change', async () => {
  const r = await window.host.settings.fromMongo($('fromMongo').checked);
  msg('moveMsg', r.message, r.ok);
  if (!r.ok) $('fromMongo').checked = false;
});

async function loadFiles() {
  window.host.settings.get().then((s) => { $('fromMongo').checked = s.fromMongoNext; });
  const files = await window.host.files.list();
  const body = $('filesTable').querySelector('tbody');
  body.replaceChildren(...files.map((f) => {
    const tr = el('tr');
    tr.append(el('td', '', f.name), el('td', 'muted', f.about), el('td', '', size(f.size)), el('td', 'muted', new Date(f.modified).toLocaleString()));
    return tr;
  }));
  $('filesEmpty').textContent = files.length ? '' : 'No files yet. The bot makes them the first time it runs.';
  $('dataDir').textContent = `Folder: ${info.dataDir || ''}`;
}
$('filesRefresh').addEventListener('click', loadFiles);
$('filesOpen').addEventListener('click', () => window.host.files.open());
$('backupsOpen').addEventListener('click', () => window.host.files.openBackups());
$('filesBackup').addEventListener('click', async () => {
  const r = await window.host.files.backup();
  $('filesMsg').textContent = r.message;
});

// ---- changelog (a small, safe Markdown reader: headings, lists, bold, code) ----

function inline(parent, text) {
  const parts = String(text).split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g);
  for (const p of parts) {
    if (!p) continue;
    if (p.startsWith('**') && p.endsWith('**')) parent.append(el('strong', '', p.slice(2, -2)));
    else if (p.startsWith('`') && p.endsWith('`')) parent.append(el('code', '', p.slice(1, -1)));
    else if (/^\[[^\]]+\]\([^)]+\)$/.test(p)) parent.append(document.createTextNode(p.slice(1, p.indexOf(']'))));
    else parent.append(document.createTextNode(p));
  }
}

function markdown(text) {
  const out = document.createDocumentFragment();
  let list = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const lineText = raw.trimEnd();
    const item = lineText.match(/^\s*[-*]\s+(.*)$/);
    if (item) {
      if (!list) { list = el('ul'); out.append(list); }
      const li = el('li');
      inline(li, item[1]);
      list.append(li);
      continue;
    }
    list = null;
    if (!lineText.trim()) continue;
    const h = lineText.match(/^(#{1,4})\s+(.*)$/);
    const node = h ? el(h[1].length <= 2 ? 'h3' : 'h3') : el('p');
    inline(node, h ? h[2] : lineText);
    out.append(node);
  }
  return out;
}

let changelogLoaded = false;
async function loadChangelog() {
  if (changelogLoaded) return;
  changelogLoaded = true;
  const box = $('changelog');
  box.replaceChildren(el('p', 'muted', 'Loading…'));
  const r = await window.host.changelog.releases();
  box.replaceChildren();
  if (r.ok && r.list.length) {
    for (const rel of r.list) {
      const d = el('div', 'release');
      const h = el('h2', '', rel.name);
      if (rel.tag.replace(/^v/, '') === info.version) h.append(el('span', 'tag green', 'this version'));
      if (rel.pre) h.append(el('span', 'tag', 'test'));
      d.append(h, el('div', 'date', rel.date ? new Date(rel.date).toLocaleDateString() : ''), markdown(rel.body));
      box.append(d);
    }
    return;
  }
  // Offline: the changelog that came with this version.
  if (!r.ok) box.append(el('p', 'muted', `${r.message} Showing the changelog that came with this version.`));
  const local = await window.host.changelog.local();
  const d = el('div', 'release');
  d.append(markdown(local || 'No changelog in this version.'));
  box.append(d);
}
$('releasesOpen').addEventListener('click', () => window.host.link('releases'));

// ---- about ----

$('sourceDownload').addEventListener('click', async () => {
  $('sourceMsg').textContent = 'Downloading…';
  const r = await window.host.downloadSource();
  $('sourceMsg').textContent = r.message;
});
$('updateOpen').addEventListener('click', () => window.host.link('releases'));

// ---- updates ----
// The app asks with a popup when a newer version is out; the banner stays until it's updated.

function renderUpdate(u) {
  if (!u) return;
  const busy = u.state === 'downloading' || u.state === 'installing';
  if (u.state === 'available' || busy) {
    $('updateText').textContent = busy ? u.message
      : (u.message || `Version ${u.version} is out. Update to keep every MycoBridge feature working.`);
    $('updateNow').disabled = busy;
    $('updateNow').classList.toggle('hidden', busy);
    $('updateBanner').classList.remove('hidden');
  } else {
    $('updateBanner').classList.add('hidden');
  }
  $('updateMsg').textContent = u.state === 'available' && !u.message ? `Version ${u.version} is out.` : (u.message || '');
}
$('updateNow').addEventListener('click', async () => {
  $('updateNow').disabled = true;
  const r = await window.host.update.install();
  if (!r.ok) { $('updateNow').disabled = false; $('updateText').textContent = r.message; }
});
$('updateCheck').addEventListener('click', async () => {
  $('updateMsg').textContent = 'Checking…';
  renderUpdate(await window.host.update.check());
});
window.host.onUpdate(renderUpdate);

// ---- start ----

function connectionNote() {
  const c = stats?.connection;
  const tunnel = {
    online: 'Members connect through Sporax, end-to-end encrypted. Nothing to set up on your network.',
    connecting: 'Connecting to Sporax…',
    offline: 'Sporax can\'t be reached right now: members can\'t connect until it\'s back. The bot keeps trying.',
    unlisted: 'Connected, but not set up in game yet: paste the bot\'s address in MycoBridge (Get started, step 6).',
    duplicate: 'Another copy of this bot is running (on another computer or host). Stop the one you don\'t use.',
  };
  $('connectionNote').textContent = status !== 'running'
    ? 'Press Start. The bot needs your Discord bot token, and your guild\'s name and tag (Settings).'
    : c?.mode === 'tunnel' ? (tunnel[c.state] || tunnel.connecting)
      : 'Members connect to the public address in Settings. If they can\'t, check that this computer is reachable there.';
}

window.host.onStatus((s) => {
  status = s;
  renderStatus();
  connectionNote();
  if (!$('page-setup').classList.contains('hidden')) loadSetup();
});
window.host.onStats((s) => { stats = s; renderStatus(); connectionNote(); });
setInterval(renderStatus, 1000);

(async () => {
  info = await window.host.info();
  status = info.status;
  stats = info.stats;
  $('version').textContent = `Version ${info.version}`;
  $('aboutVersion').textContent = info.version;
  logLines = await window.host.log.get();
  renderStatus();
  connectionNote();
  renderLog();
  // A newer version on GitHub: the app checks by itself and says so at the top.
  renderUpdate(await window.host.update.get());
  // Not set up yet: start on the guide.
  if (!(await window.host.setup.state()).ready) show('setup');
})();
