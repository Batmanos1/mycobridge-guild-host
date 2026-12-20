'use strict';

// Ranks. The six Wynncraft guild ranks always exist: they come from the guild's member list and can't be given. On top
// of them the guild makes its own ranks, given and taken in game with /md rank. Any rank can be linked to a Discord
// role, kept in step both ways for members who linked their Discord account (/link):
// - a Wynncraft rank's role always matches the rank in game (Discord changes to it are put back);
// - a custom rank given or taken in game adds or removes the role, and the role added or removed on Discord gives or
//   takes the rank (seen on the 2 minute check).
// Kept in ranks.json. The guild's owner (and anyone in RANK_EDITORS) edits them in game, and can let linked members
// manage the custom ranks or the channels too (permissions).
//
// ranks.json: { "ranks": [{ "id", "name", "color", "role", "give": [rank ids], "top": bool }],
//               "members": { uuid: [custom rank ids] }, "synced": { uuid: [custom rank ids] },
//               "perms": { uuid: ["ranks" | "channels"] } }
// top: "colour on top": the rank's colour is put on its holders' names and rank pill in guild chat.
// effect: how that colour is drawn (solid, gradient or animated to color2, chroma, pulse); glow: a coloured shadow.
// kind: "rank" (a guild rank: shown as the member's rank) or "badge" (a badge or title shown beside it). The Wynncraft
// ranks are always ranks; custom ones are badges unless set otherwise.
// give: the custom ranks the holders of this rank may give and take. synced: per member, the ranks whose role and
// rank agreed at the last check, so a difference shows which side changed.
const crypto = require('crypto');
const { PermissionFlagsBits } = require('discord.js');
const { RANKS_FILE, RANK_EDITORS } = require('./config');
const { readJson, writeJson, cleanText } = require('./util');
const { guildRoster, rosterFresh } = require('./guild');
const { bridge } = require('./discord-client');
const { links, linkedByUuid } = require('./store');

