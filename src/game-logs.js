'use strict';

// In-game guild logs: what Wynncraft announces to the whole guild (guild bank deposits and withdrawals, wars and
// territories, new members, weekly objectives, guild raids...), posted in the Logs category (logs.js). It arrives two
// ways:
//  - live: members' MycoBridge reads the announcements in chat. Several members' games see the same line, so it is
//    posted once; a line only one game saw is marked "seen by 1 player", because a modded game could make one up.
//  - from the Guild Log: when a member opens Wynncraft's Guild Log menu (/guild manage) and looks through its tabs,
//    their MycoBridge sends the entries on screen, with their exact times. Entries already posted (live or from an
//    earlier look) are skipped, so only the missing ones are posted, marked with who sent them.
//
// Teleportation scrolls taken from the guild bank and not put back within the limit (/logs scrolls, 1 hour by
// default) are reported in bank-logs. Live, only lines that two games saw (or one, when it was the only one online)
// count for this, so one made-up line can't blame anyone or hide a missing scroll. The whole history of scrolls taken
// and put back is kept for a while, so entries arriving out of order (the Guild Log shows the newest first) still add
// up.
//
// Only Wynncraft's own announcements are accepted live: each line must match one of the exact forms below from start
// to end. Anything a player types starts with their name and a colon, so it can never pass as one.

const config = require('./config');
const { readJson, writeJson, limited } = require('./util');
const logs = require('./logs');

const SETTLE_MS = Number(process.env.GAME_LOGS_SETTLE_MS) || 6000;
const SAME_LINE_MS = 30_000;
const WAR_REPEAT_MS = 5 * 60_000;
const CHECK_MS = Number(process.env.GAME_LOGS_CHECK_MS) || 60_000;
const KEEP_SCROLLS_MS = 30 * 24 * 60 * 60_000;
const MAX_SCROLL_EVENTS = 3000;
const MAX_LINE = 400;
const MINUTE = 60_000;
// What was posted, kept this long (and at most this many), so the same entry is never posted twice.
const KEEP_POSTED_MS = 120 * 24 * 60 * 60_000;
const MAX_POSTED = 40_000;
// Guild Log entries older than this are posted, but don't start a scroll alert any more.
const SCROLL_IMPORT_MS = 7 * 24 * 60 * 60_000;
const MAX_IMPORT_AGE_MS = 365 * 24 * 60 * 60_000;
// Guild Log pages arrive newest page first: a tab's pages wait until none came for QUIET_MS (at most WAIT_MAX_MS),
// then are posted together, oldest first.
const QUIET_MS = Number(process.env.GUILD_LOG_QUIET_MS) || 10_000;
const WAIT_MAX_MS = 60_000;
const MAX_WAITING = 2000;
// A posted stamp: [minute, 1 = live from chat | 0 = from the Guild Log | REDO = from the Guild Log, taken down].
const REDO = 2;

// Wynncraft's icons and spacing: private-use characters, and code points no font has (U+CFFFC and the like, at
// the start of every line). Colour codes start with §.
const PRIVATE_USE = /[\p{Co}\p{Cn}]/gu;
function clean(text) {
  return String(text ?? '')
    .replace(PRIVATE_USE, '')
    .replace(/§./g, '')
    .replace(/\s+/g, ' ')
    .replace(/\( /g, '(')
    .replace(/ \)/g, ')')
    .trim();
}

