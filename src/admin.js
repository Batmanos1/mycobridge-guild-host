'use strict';

// The mod's side of ranks and channel settings: /md rank (give, take, look someone up), the owner's editor (ranks
// and channels), and keeping every connected mod's rank info and channel list up to date. A mod is only sent its list
// again when it really changed for that player.
const { BRIDGE_CHANNEL_ID } = require('./config');
const { clients, broadcast, badgeOf, announceBadge, setBadgeHidden } = require('./clients');
const badgeCheck = require('./badge-check');
const channels = require('./channels');
const channelConfig = require('./channel-config');
const ranks = require('./ranks');
const { guildRoster } = require('./guild');
const { links, linkedByUuid, saveLinks } = require('./store');
const { cleanText, limited, sendIfOpen } = require('./util');

// ---- keeping mods up to date ----
const channelsMessage = (ws) => JSON.stringify({ type: 'channels', channels: channels.channelsFor(ws), bridge: BRIDGE_CHANNEL_ID });

// What was last sent, so the 2 minute check and later changes only send what is new. Called by the login too.
function markSent(ws, list) {
  ws.sentChannels = JSON.stringify({ type: 'channels', channels: list, bridge: BRIDGE_CHANNEL_ID });
}

// Sends one mod its channel list and its rank info, each only if it changed.
function refresh(ws) {
  if (!ws.authed || ws.readyState !== 1) return;
  const list = channelsMessage(ws);
  if (list !== ws.sentChannels) {
    ws.sentChannels = list;
    ws.send(list);
  }
  // Only mods that know about ranks are sent them.
  if (ws.ranks) {
    const info = JSON.stringify({ type: 'ranks', ...ranks.infoFor(ws.uuid, ws.name) });
    if (info !== ws.sentRanks) {
      ws.sentRanks = info;
      ws.send(info);
    }
  }
}

function refreshAll() {
  for (const c of clients) refresh(c);
  announceProfiles();
  announceGuildRanks();
}

function refreshPlayer(uuid) {
  for (const c of clients) if (c.uuid === uuid) refresh(c);
  announceProfiles([uuid]);
  announceGuildRanks();
}

// ---- what every mod shows in a player's badge box: the theme they use and their ranks ----
// uuid -> the profile last sent to everyone, so only changes go out.
const lastProfiles = new Map();

// The theme comes from the player's most recent game (like the badge).
function profileOf(uuid) {
  let theme = null;
  for (const c of clients) if (c.uuid === uuid && c.authed && c.theme) theme = c.theme;
  const p = ranks.prefsOf(uuid);
  return {
    theme: p.hideTheme ? '' : theme?.name || '', preset: !p.hideTheme && Boolean(theme?.preset), ranks: ranks.shownRanksOf(uuid),
  };
}

const onlineUuids = () => [...new Set([...clients].filter((c) => c.authed && c.uuid).map((c) => c.uuid))];
const toRankMods = (c) => c.authed && c.ranks;

// A profile as an older mod (before 1.0.8) gets it: those show a custom theme's name, so it is only passed on when
// the theme's badge is checked (in the catalogue); otherwise just "Custom theme". Newer mods decide themselves.
function forOldMods(uuid, profile) {
  if (!profile.theme || profile.preset) return profile;
  const badge = badgeOf(uuid);
  return badge && badgeCheck.isApproved(badge.px) ? profile : { ...profile, theme: 'Custom theme' };
}

// Everyone's profile, for a mod that just logged in.
function sendProfiles(ws) {
  if (!ws.ranks) return;
  const set = {};
  for (const uuid of onlineUuids()) set[uuid] = ws.checksBadges ? profileOf(uuid) : forOldMods(uuid, profileOf(uuid));
  sendIfOpen(ws, { type: 'profiles', set });
}