// The Wynncraft ranks, highest first, with their colours from the game.
const BASE = [
  ['owner', 'Owner', '#AA0000'],
  ['chief', 'Chief', '#FF5555'],
  ['strategist', 'Strategist', '#FFAA00'],
  ['captain', 'Captain', '#FFFF55'],
  ['recruiter', 'Recruiter', '#55FF55'],
  ['recruit', 'Recruit', '#AAAAAA'],
];
const BASE_IDS = new Set(BASE.map(([id]) => id));
const MAX_CUSTOM = 40;
const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const SNOWFLAKE_RE = /^\d{5,25}$/;
const CUSTOM_ID_RE = /^c[0-9a-f]{8}$/;
const UUID_RE = /^[0-9a-f]{32}$/;
// RANK_EDITORS: UUIDs, or Minecraft names. A name is locked to the guild member who had it the first time the bot saw
// them (kept in ranks.json, editorPins), so someone who takes the name later can't edit anything.
const EDITOR_LIST = String(RANK_EDITORS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const EDITOR_UUIDS = new Set(EDITOR_LIST.map((s) => s.replace(/-/g, '')).filter((s) => UUID_RE.test(s)));
const EDITOR_NAMES = new Set(EDITOR_LIST.filter((s) => /^[a-z0-9_]{1,16}$/.test(s) && !UUID_RE.test(s)));
const NAME_RE = /^[a-z0-9_]{1,16}$/;

const strings = (value) => (Array.isArray(value) ? [...new Set(value.filter((v) => typeof v === 'string'))] : []);
const colorOf = (value, fallback) => (COLOR_RE.test(String(value)) ? String(value).toUpperCase() : fallback);
const roleOf = (value) => (SNOWFLAKE_RE.test(String(value)) ? String(value) : '');
// What the owner can let a linked member do: manage the custom ranks (never the Wynncraft ones), or the channels.
const PERMS = ['ranks', 'channels'];
const EFFECTS = ['solid', 'gradient', 'animated', 'chroma', 'pulse'];
const effectOf = (value) => (EFFECTS.includes(value) ? value : 'solid');
const KINDS = ['rank', 'badge'];
// A badge's or rank's description: what it is and how you get it, shown when its pill is hovered.
const DESC_MAX = 120;
const kindOf = (value) => (value === 'rank' ? 'rank' : 'badge');

const data = load();

function load() {
  const raw = readJson(RANKS_FILE) || {};
  const given = Array.isArray(raw.ranks) ? raw.ranks.filter((r) => r && typeof r === 'object') : [];
  const ranks = [];
  for (const [id, name, color] of BASE) {
    const r = given.find((x) => x.id === id) || {};
    // The owner may rename them; they stay the same Wynncraft rank (members are matched by its id, not its name).
    ranks.push({ id, name: cleanText(r.name, 24) || name, color: colorOf(r.color, color), role: roleOf(r.role), give: strings(r.give), top: r.top === true,
      effect: effectOf(r.effect), color2: colorOf(r.color2, '#FFFFFF'), glow: r.glow === true, kind: 'rank', desc: cleanText(r.desc, DESC_MAX) });
  }
  const seen = new Set(ranks.map((r) => r.id));
  for (const r of given) {
    const name = cleanText(r.name, 24);
    if (!CUSTOM_ID_RE.test(String(r.id)) || seen.has(r.id) || !name || seen.size >= BASE.length + MAX_CUSTOM) continue;
    seen.add(r.id);
    ranks.push({ id: r.id, name, color: colorOf(r.color, '#FFFFFF'), role: roleOf(r.role), give: strings(r.give), top: r.top === true,
      effect: effectOf(r.effect), color2: colorOf(r.color2, '#FFFFFF'), glow: r.glow === true, kind: kindOf(r.kind), desc: cleanText(r.desc, DESC_MAX) });
  }
  // Only custom ranks can be given, and a role belongs to one rank only.
  const custom = new Set(ranks.filter((r) => !BASE_IDS.has(r.id)).map((r) => r.id));
  const roles = new Set();
  for (const r of ranks) {
    r.give = r.give.filter((id) => custom.has(id));
    if (r.role && roles.has(r.role)) r.role = '';
    if (r.role) roles.add(r.role);
  }
  const ids = new Set(ranks.map((r) => r.id));
  const display = {};
  for (const [uuid, id] of Object.entries(raw.display && typeof raw.display === 'object' ? raw.display : {})) {
    if (UUID_RE.test(uuid) && (id === 'none' || ids.has(id))) display[uuid] = id;
  }
  const prefs = {};
  for (const [uuid, p] of Object.entries(raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : {})) {
    if (UUID_RE.test(uuid) && p && typeof p === 'object') prefs[uuid] = cleanPrefs(p, ids);
  }
  const editorPins = {};
  for (const [name, uuid] of Object.entries(raw.editorPins && typeof raw.editorPins === 'object' ? raw.editorPins : {})) {
    if (NAME_RE.test(name) && UUID_RE.test(String(uuid))) editorPins[name] = uuid;
  }
  return {
    ranks, members: memberMap(raw.members, custom), synced: memberMap(raw.synced, custom), perms: memberMap(raw.perms, new Set(PERMS)),
    display, prefs, editorPins,
  };
}

// uuid -> list of custom rank ids, keeping only real UUIDs and ranks that exist.
function memberMap(raw, custom) {
  const out = {};
  for (const [uuid, ids] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const kept = strings(ids).filter((id) => custom.has(id));
    if (UUID_RE.test(uuid) && kept.length) out[uuid] = kept;
  }
  return out;
}

const save = () => writeJson(RANKS_FILE, data, 2);

// ---- looking things up ----
const isBase = (id) => BASE_IDS.has(id);
const rankById = (id) => data.ranks.find((r) => r.id === id) || null;
const customIds = () => data.ranks.filter((r) => !isBase(r.id)).map((r) => r.id);

// A rank by its id or its name (any case).
function findRank(text) {
  const t = String(text ?? '').trim().toLowerCase();
  return data.ranks.find((r) => r.id === t || r.name.toLowerCase() === t) || null;
}

// A member's Wynncraft rank id ('' when not in the guild, or the member list is too old to trust).
function wynnRank(uuid) {
  return rosterFresh() ? guildRoster().rankOf.get(uuid) || '' : '';
}

function hasCustom(uuid, id) {
  return Boolean(data.members[uuid]?.includes(id));
}

// Every rank a member has: their Wynncraft rank and their custom ones, in rank order.
function ranksOf(uuid) {
  const wynn = wynnRank(uuid);
  const custom = data.members[uuid] || [];
  return new Set(data.ranks.filter((r) => r.id === wynn || custom.includes(r.id)).map((r) => r.id));
}

// The guild's owner edits everything (ranks, channels, permissions), and so does anyone listed in RANK_EDITORS (names
// or UUIDs). uuid and name always come from a verified login or Discord link.
function isEditor(uuid, name = '') {
  if (wynnRank(uuid) === 'owner' || EDITOR_UUIDS.has(uuid)) return true;
  const n = String(name).toLowerCase();
  if (!EDITOR_NAMES.has(n)) return false;
  const pinned = data.editorPins[n];
  if (pinned) return pinned === uuid;
  // First time this name is seen: it's locked to this player, but only while they're in the guild.
  if (!UUID_RE.test(String(uuid)) || !wynnRank(uuid)) return false;
  data.editorPins[n] = uuid;
  save();
  return true;
}

// Whether this member may do one of PERMS: the owner always, others when given it and while linked to Discord.
function can(uuid, name, perm) {
  if (isEditor(uuid, name)) return true;
  return Boolean(data.perms[uuid]?.includes(perm)) && Boolean(linkedByUuid(uuid));
}

const permsOf = (uuid, name) => PERMS.filter((p) => can(uuid, name, p));

// Gives (on) or takes one permission. Only a linked guild member can be given one.
function setPerm(uuid, perm, on) {
  if (!PERMS.includes(perm)) return 'Unknown permission.';
  if (on && !linkedByUuid(uuid)) return 'Only members who linked their Discord account (/link) can be given permissions.';
  const list = new Set(data.perms[uuid] || []);
  if (on) list.add(perm);
  else list.delete(perm);
  if (list.size) data.perms[uuid] = [...list];
  else delete data.perms[uuid];
  save();
  return '';
}

// For the owner's Permissions tab: every linked guild member and what they may do.
function permList() {
  const roster = guildRoster();
  const out = [];
  for (const link of Object.values(links)) {
    if (!roster.ids.has(link.uuid)) continue;
    out.push({ uuid: link.uuid, name: link.name, perms: data.perms[link.uuid] || [], owner: isEditor(link.uuid, link.name) });
  }
  return out.sort((a, b) => b.perms.length - a.perms.length || a.name.localeCompare(b.name));
}

// ---- a member's own choices (the menu's Profile page) ----
// hidden: badges they hold but don't show; order: the order their badges show in (the first one goes under their
// nametag); hideTheme: others don't see which theme they use; hideBadge: others see the normal mushroom.
function cleanPrefs(p, ids) {
  // Global badges (from Sporax, "g:<id>") may be in the order too: they are checked by the mod against Sporax's list.
  const known = (id) => ids.has(id) || /^g:[a-z0-9-]{1,40}$/.test(id);
  const list = (v) => [...new Set(strings(v).filter(known))].slice(0, 50);
  return { hidden: list(p.hidden), order: list(p.order), hideTheme: p.hideTheme === true, hideBadge: p.hideBadge === true };
}

const NO_PREFS = { hidden: [], order: [], hideTheme: false, hideBadge: false };
const prefsOf = (uuid) => data.prefs[uuid] || NO_PREFS;

function setPrefs(uuid, p) {
  const clean = cleanPrefs(p || {}, new Set(data.ranks.map((r) => r.id)));
  if (!clean.hidden.length && !clean.order.length && !clean.hideTheme && !clean.hideBadge) delete data.prefs[uuid];
  else data.prefs[uuid] = clean;
  save();
}

// What others see of a member's ranks: their ranks, then the badges they show, in the order they picked (the rest in
// the editor's order).
function shownRanksOf(uuid) {
  const held = ranksOf(uuid);
  const p = prefsOf(uuid);
  const isBadge = (id) => rankById(id)?.kind === 'badge';
  const out = [...held].filter((id) => !isBadge(id));
  const badges = data.ranks.filter((r) => r.kind === 'badge' && held.has(r.id) && !p.hidden.includes(r.id)).map((r) => r.id);
  // Global badges the member placed among theirs ("g:<id>") keep their place; the mod drops any they don't hold.
  const picked = p.order.filter((id) => badges.includes(id) || id.startsWith('g:'));
  return [...out, ...picked, ...badges.filter((id) => !picked.includes(id))];
}

// ---- display rank: which of their ranks with "colour on top" a member shows ----
// The rank id a member picked (when they still hold it and it still has colour on top), 'none' for no colour, or ''
// for the automatic choice (the mod's: their highest rank with colour on top).
function displayOf(uuid) {
  const pick = data.display[uuid];
  if (!pick) return '';
  if (pick === 'none') return 'none';
  const rank = rankById(pick);
  return rank && rank.top && ranksOf(uuid).has(pick) ? pick : '';
}

// choice: 'auto', 'none', or a rank's id or name. Returns an error message, or '' when it worked.
function setDisplay(uuid, choice) {
  const text = String(choice ?? '').trim().toLowerCase();
  if (text === 'auto' || text === '') delete data.display[uuid];
  else if (text === 'none') data.display[uuid] = 'none';
  else {
    const rank = findRank(text);
    if (!rank) return `There is no rank called ${cleanText(choice, 24)}.`;
    if (!ranksOf(uuid).has(rank.id)) return `You don't have ${rank.name}.`;
    if (!rank.top) return `${rank.name} has no colour to show (its "Colour on top" is off).`;
    data.display[uuid] = rank.id;
  }
  save();
  return '';
}

// Every guild member's display rank by name, for those who picked one.
function guildDisplay() {
  const out = {};
  for (const { uuid, name } of guildRoster().byName.values()) {
    const d = displayOf(uuid);
    if (d) out[name] = d;
  }
  return out;
}

// Every guild member's ranks by name, for colouring and the rank pill's hover box in guild chat.
function guildRanks() {
  const out = {};
  for (const { uuid, name } of guildRoster().byName.values()) out[name] = shownRanksOf(uuid);
  return out;
}

// The custom ranks this member may give and take: all of them for editors, otherwise what their ranks allow.
function givableBy(uuid, name = '') {
  if (isEditor(uuid, name)) return customIds();
  const mine = ranksOf(uuid);
  const allowed = new Set();
  for (const r of data.ranks) if (mine.has(r.id)) r.give.forEach((id) => allowed.add(id));
  return customIds().filter((id) => allowed.has(id));
}

// What every mod is told: the ranks (no roles or give lists), and this player's own ranks and powers.
function infoFor(uuid, name) {
  return {
    ranks: data.ranks.map((r) => ({
      id: r.id, name: r.name, color: r.color, base: isBase(r.id), top: r.top, effect: r.effect, color2: r.color2, glow: r.glow, kind: r.kind, desc: r.desc,
    })),
    mine: [...ranksOf(uuid)],
    prefs: prefsOf(uuid),
    give: givableBy(uuid, name),
    editor: isEditor(uuid, name),
    perms: permsOf(uuid, name),
  };
}

// The whole list for the editor, with how many members hold each rank.
function adminRanks() {
  const roster = guildRoster();
  return data.ranks.map((r) => ({
    id: r.id,
    name: r.name,
    color: r.color,
    base: isBase(r.id),
    role: r.role,
    give: r.give,
    top: r.top,
    effect: r.effect,
    color2: r.color2,
    glow: r.glow,
    kind: r.kind,
    desc: r.desc,
    holders: isBase(r.id)
      ? [...roster.rankOf.values()].filter((w) => w === r.id).length
      : Object.values(data.members).filter((ids) => ids.includes(r.id)).length,
  }));
}

// ---- Discord roles ----
// Why the bot can't give this role, or '' when it can.
// Discord permissions a role given by a rank may never have.
const DANGEROUS = [
  [PermissionFlagsBits.Administrator, 'Administrator'],
  [PermissionFlagsBits.ManageGuild, 'Manage Server'],
  [PermissionFlagsBits.ManageRoles, 'Manage Roles'],
  [PermissionFlagsBits.ManageChannels, 'Manage Channels'],
  [PermissionFlagsBits.ManageWebhooks, 'Manage Webhooks'],
  [PermissionFlagsBits.ManageMessages, 'Manage Messages'],
  [PermissionFlagsBits.BanMembers, 'Ban Members'],
  [PermissionFlagsBits.KickMembers, 'Kick Members'],
  [PermissionFlagsBits.ModerateMembers, 'Timeout Members'],
  [PermissionFlagsBits.MentionEveryone, 'Mention @everyone'],
];

function roleProblem(roleId) {
  const guild = bridge.guild;
  const role = guild?.roles.cache.get(roleId);
  if (!role) return 'That Discord role no longer exists.';
  if (role.managed || role.id === guild.id) return `${role.name} is managed by Discord or an app, so it can't be given.`;
  // Ranks are handed out from the game, so a rank never gives a role with power over the Discord server.
  const powers = DANGEROUS.filter(([flag]) => role.permissions?.has(flag, false)).map(([, label]) => label);
  if (powers.length) return `${role.name} has powerful permissions (${powers.join(', ')}), so the bot won't give it. Use a role without them.`;
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) return 'The bot needs the Manage Roles permission.';
  if (me.roles.highest.comparePositionTo(role) <= 0) return `The bot's role has to be above ${role.name} in Discord's role list.`;
  return '';
}

