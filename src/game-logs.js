'use strict';

// In-game guild logs: what Wynncraft announces to the whole guild (guild bank deposits and withdrawals, wars and
// territories, new members, weekly objectives, guild raids), read in game by members' MycoBridge and posted in the Logs
// category (logs.js). Several members' games see the same line, so it is posted once; a line only one game saw is
// marked "seen by 1 player", because a modded game could make one up.
//
// Teleportation scrolls taken from the guild bank and not put back within the limit (/logs scrolls, 24 hours by
// default) are reported in bank-logs. Only lines that two games saw (or one, when it was the only one online) count for
// this, so one made-up line can't blame anyone or hide a missing scroll.
//
// Only Wynncraft's own announcements are accepted: each line must match one of the exact forms below from start to end.
// Anything a player types starts with their name and a colon, so it can never pass as one.

const config = require('./config');
const { readJson, writeJson, limited } = require('./util');
const logs = require('./logs');

const SETTLE_MS = Number(process.env.GAME_LOGS_SETTLE_MS) || 6000;
const SAME_LINE_MS = 30_000;
const WAR_REPEAT_MS = 5 * 60_000;
const CHECK_MS = Number(process.env.GAME_LOGS_CHECK_MS) || 10 * 60_000;
const KEEP_LOANS_MS = 30 * 24 * 60 * 60_000;
const MAX_LOANS = 500;
const MAX_LINE = 400;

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
    re: new RegExp(`^You have taken control of ${PLACE} from ${TAG}!(?: Use /guild territory to defend this territory\\.)?$`),
    text: (m) => `🏳️ Took **${md(m[1])}** from **[${m[2]}]**`,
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

// ---------------------------------------------------------------- reports from members' games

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
  // Seen by two games, or by the only one online: trusted for scroll tracking.
  if (parsed.bank && isScroll(parsed.bank.item) && (seen >= 2 || event.online <= 1)) onScroll(parsed.bank, event.at);
}

function pruneRecent(now = Date.now()) {
  for (const [key, list] of recent) {
    const left = list.filter((e) => now - e.at < WAR_REPEAT_MS);
    if (left.length) recent.set(key, left);
    else recent.delete(key);
  }
}

// ---------------------------------------------------------------- teleportation scrolls

// [{ player, item, count, at, told }]: scrolls out of the bank, oldest first.
let loans = loadLoans();

function loadLoans() {
  const data = readJson(config.GAME_LOGS_FILE);
  const list = Array.isArray(data?.loans) ? data.loans : [];
  return list
    .filter((l) => l && /^[A-Za-z0-9_]{3,16}$/.test(l.player) && typeof l.item === 'string' && l.item.length <= 60
      && Number.isInteger(l.count) && l.count > 0 && Number.isFinite(l.at))
    .map((l) => ({ player: l.player, item: l.item, count: l.count, at: l.at, told: l.told === true }))
    .slice(-MAX_LOANS);
}

const saveLoans = () => writeJson(config.GAME_LOGS_FILE, { loans }, 2);
const sameItem = (a, b) => a.toLowerCase() === b.toLowerCase();
const samePlayer = (a, b) => a.toLowerCase() === b.toLowerCase();
const ts = (ms) => `<t:${Math.floor(ms / 1000)}:R>`;

function onScroll({ player, out, count, item }, at) {
  if (out) {
    loans.push({ player, item, count, at, told: false });
    if (loans.length > MAX_LOANS) loans.shift();
    saveLoans();
    return;
  }
  // Put back: the oldest scrolls of that kind this player took are returned first.
  let left = count;
  for (const loan of loans) {
    if (!left) break;
    if (!samePlayer(loan.player, player) || !sameItem(loan.item, item)) continue;
    const back = Math.min(left, loan.count);
    loan.count -= back;
    left -= back;
    if (loan.told) logs.post('bank', `↩️ **${md(player)}** put back **${back}x ${md(loan.item)}** (taken ${ts(loan.at)}, late)`);
  }
  loans = loans.filter((l) => l.count > 0);
  saveLoans();
}

// Scrolls out longer than the limit are reported once.
function checkScrolls(now = Date.now()) {
  const limit = logs.scrollHours() * 60 * 60_000;
  let changed = false;
  for (const loan of loans) {
    if (loan.told || now - loan.at < limit) continue;
    loan.told = true;
    changed = true;
    logs.post('bank', `⏰ **${md(loan.player)}** has not put back **${loan.count}x ${md(loan.item)}** taken ${ts(loan.at)} (limit ${logs.scrollHours()} hours)`);
  }
  const before = loans.length;
  loans = loans.filter((l) => now - l.at < KEEP_LOANS_MS);
  if (changed || loans.length !== before) saveLoans();
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(() => {
    pruneRecent();
    checkScrolls();
  }, CHECK_MS);
  timer.unref?.();
}

module.exports = {
  report,
  start,
  _test: { clean, parse, checkScrolls, loans: () => loans, reload: () => (loans = loadLoans()), recent: () => recent },
};
