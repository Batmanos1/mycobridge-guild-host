'use strict';

// The mods connected right now (only verified guild members get in here), and what they are told about each other:
// who uses the mod, their names and badges, and who is relaying guild chat.
const { RELAY_REPORTERS } = require('./config');
const relay = require('./relay');
const { cleanText, send } = require('./util');
const badgeCheck = require('./badge-check');

const clients = new Set();

// Mods of players outside the guild ("visitors"). They only get the theme catalogue and the mod users' badges. They
// are kept apart from clients on purpose: every guild message (chat, channels, ranks, who relays) goes to clients
// only, so none of it can ever reach a visitor.
const visitors = new Set();

function toVisitors(payload) {
  const data = JSON.stringify(payload);
  for (const c of visitors) if (c.readyState === 1) c.send(data);
}

// The Minecraft UUIDs of every visitor using the mod right now, once each.
const visitorUuids = () => [...new Set([...visitors].map((c) => c.uuid).filter(Boolean))];
// uuid -> Minecraft name of those visitors, so mods find their chat lines too. Older mods ignore it.
function visitorNames() {
  const out = {};
  for (const c of visitors) if (c.uuid && c.name) out[c.uuid] = c.name;
  return out;
}
const visitorOnline = (uuid) => [...visitors].some((c) => c.uuid === uuid);

const toAll = () => true;
const toAuthed = (c) => c.authed;
// Messages in a forum post go only to forum-aware mods.
const toForumMods = (c) => c.forums;

function broadcast(payload, only = toAll) {
  const data = JSON.stringify(payload);
  for (const c of clients) if (c.readyState === 1 && only(c)) c.send(data);
}

const connectionsOf = (uuid) => [...clients].filter((c) => c.uuid === uuid);
const isOnline = (uuid) => [...clients].some((c) => c.uuid === uuid);

// The Minecraft UUIDs of everyone connected through the mod, once each.
function modUsers() {
  return [...new Set([...clients].map((c) => c.uuid).filter(Boolean))];
}

// uuid -> Minecraft name of everyone using the mod, so their chat lines can be found too. Older mods ignore it.
function modUserNames() {
  const out = {};
  for (const c of clients) if (c.uuid && c.name) out[c.uuid] = c.name;
  return out;
}

// ---- badges ----
// The badge of the theme a player uses, drawn in game: 8x7 pixels as hex, "------" for empty.
const BADGE_PIXELS = /^([0-9A-Fa-f]{6}|-{6}){56}$/;

// uuid -> custom badge ({ theme, px, relay }) of everyone using the mod whose theme has one. Older mods ignore it.
// receiver: the mod they are for (older mods only get badges that are allowed; see badge-check.js).
function modBadges(receiver) {
  const out = {};
  // Visitors' badges too: players outside the guild show their theme's badge like everyone else.
  for (const c of [...clients, ...visitors]) {
    if (!c.uuid || !c.badge || hiddenBadges.has(c.uuid)) continue;
    const b = badgeCheck.badgeFor(Boolean(receiver?.checksBadges), c.badge);
    if (b) out[c.uuid] = b;
  }
  return out;
}

// Players who chose to show the normal mushroom instead of their theme's badge (Profile page).
const hiddenBadges = new Set();
function setBadgeHidden(uuid, hidden) {
  const was = hiddenBadges.has(uuid);
  if (hidden) hiddenBadges.add(uuid);
  else hiddenBadges.delete(uuid);
  return was !== Boolean(hidden);
}

// The badge a player shows now: the one their most recent game sent (null for the normal mushroom).
function badgeOf(uuid) {
  if (hiddenBadges.has(uuid)) return null;
  let found = null;
  for (const c of [...clients, ...visitors]) if (c.uuid === uuid && c.authed) found = c.badge || null;
  return found;
}