// Tells every mod about the profiles (of these players, or everyone online) that changed.
function announceProfiles(uuids = onlineUuids()) {
  const set = {};
  for (const uuid of uuids) {
    const profile = profileOf(uuid);
    const key = JSON.stringify(profile);
    if (lastProfiles.get(uuid) === key) continue;
    lastProfiles.set(uuid, key);
    set[uuid] = profile;
  }
  if (!Object.keys(set).length) return;
  const old = {};
  for (const [uuid, p] of Object.entries(set)) old[uuid] = forOldMods(uuid, p);
  const forNew = JSON.stringify({ type: 'profiles', set });
  const forOld = JSON.stringify({ type: 'profiles', set: old });
  for (const c of clients) if (c.readyState === 1 && toRankMods(c)) c.send(c.checksBadges ? forNew : forOld);
}

// The theme a player's game says it uses (sent with its badge).
function setTheme(ws, data) {
  ws.theme = { name: cleanText(data.themeName, 24), preset: data.preset === true };
  announceProfiles([ws.uuid]);
}

// The player's last game left: their profile is sent fresh if they come back.
const forgetProfile = (uuid) => lastProfiles.delete(uuid);

// ---- linked players: their badge shows next to their name in the mod's windows, online or not ----
// uuid -> what was last sent about that player, so only changes go out.
const lastLinked = new Map();

// A linked player's Minecraft name and badge: the one their game shows now, else the last one it sent.
function linkedOf(link) {
  return { name: link.name, badge: badgeOf(link.uuid) ?? link.badge ?? null };
}

function linkedNow() {
  const out = new Map();
  for (const link of Object.values(links)) out.set(link.uuid, linkedOf(link));
  return out;
}

// checks: the mod checks badges itself (1.0.8 on); older mods only get allowed badges (badge-check.js).
const linkedMessage = (entries, remove, all, checks) => {
  const names = {};
  const badges = {};
  for (const [uuid, l] of entries) {
    names[uuid] = l.name;
    const b = badgeCheck.badgeFor(checks, l.badge);
    if (b) badges[uuid] = b;
  }
  return { type: 'linked', all, names, badges, remove };
};

// Every linked player, for a mod that just logged in.
function sendLinked(ws) {
  if (!ws.ranks) return;
  sendIfOpen(ws, linkedMessage(linkedNow(), [], true, Boolean(ws.checksBadges)));
}

// Tells every mod about linked players who changed (linked, unlinked, renamed or a new badge).
function announceLinked() {
  const now = linkedNow();
  const set = [];
  for (const [uuid, l] of now) {
    const key = JSON.stringify(l);
    if (lastLinked.get(uuid) === key) continue;
    lastLinked.set(uuid, key);
    set.push([uuid, l]);
  }
  const remove = [...lastLinked.keys()].filter((uuid) => !now.has(uuid));
  remove.forEach((uuid) => lastLinked.delete(uuid));
  if (!set.length && !remove.length) return;
  const forNew = JSON.stringify(linkedMessage(set, remove, false, true));
  const forOld = JSON.stringify(linkedMessage(set, remove, false, false));
  for (const c of clients) if (c.readyState === 1 && toRankMods(c)) c.send(c.checksBadges ? forNew : forOld);
  // The Members tab shows who is linked.
  membersChanged();
}

// A player's game sent its badge: a linked player's is kept, so it still shows while they're offline.
function rememberBadge(ws) {
  const linked = linkedByUuid(ws.uuid);
  if (!linked) return;
  const now = badgeOf(ws.uuid);
  if (now && JSON.stringify(now) !== JSON.stringify(linked[1].badge ?? null)) {
    linked[1].badge = now;
    saveLinks();
  } else if (!now && linked[1].badge) {
    delete linked[1].badge;
    saveLinks();
  }
  announceLinked();
}

// Everything the editor shows, to everyone who has it open: what each may manage (the owner also gets the
// permissions list).
function adminData(ws) {
  const out = { type: 'adminData', bridge: BRIDGE_CHANNEL_ID };
  if (canManage(ws, 'ranks')) {
    out.ranks = ranks.adminRanks();
    out.roles = ranks.discordRoles();
  }
  if (canManage(ws, 'channels')) {
    out.folders = channels.adminFolders();
    out.channels = channels.discordChannels();
  }
  if (isEditor(ws)) out.perms = ranks.permList();
  return out;
}