// The server's roles, for picking one in the editor: usable = the bot can give it.
function discordRoles() {
  const guild = bridge.guild;
  if (!guild) return [];
  return [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed)
    .sort((a, b) => b.position - a.position)
    .map((r) => ({ id: r.id, name: cleanText(r.name, 40), color: r.color, usable: !roleProblem(r.id) }));
}

// Makes a new Discord role named and coloured like the rank (new roles go to the bottom of the list, so the bot can
// give it), and links it to the rank. Returns '' or why it couldn't.
async function createRoleFor(id) {
  const rank = rankById(id);
  if (!rank) return 'That rank no longer exists.';
  if (rank.role && !roleProblem(rank.role)) return `${rank.name} is already linked to a role.`;
  const guild = bridge.guild;
  if (!guild) return 'The bot isn\'t in the Discord server.';
  const me = guild.members.me;
  if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) return 'The bot needs the Manage Roles permission.';
  const taken = guild.roles.cache.find((r) => r.name.toLowerCase() === rank.name.toLowerCase());
  if (taken) return `There already is a Discord role called ${taken.name}: pick it from the list instead.`;
  let role;
  try {
    role = await guild.roles.create({
      name: rank.name,
      colors: { primaryColor: parseInt(rank.color.slice(1), 16) },
      reason: 'MycoBridge rank',
    });
  } catch (err) {
    console.error(`ranks: could not make a role: ${err.message}`);
    return 'Discord refused to make the role.';
  }
  return updateRank(id, { role: role.id });
}