// Tells every mod the badge this player shows now.
function announceBadge(uuid) {
  const now = badgeOf(uuid);
  // Two versions: with the badge for mods that check badges themselves, and for older mods only when it's allowed.
  const payloadFor = (checks) => {
    const b = badgeCheck.badgeFor(checks, now);
    return JSON.stringify(b ? { type: 'badges', set: { [uuid]: b } } : { type: 'badges', remove: [uuid] });
  };
  const forNew = payloadFor(true);
  const forOld = payloadFor(false);
  for (const c of clients) if (c.readyState === 1 && c.authed) c.send(c.checksBadges ? forNew : forOld);
  // Badges may be seen by anyone, visitors too (always new enough).
  for (const c of visitors) if (c.readyState === 1) c.send(forNew);
}

// A badge message from a mod: its pixels, or nothing for the normal mushroom. Others hear only of real changes.
function setBadge(ws, data) {
  const px = String(data.px ?? '');
  const relayPx = String(data.relay ?? '');
  const before = JSON.stringify(badgeOf(ws.uuid));
  ws.badgeTheme = cleanText(data.theme, 24);
  ws.badgePreset = data.preset === true;
  // ok: the badge is a catalogue theme's, so it may show. The theme's name is only passed on when it may show, or
  // for the mod's built-in themes (which every mod checks against its own list).
  const ok = BADGE_PIXELS.test(px) && badgeCheck.isApproved(px);
  ws.badge = BADGE_PIXELS.test(px)
    ? { theme: ok || data.preset === true ? cleanText(data.theme, 24) : '', px, relay: BADGE_PIXELS.test(relayPx) ? relayPx : '', ok }
    : null;
  if (JSON.stringify(badgeOf(ws.uuid)) !== before) announceBadge(ws.uuid);
}

// The catalogue changed: badges that became allowed (or stopped being) are sent again. The name a badge had is kept
// only while it is allowed.
function recheckBadges() {
  const changed = new Set();
  for (const c of [...clients, ...visitors]) {
    if (!c.badge) continue;
    const ok = badgeCheck.isApproved(c.badge.px);
    if (ok !== c.badge.ok) {
      c.badge = { ...c.badge, ok, theme: ok || c.badgePreset ? c.badgeTheme || '' : '' };
      changed.add(c.uuid);
    }
  }
  for (const uuid of changed) announceBadge(uuid);
  return changed;
}

// ---- who relays guild chat ----
let lastRelaying = '';

// The Minecraft UUIDs of the players currently picked to relay guild chat.
function relayingUsers() {
  return [...new Set([...clients].filter((c) => c.reporting && c.uuid).map((c) => c.uuid))];
}

// Only a couple of active players need to report at a time. Everyone else is told to stay quiet.
// Reports from anyone are still accepted, so an old mod or a missed update loses nothing.
function electReporters() {
  // No guild chat channel: nobody is asked to report guild chat, so mods send none of it.
  const chosen = new Set(require('./config').BRIDGE_CHANNEL_ID ? relay.pickReporters([...clients], RELAY_REPORTERS) : []);
  for (const ws of clients) {
    const report = chosen.has(ws.id);
    if (ws.reporting !== report && ws.readyState === 1) {
      ws.reporting = report;
      send(ws, { type: 'relay', report });
    }
  }
  // Every mod is told who is relaying, so their mushroom can turn green. Older mods ignore it.
  const now = relayingUsers();
  const key = now.slice().sort().join(',');
  if (key !== lastRelaying) {
    lastRelaying = key;
    broadcast({ type: 'relaying', users: now }, toAuthed);
  }
}

module.exports = {
  clients, broadcast, visitors, toVisitors, visitorUuids, visitorNames, visitorOnline, toAll, toAuthed, toForumMods, connectionsOf, isOnline,
  modUsers, modUserNames, modBadges, badgeOf, announceBadge, setBadge, recheckBadges, setBadgeHidden, relayingUsers, electReporters,
};