// The owner (and RANK_EDITORS) edit everything; linked members can be let manage the custom ranks or the channels.
const isEditor = (ws) => ranks.isEditor(ws.uuid, ws.name);
const canManage = (ws, perm) => ranks.can(ws.uuid, ws.name, perm);
const managesAny = (ws) => ranks.permsOf(ws.uuid, ws.name).length > 0;

function sendAdmin() {
  for (const c of clients) {
    if (!c.adminOpen || c.readyState !== 1 || !managesAny(c)) continue;
    c.send(JSON.stringify(adminData(c)));
  }
}

// ---- every guild member's ranks, for guild chat (name colours and the rank pill's hover box) ----
let lastGuildRanks = '';
const guildRanksMessage = () => JSON.stringify({ type: 'guildRanks', members: ranks.guildRanks(), display: ranks.guildDisplay() });

function sendGuildRanks(ws) {
  if (ws.ranks && ws.readyState === 1) ws.send(guildRanksMessage());
}

function announceGuildRanks() {
  const message = guildRanksMessage();
  if (message === lastGuildRanks) return;
  lastGuildRanks = message;
  for (const c of clients) if (c.authed && c.ranks && c.readyState === 1) c.send(message);
}

// ---- /md rank ----
const rankReply = (ws, ok, message) => sendIfOpen(ws, { type: 'rankResult', ok, message });

// A guild member by name (any case), or null.
const memberByName = (name) => guildRoster().byName.get(String(name ?? '').trim().toLowerCase()) || null;

async function onRankGive(ws, data) {
  if (limited(`rank:${ws.uuid}`, 20, 60000)) return rankReply(ws, false, 'Slow down a little.');
  const add = data.add !== false;
  const target = memberByName(data.player);
  if (!target) return rankReply(ws, false, `${cleanText(data.player, 16) || 'That player'} isn't in the guild.`);
  const rank = ranks.findRank(data.rank);
  if (!rank) return rankReply(ws, false, `There is no rank called ${cleanText(data.rank, 24)}.`);
  if (ranks.isBase(rank.id)) return rankReply(ws, false, `${rank.name} is a Wynncraft rank: it comes from the guild and can't be given here.`);
  if (!ranks.givableBy(ws.uuid, ws.name).includes(rank.id)) {
    return rankReply(ws, false, `Your rank can't ${add ? 'give' : 'take'} ${rank.name}.`);
  }
  const result = await ranks.giveRank(target.uuid, target.name, rank.id, add);
  rankReply(ws, result.ok, result.message);
  if (!result.ok) return;
  console.log(`ranks: ${ws.name} ${add ? 'gave' : 'took'} ${rank.name} ${add ? 'to' : 'from'} ${target.name}`);
  require('./logs').post('staff', `🎖️ **${ws.name}** ${add ? 'gave' : 'took'} the **${rank.name}** rank ${add ? 'to' : 'from'} **${target.name}**`);
  // The player hears about it, if they're on.
  if (target.uuid !== ws.uuid) {
    for (const c of clients) {
      if (c.uuid === target.uuid && c.ranks) {
        rankReply(c, true, add ? `${ws.name} gave you the ${rank.name} rank.` : `${ws.name} took the ${rank.name} rank from you.`);
      }
    }
  }
  refreshPlayer(target.uuid);
  sendAdmin();
  membersChanged();
}

function onRankWho(ws, data) {
  if (limited(`rankWho:${ws.uuid}`, 30, 60000)) return;
  const target = memberByName(data.player);
  sendIfOpen(ws, {
    type: 'rankWho',
    player: target?.name || cleanText(data.player, 16),
    found: Boolean(target),
    ranks: target ? [...ranks.ranksOf(target.uuid)] : [],
  });
}

// Every guild member with their ranks, for players who can give ranks (the Members tab), highest Wynncraft rank first.
const WYNN_ORDER = ['owner', 'chief', 'strategist', 'captain', 'recruiter', 'recruit'];
function onRankMembers(ws) {
  if (limited(`rankMembers:${ws.uuid}`, 20, 60000)) return;
  if (!ranks.isEditor(ws.uuid, ws.name) && !ranks.givableBy(ws.uuid, ws.name).length) return;
  // Sent again after every rank change while the window is open.
  ws.membersOpen = true;
  sendMembers(ws);
}