// ---- keeping a linked role's look like its rank's ----
const roleColor = (role) => role?.colors?.primaryColor ?? role?.color ?? 0;
const colorNumber = (hex) => parseInt(String(hex).slice(1), 16);

// The linked role's name and colour, to tell later whether it still looks like the rank (see followRank).
function roleLook(id) {
  const rank = rankById(id);
  const role = rank?.role ? bridge.guild?.roles.cache.get(rank.role) : null;
  return role ? { name: role.name, color: roleColor(role), rankName: rank.name, rankColor: rank.color } : null;
}

// Renames and recolours the rank's Discord role to match the rank. Returns '' or why it couldn't.
async function matchRole(id, only = { name: true, color: true }) {
  const rank = rankById(id);
  if (!rank) return 'That rank no longer exists.';
  if (!rank.role) return `${rank.name} isn't linked to a Discord role.`;
  const problem = roleProblem(rank.role);
  if (problem) return problem;
  const role = bridge.guild.roles.cache.get(rank.role);
  const changes = {};
  if (only.name && role.name !== rank.name) changes.name = rank.name;
  if (only.color && roleColor(role) !== colorNumber(rank.color)) changes.colors = { primaryColor: colorNumber(rank.color) };
  if (!Object.keys(changes).length) return '';
  try {
    await role.edit({ ...changes, reason: 'MycoBridge rank changed in game' });
  } catch (err) {
    console.error(`ranks: could not change a role: ${err.message}`);
    return 'Discord refused to change the role.';
  }
  return '';
}