const NAME = '([A-Za-z0-9_]{3,16})';
const PLACE = "([A-Z][A-Za-z0-9'’ .-]{1,39})";
const TAG = '\\[([A-Za-z]{2,4})\\]';
const isScroll = (item) => /teleport/i.test(item) && /scroll/i.test(item);
// A scroll's charges show after its name ("Corkus City Teleportation Scroll [2/3]"): one taken full and put back with
// a charge used is the same scroll.
const scrollName = (item) => item.replace(/\s*\[\d+\/\d+\]$/, '');
// Markdown in a line (an item or territory name) is shown as it is.
const md = (text) => String(text).replace(/([\\*_~`|>#[\]()])/g, '\\$1');

// Each form: the log it goes to, how it is written, and the key that tells two reports of one event apart from two
// events. war lines repeat as the start gets closer (2 minutes, 30 seconds), so one war is posted once.
const FORMS = [
  {
    kind: 'bank',
    re: new RegExp(`^${NAME} (deposited|withdrew) (\\d{1,5})x (.{1,60}?) (?:to|from) the Guild Bank \\(([A-Za-z ]{2,30})\\)$`),
    text: (m) => `${m[2] === 'deposited' ? '📥' : '📤'} **${md(m[1])}** ${m[2]} **${m[3]}x ${md(m[4])}** · ${md(m[5])}`,
    bank: (m) => ({ player: m[1], out: m[2] === 'withdrew', count: Number(m[3]), item: m[4] }),
  },
  {
    kind: 'war',
    re: new RegExp(`^The war for ${PLACE} will start in (\\d{1,3} (?:seconds?|minutes?))\\.$`),
    key: (m) => `war:${m[1]}`,
    repeat: WAR_REPEAT_MS,
    text: (m) => `⚔️ War for **${md(m[1])}** queued · starts in ${m[2]}`,
  },
  {
    kind: 'war',
    re: new RegExp(`^You have taken control of ${PLACE}(?: from ${TAG})?!(?: Use /guild territory to defend this territory\\.)?$`),
    text: (m) => `🏳️ Took **${md(m[1])}**${m[2] ? ` from **[${m[2]}]**` : ''}`,
  },
  {
    kind: 'war',
    re: new RegExp(`^${TAG} has taken control of ${PLACE}!$`),
    text: (m) => `🔻 **[${m[1]}]** took **${md(m[2])}**`,
  },
  {
    kind: 'guild',
    re: new RegExp(`^${NAME} has joined the guild, say hello!$`),
    text: (m) => `👋 **${md(m[1])}** joined the guild`,
  },
  {
    kind: 'guild',
    re: new RegExp(`^${NAME} has finished their weekly objective\\.$`),
    text: (m) => `✅ **${md(m[1])}** finished their weekly objective`,
  },
  {
    kind: 'guild',
    re: new RegExp(`^${NAME} has started boosting the guild$`),
    text: (m) => `🚀 **${md(m[1])}** started boosting the guild`,
  },
  {
    kind: 'guild',
    re: new RegExp(`^((?:[A-Za-z0-9_]{3,16}, )*(?:[A-Za-z0-9_]{3,16},? and )?[A-Za-z0-9_]{3,16}) finished ${PLACE} and claimed (.{3,200})$`),
    text: (m) => `🏆 **${md(m[1])}** finished **${md(m[2])}** · ${md(m[3].replace(/, and /, ', '))}`,
  },
];

// The form a line matches, or null.
function parse(text) {
  const line = clean(text);
  if (!line || line.length > MAX_LINE) return null;
  for (const form of FORMS) {
    const m = form.re.exec(line);
    if (!m) continue;
    return { form, kind: form.kind, key: form.key ? form.key(m) : `${form.kind}:${line}`, text: form.text(m), bank: form.bank?.(m) || null };
  }
  return null;
}

// ---------------------------------------------------------------- saved state

// posted: identity -> [[minute, live (1) or from the Guild Log (0)], ...]: what was posted, so it isn't posted again.
// scrolls: [{ player, item, count, out, at }]: teleportation scrolls taken (out) and put back, oldest first.
// told: ids of scrolls already reported as not put back.
// lastImport: when entries were last sent from the Guild Log (for the reminder members get).
let state = loadState();

function loadState() {
  const data = readJson(config.GAME_LOGS_FILE) || {};
  const okEvent = (e) => e && /^[A-Za-z0-9_]{3,16}$/.test(e.player) && typeof e.item === 'string' && e.item.length <= 60
    && Number.isInteger(e.count) && e.count > 0 && Number.isFinite(e.at);
  const scrolls = Array.isArray(data.scrolls)
    ? data.scrolls.filter(okEvent).map((e) => ({ player: e.player, item: e.item, count: e.count, out: e.out === true, at: e.at }))
    // Saved before 1.0.9.10: only the scrolls still out ("loans").
    : (Array.isArray(data.loans) ? data.loans : []).filter(okEvent).map((l) => ({ player: l.player, item: l.item, count: l.count, out: true, at: l.at }));
  const told = new Set(Array.isArray(data.told) ? data.told.filter((t) => typeof t === 'string' && t.length < 120) : []);
  if (!Array.isArray(data.scrolls)) for (const l of Array.isArray(data.loans) ? data.loans : []) if (okEvent(l) && l.told === true) told.add(scrollId(l));
  const posted = new Map();
  for (const [id, stamps] of Object.entries(data.posted && typeof data.posted === 'object' ? data.posted : {})) {
    if (id.length > 500 || !Array.isArray(stamps)) continue;
    const ok = stamps.filter((s) => Array.isArray(s) && Number.isInteger(s[0]) && [0, 1, REDO].includes(s[1])).map((s) => [s[0], s[1]]);
    if (ok.length) posted.set(id, ok);
  }
  return { scrolls: scrolls.slice(-MAX_SCROLL_EVENTS), told, posted, lastImport: Number.isFinite(data.lastImport) ? data.lastImport : 0 };
}

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    writeJson(config.GAME_LOGS_FILE, {
      scrolls: state.scrolls,
      told: [...state.told],
      posted: Object.fromEntries(state.posted),
      lastImport: state.lastImport,
    });
  }, 200);
  saveTimer.unref?.();
}

// ---------------------------------------------------------------- what was posted

const minuteOf = (ms) => Math.floor(ms / MINUTE);

// What tells one event from another: the form's key, or the text itself for entries no form knows.
const identityOf = (parsed, line) => (parsed ? parsed.key : `raw:${line}`);

function remember(id, minute, live) {
  const list = state.posted.get(id) || [];
  list.push([minute, live ? 1 : 0]);
  state.posted.set(id, list);
}

function prunePosted(now = Date.now()) {
  const oldest = minuteOf(now - KEEP_POSTED_MS);
  let total = 0;
  for (const [id, stamps] of state.posted) {
    const left = stamps.filter((s) => s[0] >= oldest);
    if (left.length) state.posted.set(id, left);
    else state.posted.delete(id);
    total += left.length;
  }
  // Still too many: the oldest go first.
  if (total > MAX_POSTED) {
    const all = [...state.posted].flatMap(([id, stamps]) => stamps.map((s) => [s[0], id]));
    all.sort((a, b) => a[0] - b[0]);
    const cut = all[total - MAX_POSTED][0];
    for (const [id, stamps] of state.posted) {
      const left = stamps.filter((s) => s[0] > cut);
      if (left.length) state.posted.set(id, left);
      else state.posted.delete(id);
    }
  }
}

// ---------------------------------------------------------------- live reports from members' games

// key -> [{ at, reporters: Set of uuids, online }]
const recent = new Map();

// How many members are connected with MycoBridge right now.
function onlineCount() {
  const { clients } = require('./clients');
  return new Set([...clients].map((c) => c.uuid).filter(Boolean)).size;
}

// A member's game saw a guild announcement. Two games reporting the same line are one event; the same game reporting
// the same line twice is two events (a player deposits the same thing twice). A report joins an event still being
// gathered, or one posted moments ago (a slower game), never an older one.
function report(ws, text) {
  if (!ws?.uuid || ws.visitor || typeof text !== 'string' || limited(`gamelog:${ws.uuid}`, 60, 60_000)) return false;
  const parsed = parse(text);
  if (!parsed) return false;
  const now = Date.now();
  const window = parsed.form.repeat || SAME_LINE_MS;
  const list = (recent.get(parsed.key) || []).filter((e) => now - e.at < window);
  const same = parsed.form.repeat ? list[0] : list.find((e) => !e.reporters.has(ws.uuid) && now - e.at < SETTLE_MS * 2);
  if (same) {
    same.reporters.add(ws.uuid);
    recent.set(parsed.key, list);
    return true;
  }
  const event = { at: now, reporters: new Set([ws.uuid]), online: onlineCount() };
  list.push(event);
  recent.set(parsed.key, list);
  setTimeout(() => publish(parsed, event), SETTLE_MS).unref?.();
  return true;
}

function publish(parsed, event) {
  const seen = event.reporters.size;
  logs.post(parsed.kind, `${parsed.text}${seen === 1 ? ' · *seen by 1 player*' : ''}`);
  remember(parsed.key, minuteOf(event.at), true);
  save();
  // Seen by two games, or by the only one online: trusted for scroll tracking.
  if (parsed.bank && isScroll(parsed.bank.item) && (seen >= 2 || event.online <= 1)) addScroll(parsed.bank, event.at);
}

function pruneRecent(now = Date.now()) {
  for (const [key, list] of recent) {
    const left = list.filter((e) => now - e.at < WAR_REPEAT_MS);
    if (left.length) recent.set(key, left);
    else recent.delete(key);
  }
}

// ---------------------------------------------------------------- from Wynncraft's Guild Log menu

// The Guild Log's tabs, and the log each goes to.
const TABS = { general: 'guild', objectives: 'guild', wars: 'war', economy: 'economy', public_bank: 'bank', hr_bank: 'bank' };
const BANK_TABS = new Set(['public_bank', 'hr_bank']);
const MAX_GROUPS = 60;

// tab -> { groups, since, timer }: pages waiting to be posted.
const waiting = new Map();

// A member sent the entries on one page of a Guild Log tab: [{ at, text, n }], n = how many times that entry is there
// with that time (the same thing done several times in one minute shows several times). The page waits for the
// tab's other pages; then only what is missing is posted. Returns how many entries were taken.
function importPage(ws, tab, entries) {
  if (!ws?.uuid || ws.visitor || !ws.name || !Object.hasOwn(TABS, tab) || !Array.isArray(entries)) return 0;
  if (entries.length > MAX_GROUPS || limited(`guildlog:${ws.uuid}`, 120, 60_000)) return 0;
  const now = Date.now();
  const groups = [];
  for (const e of entries) {
    const at = Number(e?.at);
    const n = Number(e?.n ?? 1);
    const line = clean(e?.text);
    if (!Number.isInteger(at) || at > now + 10 * MINUTE || at < now - MAX_IMPORT_AGE_MS) continue;
    if (!Number.isInteger(n) || n < 1 || n > 500 || !line || line.length > MAX_LINE) continue;
    const parsed = parse(line);
    // A bank tab has bank entries only.
    if (BANK_TABS.has(tab) && parsed?.kind !== 'bank') continue;
    groups.push({ at, n, line, parsed, by: ws.name });
  }
  if (!groups.length) return 0;
  const now2 = Date.now();
  let w = waiting.get(tab);
  if (!w) waiting.set(tab, (w = { groups: [], since: now2, timer: null }));
  w.groups.push(...groups.slice(0, Math.max(0, MAX_WAITING - w.groups.length)));
  clearTimeout(w.timer);
  w.timer = setTimeout(() => postWaiting(tab), Math.max(0, Math.min(QUIET_MS, w.since + WAIT_MAX_MS - now2)));
  w.timer.unref?.();
  return groups.length;
}

// Posts what a tab's pages had that the log does not, oldest first. Returns how many were posted.
function postWaiting(tab) {
  const w = waiting.get(tab);
  if (!w) return 0;
  waiting.delete(tab);
  clearTimeout(w.timer);
  const now = Date.now();
  const groups = w.groups.sort((a, b) => a.at - b.at);
  let posted = 0;
  for (const g of groups) {
    const id = identityOf(g.parsed, g.line);
    const minute = minuteOf(g.at);
    const stamps = state.posted.get(id) || [];
    // Stamps marked REDO were posted from the Guild Log, then taken down by /logs redo-guild-log: they don't count as
    // posted, but their scrolls were already counted.
    let missing;
    let near;
    if (g.parsed?.form.repeat) {
      // One war is announced a few times as it gets closer: posted once.
      const windowMin = g.parsed.form.repeat / MINUTE;
      near = (s) => Math.abs(s[0] - minute) <= windowMin;
      missing = stamps.some((s) => near(s) && s[1] !== REDO) ? 0 : 1;
    } else {
      // Already posted: the same minute (from anywhere), or live a minute off (the game saw it as the minute turned).
      near = (s) => s[0] === minute;
      const covered = stamps.filter((s) => (s[0] === minute && s[1] !== REDO) || (s[1] === 1 && Math.abs(s[0] - minute) === 1)).length;
      missing = Math.max(0, g.n - covered);
    }
    for (let k = 0; k < missing; k++) {
      const text = g.parsed ? g.parsed.text : `📜 ${md(g.line)}`;
      logs.post(TABS[tab], `${text} · <t:${Math.floor(g.at / 1000)}:f> · *from the Guild Log, sent by ${md(g.by)}*`);
      const again = stamps.find((s) => s[1] === REDO && near(s));
      if (again) {
        again[1] = 0;
      } else {
        remember(id, minute, false);
        if (g.parsed?.bank && isScroll(g.parsed.bank.item) && now - g.at < SCROLL_IMPORT_MS) addScroll(g.parsed.bank, g.at);
      }
      posted += 1;
    }
  }
  state.lastImport = now;
  save();
  return posted;
}

// /logs redo-guild-log took the posts copied from the Guild Log down: they are posted again, in order, the next time
// someone opens it. Returns how many entries were forgotten.
function forgetImports() {
  let n = 0;
  for (const stamps of state.posted.values()) {
    for (const s of stamps) {
      if (s[1] === 0) {
        s[1] = REDO;
        n += 1;
      }
    }
  }
  for (const w of waiting.values()) clearTimeout(w.timer);
  waiting.clear();
  state.lastImport = 0;
  save();
  return n;
}

// When entries were last sent from the Guild Log (0 = never).
const lastImport = () => state.lastImport;

// ---------------------------------------------------------------- teleportation scrolls

const scrollId = (e) => `${e.player.toLowerCase()}|${e.item.toLowerCase()}|${e.at}`;
const ts = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

// The scrolls still out: each one taken, less what that player put back of that kind after it (the oldest are put
// back first). [{ id, player, item, count, at }], oldest first.
function stillOut() {
  const byKey = new Map();
  // The Guild Log only shows minutes: a scroll taken and put back in the same minute is taken first.
  for (const e of [...state.scrolls].sort((a, b) => a.at - b.at || (a.out ? 0 : 1) - (b.out ? 0 : 1))) {
    const key = `${e.player.toLowerCase()}|${e.item.toLowerCase()}`;
    const open = byKey.get(key) || [];
    byKey.set(key, open);
    if (e.out) {
      open.push({ id: scrollId(e), player: e.player, item: e.item, count: e.count, at: e.at });
      continue;
    }
    let left = e.count;
    for (const loan of open) {
      if (!left) break;
      const back = Math.min(left, loan.count);
      loan.count -= back;
      left -= back;
    }
    byKey.set(key, open.filter((l) => l.count > 0));
  }
  return [...byKey.values()].flat().sort((a, b) => a.at - b.at);
}

function addScroll({ player, out, count, item }, at) {
  const before = new Map(stillOut().map((l) => [l.id, l]));
  state.scrolls.push({ player, item: scrollName(item), count, out, at });
  if (state.scrolls.length > MAX_SCROLL_EVENTS) state.scrolls.shift();
  if (!out) {
    // Reported missing earlier, and now (partly) back: said so.
    const after = new Map(stillOut().map((l) => [l.id, l]));
    for (const [id, loan] of before) {
      if (!state.told.has(id)) continue;
      const back = loan.count - (after.get(id)?.count ?? 0);
      if (back > 0) logs.post('bank', `↩️ **${md(loan.player)}** put back **${back}x ${md(loan.item)}** (taken ${ts(loan.at)}, late)`);
    }
  }
  save();
}

// Scrolls out longer than the limit are reported once.
function checkScrolls(now = Date.now()) {
  const hours = logs.scrollHours();
  const limit = hours * 60 * MINUTE;
  let changed = false;
  for (const loan of stillOut()) {
    if (state.told.has(loan.id) || now - loan.at < limit) continue;
    state.told.add(loan.id);
    changed = true;
    logs.post('bank', `⏰ **${md(loan.player)}** has not put back **${loan.count}x ${md(loan.item)}** taken ${ts(loan.at)} (limit ${hours} ${hours === 1 ? 'hour' : 'hours'})`);
  }
  // Old history goes, and so do reports about scrolls no longer in it.
  const before = state.scrolls.length;
  state.scrolls = state.scrolls.filter((e) => now - e.at < KEEP_SCROLLS_MS);
  const ids = new Set(state.scrolls.map(scrollId));
  for (const id of state.told) if (!ids.has(id)) state.told.delete(id);
  if (changed || state.scrolls.length !== before) save();
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(() => {
    pruneRecent();
    checkScrolls();
    prunePosted();
  }, CHECK_MS);
  timer.unref?.();
}

// For tests: the state saved right away.
function flushSave() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  writeJson(config.GAME_LOGS_FILE, { scrolls: state.scrolls, told: [...state.told], posted: Object.fromEntries(state.posted), lastImport: state.lastImport });
}

module.exports = {
  report,
  importPage,
  forgetImports,
  lastImport,
  TABS,
  start,
  _test: {
    clean, parse, checkScrolls, flushSave, prunePosted,
    flushImports: () => [...waiting.keys()].reduce((n, tab) => n + postWaiting(tab), 0),
    loans: () => stillOut().map((l) => ({ ...l, told: state.told.has(l.id) })),
    reload: () => { flushSave(); state = loadState(); },
    recent: () => recent,
  },
};