function sendMembers(ws) {
  const roster = guildRoster();
  const members = [...roster.byName.values()]
    .map(({ uuid, name }) => ({ name, wynn: roster.rankOf.get(uuid) || '', ranks: [...ranks.ranksOf(uuid)], linked: Boolean(linkedByUuid(uuid)) }))
    .sort((a, b) => WYNN_ORDER.indexOf(a.wynn) - WYNN_ORDER.indexOf(b.wynn) || a.name.localeCompare(b.name))
    .map(({ name, ranks: r, linked }) => ({ name, ranks: r, linked }));
  sendIfOpen(ws, { type: 'rankMembers', members });
}

// Everyone with the Members tab open gets the list again.
function membersChanged() {
  for (const c of clients) if (c.membersOpen && c.readyState === 1) sendMembers(c);
}

// ---- the editor (owner and RANK_EDITORS) ----
const adminReply = (ws, ok, message) => sendIfOpen(ws, { type: 'adminResult', ok, message });

function onAdminData(ws) {
  if (!managesAny(ws) || limited(`admin:${ws.uuid}`, 30, 60000)) return;
  ws.adminOpen = true;
  sendIfOpen(ws, adminData(ws));
}

// A member picks the rank whose colour they show (or 'auto', or 'none').
function onDisplayRank(ws, data) {
  if (!ws.uuid) return rankReply(ws, false, 'Not logged in.');
  if (limited(`rank:${ws.uuid}`, 20, 60000)) return rankReply(ws, false, 'Slow down a little.');
  if (!guildRoster().byName.get(String(ws.name ?? '').toLowerCase())) return rankReply(ws, false, 'You aren\'t in the guild.');
  const error = ranks.setDisplay(ws.uuid, data.rank);
  if (error) return rankReply(ws, false, error);
  const d = ranks.displayOf(ws.uuid);
  const shown = d === 'none' ? 'no rank colour' : d ? ranks.rankById(d).name : 'your highest rank with a colour (automatic)';
  rankReply(ws, true, `You now show ${shown}.`);
  announceGuildRanks();
}

// The player's own choices from the Profile page: which badges show and in what order, and what stays private.
function onProfilePrefs(ws, data) {
  if (!ws.uuid || limited(`prefs:${ws.uuid}`, 30, 60000)) return;
  ranks.setPrefs(ws.uuid, data);
  refresh(ws);
  announceGuildRanks();
  announceProfiles([ws.uuid]);
  if (setBadgeHidden(ws.uuid, ranks.prefsOf(ws.uuid).hideBadge)) {
    announceBadge(ws.uuid);
    rememberBadge(ws);
  }
}

async function onRankEdit(ws, data) {
  if (!canManage(ws, 'ranks')) return adminReply(ws, false, 'You may not edit ranks.');
  if (limited(`adminEdit:${ws.uuid}`, 40, 60000)) return adminReply(ws, false, 'Slow down a little.');
  const id = String(data.id ?? '');
  // The Wynncraft ranks (their colour, role, what they may give...) are the owner's alone.
  if (ranks.isBase(id) && !isEditor(ws)) return adminReply(ws, false, 'Only the guild owner can change the Wynncraft ranks.');
  let error;
  switch (data.op) {
    case 'create':
      error = ranks.createRank(data.name, data.color);
      break;
    case 'update': {
      const changes = {};
      for (const key of ['name', 'color', 'role', 'give', 'top', 'effect', 'color2', 'glow', 'kind', 'desc']) if (data[key] !== undefined) changes[key] = data[key];
      const before = ranks.roleLook(id);
      error = ranks.updateRank(id, changes);
      // A renamed or recoloured rank takes its Discord role along (when the role looked like the rank).
      if (!error && changes.role === undefined && (changes.name !== undefined || changes.color !== undefined)) {
        await ranks.followRank(id, before);
      }
      break;
    }
    case 'reset': {
      // A Wynncraft rank back to its own name and colour (its Discord role follows, as after a rename).
      const before = ranks.roleLook(id);
      error = ranks.resetRank(id);
      if (!error) await ranks.followRank(id, before);
      break;
    }
    case 'matchRole': {
      error = await ranks.matchRole(id);
      break;
    }
    case 'delete':
      error = ranks.deleteRank(id);
      if (!error) {
        channelConfig.dropRank(id);
        await channels.rebuildChannels();
      }
      break;
    case 'move':
      error = ranks.moveRank(id, Number(data.dir));
      break;
    case 'createRole':
      error = await ranks.createRoleFor(id);
      break;
    default:
      error = 'Unknown change.';
  }
  if (error) return adminReply(ws, false, error);
  console.log(`ranks: ${ws.name} edited the ranks (${data.op})`);
  require('./logs').post('staff', `🛠️ **${ws.name}** edited the ranks (${data.op})`);
  // A newly linked role is put in step at once.
  if ((data.op === 'update' && data.role !== undefined) || data.op === 'createRole') await ranks.syncAll();
  adminReply(ws, true, '');
  refreshAll();
  sendAdmin();
  membersChanged();
  announceLinked();
}