// After a rank was renamed or recoloured: its role follows, for whatever still matched the rank before (a role named
// or coloured differently on purpose is left alone).
async function followRank(id, before) {
  const rank = rankById(id);
  if (!before || !rank) return;
  const name = before.name === before.rankName && rank.name !== before.rankName;
  const color = before.color === colorNumber(before.rankColor) && rank.color !== before.rankColor;
  if (name || color) await matchRole(id, { name, color });
}

async function setMemberRole(member, roleId, add) {
  try {
    if (add) await member.roles.add(roleId, 'MycoBridge rank sync');
    else await member.roles.remove(roleId, 'MycoBridge rank sync');
    return true;
  } catch (err) {
    console.error(`rank sync: could not ${add ? 'add' : 'remove'} a role: ${err.message}`);
    return false;
  }
}

const discordIdOf = (uuid) => Object.entries(links).find(([, l]) => l.uuid === uuid)?.[0] || '';

async function fetchMember(discordId) {
  if (!bridge.guild) return null;
  return bridge.guild.members.fetch({ user: discordId, force: true }).catch(() => null);
}

function setSynced(uuid, id, on) {
  const list = (data.synced[uuid] || []).filter((x) => x !== id);
  if (on) list.push(id);
  if (list.length) data.synced[uuid] = list;
  else delete data.synced[uuid];
}