async function onChannelEdit(ws, data) {
  if (!canManage(ws, 'channels')) return adminReply(ws, false, 'You may not edit channels.');
  if (limited(`adminEdit:${ws.uuid}`, 40, 60000)) return adminReply(ws, false, 'Slow down a little.');
  const error = channelConfig.edit(String(data.op ?? ''), data, (id) => id === BRIDGE_CHANNEL_ID);
  if (error) return adminReply(ws, false, error);
  console.log(`channels: ${ws.name} edited the channels (${data.op})`);
  require('./logs').post('staff', `🛠️ **${ws.name}** edited the channels (${data.op})`);
  await channels.rebuildChannels();
  adminReply(ws, true, '');
  refreshAll();
  sendAdmin();
  membersChanged();
}

// The owner gives or takes a permission from a linked member.
function onPermEdit(ws, data) {
  if (!isEditor(ws)) return adminReply(ws, false, 'Only the guild owner can change permissions.');
  if (limited(`adminEdit:${ws.uuid}`, 40, 60000)) return adminReply(ws, false, 'Slow down a little.');
  const uuid = String(data.uuid ?? '');
  const who = ranks.permList().find((p) => p.uuid === uuid);
  if (!who) return adminReply(ws, false, 'That member isn\'t linked to Discord, or left the guild.');
  if (who.owner) return adminReply(ws, false, `${who.name} can already do everything.`);
  const error = ranks.setPerm(uuid, String(data.perm ?? ''), data.on === true);
  if (error) return adminReply(ws, false, error);
  console.log(`ranks: ${ws.name} ${data.on === true ? 'gave' : 'took'} the ${data.perm} permission ${data.on === true ? 'to' : 'from'} ${who.name}`);
  require('./logs').post('staff', `🔑 **${ws.name}** ${data.on === true ? 'gave' : 'took'} the **${data.perm}** permission ${data.on === true ? 'to' : 'from'} **${who.name}**`);
  adminReply(ws, true, '');
  refreshPlayer(uuid);
  sendAdmin();
}

// ---- every 2 minutes, after the member list was loaded ----
// Roles are put in step, then every mod gets what changed for it (ranks given on Discord, ranks of the guild changed
// in Wynncraft, and the channels that follow from them).
async function periodic() {
  try {
    await ranks.syncAll();
  } catch (err) {
    console.error('rank sync failed:', err.message);
  }
  refreshAll();
  sendAdmin();
  membersChanged();
}

module.exports = {
  markSent, refresh, refreshAll, refreshPlayer, sendAdmin, periodic, sendProfiles, announceProfiles, setTheme, forgetProfile,
  sendLinked, announceLinked, rememberBadge, sendGuildRanks,
  onRankGive, onRankWho, onRankMembers, onAdminData, onRankEdit, onChannelEdit, onPermEdit, onDisplayRank, onProfilePrefs,
};