function setCustom(uuid, id, on) {
  const list = (data.members[uuid] || []).filter((x) => x !== id);
  if (on) list.push(id);
  if (list.length) data.members[uuid] = list;
  else delete data.members[uuid];
}

// ---- giving and taking (from the game) ----
// Gives (add) or takes a custom rank. The Discord role goes first when the member is linked: if Discord refuses, the
// rank isn't changed either. Returns { ok, message }.
async function giveRank(uuid, name, id, add) {
  const rank = rankById(id);
  if (!rank || isBase(id)) return { ok: false, message: 'Wynncraft ranks come from the guild and can\'t be given.' };
  if (hasCustom(uuid, id) === add) {
    return { ok: false, message: add ? `${name} already has ${rank.name}.` : `${name} doesn't have ${rank.name}.` };
  }
  const discordId = discordIdOf(uuid);
  if (rank.role && discordId) {
    const problem = roleProblem(rank.role);
    if (problem) return { ok: false, message: `Couldn't change the Discord role: ${problem}` };
    const member = await fetchMember(discordId);
    if (member && member.roles.cache.has(rank.role) !== add && !(await setMemberRole(member, rank.role, add))) {
      return { ok: false, message: 'Discord refused to change the role, so the rank wasn\'t changed either.' };
    }
    if (member) setSynced(uuid, id, add);
  }
  setCustom(uuid, id, add);
  save();
  return { ok: true, message: add ? `Gave ${name} the ${rank.name} rank.` : `Took the ${rank.name} rank from ${name}.` };
}

// ---- keeping roles in step (every 2 minutes, and after changes) ----
// One linked member: Wynncraft ranks' roles follow the game; custom ranks follow whichever side changed. Returns
// true when a custom rank changed (the member's channels may change with it).
async function syncMember(discordId, uuid) {
  const linked = data.ranks.filter((r) => r.role && !roleProblem(r.role));
  if (!linked.length || !guildRoster().ids.has(uuid)) return false;
  const member = await fetchMember(discordId);
  if (!member) return false;
  const wynn = wynnRank(uuid);
  let changed = false;
  for (const r of linked) {
    const hasRole = member.roles.cache.has(r.role);
    if (isBase(r.id)) {
      if (wynn && hasRole !== (wynn === r.id)) await setMemberRole(member, r.role, wynn === r.id);
      continue;
    }
    const hasRank = hasCustom(uuid, r.id);
    const wasSynced = Boolean(data.synced[uuid]?.includes(r.id));
    if (hasRole === hasRank) {
      setSynced(uuid, r.id, hasRank);
    } else if (hasRole) {
      // The role is there without the rank: given on Discord, unless the rank was taken in game since the last check.
      if (wasSynced) {
        if (await setMemberRole(member, r.role, false)) setSynced(uuid, r.id, false);
      } else {
        setCustom(uuid, r.id, true);
        setSynced(uuid, r.id, true);
        changed = true;
      }
    } else if (wasSynced) {
      // The rank is there without the role: taken away on Discord...
      setCustom(uuid, r.id, false);
      setSynced(uuid, r.id, false);
      changed = true;
    } else if (await setMemberRole(member, r.role, true)) {
      // ...or given in game while the role couldn't be given (or before linking).
      setSynced(uuid, r.id, true);
    }
  }
  return changed;
}

// Every linked guild member. Returns the UUIDs whose custom ranks changed.
async function syncAll() {
  if (!bridge.guild || !rosterFresh() || !data.ranks.some((r) => r.role)) return [];
  const before = JSON.stringify([data.members, data.synced]);
  const changed = [];
  for (const [discordId, link] of Object.entries(links)) {
    if (await syncMember(discordId, link.uuid)) changed.push(link.uuid);
  }
  if (JSON.stringify([data.members, data.synced]) !== before) save();
  return changed;
}

// A member left the guild: their custom ranks go, and the roles the bot looks after come off their Discord account.
async function forgetMember(uuid, discordId) {
  if (discordId) {
    const member = await fetchMember(discordId);
    if (member) {
      for (const r of data.ranks) {
        if (r.role && member.roles.cache.has(r.role) && !roleProblem(r.role)) await setMemberRole(member, r.role, false);
      }
    }
  }
  const had = Boolean(data.members[uuid] || data.synced[uuid] || data.perms[uuid] || data.display[uuid]);
  delete data.members[uuid];
  delete data.synced[uuid];
  delete data.perms[uuid];
  delete data.display[uuid];
  delete data.prefs[uuid];
  if (had) save();
}

// Custom ranks of players who are no longer in the guild (when the member list is fresh). Returns true if any went.
function dropNonMembers(isMember) {
  let changed = false;
  for (const uuid of Object.keys(data.members)) {
    if (!isMember(uuid)) {
      delete data.members[uuid];
      changed = true;
    }
  }
  for (const uuid of Object.keys(data.synced)) {
    if (!isMember(uuid)) {
      delete data.synced[uuid];
      changed = true;
    }
  }
  for (const uuid of Object.keys(data.perms)) {
    if (!isMember(uuid)) {
      delete data.perms[uuid];
      changed = true;
    }
  }
  for (const uuid of Object.keys(data.display)) {
    if (!isMember(uuid)) {
      delete data.display[uuid];
      changed = true;
    }
  }
  for (const uuid of Object.keys(data.prefs)) {
    if (!isMember(uuid)) {
      delete data.prefs[uuid];
      changed = true;
    }
  }
  if (changed) save();
  return changed;
}

// A Discord account was unlinked: the Wynncraft ranks' roles come off (they only mean something while linked), and
// what was in step is forgotten, so linking again merges the two sides.
async function onUnlink(uuid, discordId) {
  const member = await fetchMember(discordId);
  if (member) {
    for (const r of data.ranks) {
      if (isBase(r.id) && r.role && member.roles.cache.has(r.role) && !roleProblem(r.role)) await setMemberRole(member, r.role, false);
    }
  }
  if (data.synced[uuid]) {
    delete data.synced[uuid];
    save();
  }
}

// ---- editing (owner and RANK_EDITORS only; checked by the caller) ----
// Each returns an error message, or '' when it worked.
function createRank(name, color) {
  const clean = cleanText(name, 24);
  if (!clean) return 'A rank needs a name.';
  if (findRank(clean)) return `There already is a rank called ${clean}.`;
  if (customIds().length >= MAX_CUSTOM) return `There can be ${MAX_CUSTOM} custom ranks at most.`;
  let id;
  do id = `c${crypto.randomBytes(4).toString('hex')}`; while (rankById(id));
  data.ranks.push({ id, name: clean, color: colorOf(color, '#FFFFFF'), role: '', give: [], top: false, effect: 'solid', color2: '#FFFFFF', glow: false, kind: 'badge', desc: '' });
  save();
  return '';
}

function updateRank(id, changes) {
  const rank = rankById(id);
  if (!rank) return 'That rank no longer exists.';
  if (changes.name !== undefined) {
    const clean = cleanText(changes.name, 24);
    if (!clean) return 'A rank needs a name.';
    const other = findRank(clean);
    if (other && other.id !== id) return `There already is a rank called ${clean}.`;
    rank.name = clean;
  }
  if (changes.color !== undefined) {
    if (!COLOR_RE.test(String(changes.color))) return 'That isn\'t a colour.';
    rank.color = String(changes.color).toUpperCase();
  }
  if (changes.role !== undefined) {
    const role = roleOf(changes.role);
    if (role) {
      const problem = roleProblem(role);
      if (problem) return problem;
      const owner = data.ranks.find((r) => r.role === role && r.id !== id);
      if (owner) return `That role is already linked to ${owner.name}.`;
    }
    rank.role = role;
  }
  if (changes.top !== undefined) rank.top = changes.top === true;
  if (changes.effect !== undefined) {
    if (!EFFECTS.includes(changes.effect)) return 'Unknown colour effect.';
    rank.effect = changes.effect;
  }
  if (changes.color2 !== undefined) {
    if (!COLOR_RE.test(String(changes.color2))) return 'That isn\'t a colour.';
    rank.color2 = String(changes.color2).toUpperCase();
  }
  if (changes.glow !== undefined) rank.glow = changes.glow === true;
  if (changes.desc !== undefined) rank.desc = cleanText(changes.desc, DESC_MAX);
  if (changes.kind !== undefined) {
    if (!KINDS.includes(changes.kind)) return 'A rank is either a rank or a badge.';
    if (isBase(id) && changes.kind !== 'rank') return 'The Wynncraft ranks are always ranks.';
    rank.kind = changes.kind;
  }
  if (changes.give !== undefined) {
    const custom = new Set(customIds());
    rank.give = strings(changes.give).filter((g) => custom.has(g));
  }
  save();
  return '';
}

// Puts a Wynncraft rank's look back as it came: its Wynncraft name and colour, solid, no glow. Its Discord role, what
// it may give and Colour on top stay as they are.
function resetRank(id) {
  const base = BASE.find(([b]) => b === id);
  if (!base) return 'Only the Wynncraft ranks have a default.';
  const rank = rankById(id);
  if (!rank) return 'That rank no longer exists.';
  const [, name, color] = base;
  const other = findRank(name);
  if (other && other.id !== id) return `A guild rank is called ${name}: rename it first.`;
  Object.assign(rank, { name, color, effect: 'solid', color2: '#FFFFFF', glow: false });
  save();
  return '';
}

function deleteRank(id) {
  if (isBase(id)) return 'Wynncraft ranks can\'t be deleted.';
  if (!rankById(id)) return 'That rank no longer exists.';
  data.ranks = data.ranks.filter((r) => r.id !== id);
  for (const uuid of Object.keys(data.display)) if (data.display[uuid] === id) delete data.display[uuid];
  for (const r of data.ranks) r.give = r.give.filter((g) => g !== id);
  for (const uuid of Object.keys(data.members)) setCustom(uuid, id, false);
  for (const uuid of Object.keys(data.synced)) setSynced(uuid, id, false);
  save();
  return '';
}

// Custom ranks move up and down among themselves; the Wynncraft ones stay on top in their own order.
function moveRank(id, dir) {
  if (isBase(id)) return 'Wynncraft ranks keep their order.';
  const at = data.ranks.findIndex((r) => r.id === id);
  const to = at + (dir < 0 ? -1 : 1);
  if (at < 0) return 'That rank no longer exists.';
  if (to < BASE.length || to >= data.ranks.length) return '';
  [data.ranks[at], data.ranks[to]] = [data.ranks[to], data.ranks[at]];
  save();
  return '';
}

module.exports = {
  COLOR_RE, EFFECTS, isBase, rankById, findRank, wynnRank, ranksOf, isEditor, can, permsOf, setPerm, permList, guildRanks, givableBy, infoFor,
  displayOf, setDisplay, guildDisplay, prefsOf, setPrefs, shownRanksOf,
  adminRanks, discordRoles,
  giveRank, syncMember, syncAll, forgetMember, dropNonMembers, onUnlink, discordIdOf,
  createRank, updateRank, resetRank, deleteRank, moveRank, createRoleFor, roleLook, matchRole, followRank,
};
