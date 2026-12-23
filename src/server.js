'use strict';

// The WebSocket server the mods connect to: login (Mojang + guild check), then the requests a mod can make.
const crypto = require('crypto');
const http = require('http');
const { ChannelFlags } = require('discord.js');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { BOT_VERSION } = require('./version');
const { BRIDGE_CHANNEL_ID, INVITE, PUBLIC_URL, MAX_CLIENTS, MAX_PER_IP, MAX_PER_ACCOUNT } = config;
const { cleanText, cleanBlock, limited, pruneLimits, send, sendIfOpen } = require('./util');
const { discord, bridge } = require('./discord-client');
const { verifyWithMojang, isGuildMember, refreshGuild, guildRoster, rosterFresh } = require('./guild');
const { links, nicks, saveLinks, saveNicks, linkedByUuid } = require('./store');
const channels = require('./channels');
const {
  clients, broadcast, setBadgeHidden, visitors, toVisitors, visitorUuids, visitorNames, visitorOnline, isOnline, connectionsOf, modUsers, modUserNames, modBadges, announceBadge, setBadge,
  relayingUsers, electReporters,
} = require('./clients');
const { knownImages, imageBytes, animatedBytes, sweepImages } = require('./images');
const { historyFor, sweepHistory } = require('./messages');
const { forumListing, forumChanged, sweepForums } = require('./forums');
const { postAs } = require('./webhooks');
const { cleanPending, takePending, setRole, roleName, linkReply } = require('./linking');
const { handleGuildLine } = require('./guild-relay');
const catalogue = require('./catalogue');
const directory = require('./directory');
const support = require('./support');
const globalBadges = require('./global-badges');
const admin = require('./admin');
const ranks = require('./ranks');
const tunnelHub = require('./tunnel-hub');
const tunnelLink = require('./tunnel-link');
const gameLogs = require('./game-logs');
const logs = require('./logs');
const siteApi = require('./site-api');

// The address players connect to: PUBLIC_URL, or this bot's address through Sporax (tunnel-link.js).
const ownAddress = () => PUBLIC_URL || tunnelLink.address();

// ---- abuse limits: per IP, and a 10 minute block after repeated failed logins ----
const failures = new Map();
const ipCounts = new Map();
let nextClientId = 1;

function clientIp(req) {
  const remote = req.socket.remoteAddress || '';
  const loopback = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote);
  if (loopback) {
    const forwarded =
      req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return remote;
}

function isBlocked(ip) {
  const f = failures.get(ip);
  return Boolean(f && f.until > Date.now());
}

function recordFailure(ip) {
  const now = Date.now();
  const f = failures.get(ip) || { count: 0, first: now, until: 0 };
  if (now - f.first > 10 * 60 * 1000) {
    f.count = 0;
    f.first = now;
  }
  f.count += 1;
  if (f.count >= 5) f.until = now + 10 * 60 * 1000;
  failures.set(ip, f);
}

function pruneFailures(now) {
  for (const [ip, f] of failures) if (f.until < now && now - f.first > 10 * 60 * 1000) failures.delete(ip);
}

function releaseIp(ip) {
  const left = (ipCounts.get(ip) || 1) - 1;
  if (left <= 0) ipCounts.delete(ip);
  else ipCounts.set(ip, left);
}

// ---- login ----
function reject(ws) {
  recordFailure(ws.ip);
  sendIfOpen(ws, { type: 'denied' });
  ws.close();
}

const hasFeature = (data, name) => Array.isArray(data.features) && data.features.includes(name);

async function authenticate(ws, data, nonce) {
  if (data.type !== 'auth' || ws.authing) return;
  ws.authing = true;

  const name = String(data.name || '');
  if (!/^\w{3,16}$/.test(name)) return reject(ws);

  const serverId = crypto.createHash('sha1').update(`${nonce}|${ownAddress()}`).digest('hex');
  const profile = await verifyWithMojang(name, serverId);
  if (!profile) return reject(ws);
  if (!(await isGuildMember(profile.id))) {
    // Not in the guild: a mod that can be a visitor gets the theme catalogue only; older mods are turned away. A
    // guild's own bot has no catalogue (it lives on Sporax), so it lets in members only.
    if (!hasFeature(data, 'visitor') || !catalogue.enabled()) return reject(ws);
    if (ws.readyState !== 1) return;
    return admitVisitor(ws, profile);
  }
  if (ws.readyState !== 1) return;

  if (connectionsOf(profile.id).length >= MAX_PER_ACCOUNT) return ws.close();

  if (!channels.channelsInfo().length) await channels.rebuildChannels();
  ws.authed = true;
  ws.uuid = profile.id;
  ws.name = profile.name;
  // Their choice on the Profile page: the normal mushroom instead of their theme's badge.
  setBadgeHidden(profile.id, ranks.prefsOf(profile.id).hideBadge);
  const linked = linkedByUuid(profile.id);
  if (linked && linked[1].name !== profile.name) {
    links[linked[0]].name = profile.name;
    saveLinks();
  }
  // Mods that understand forum channels say so; older ones are never sent forums or their posts.
  ws.forums = hasFeature(data, 'forum');
  // Mods that show threads (a card under the message, opened like a forum post) say so; older ones never get them.
  ws.threads = hasFeature(data, 'thread');
  // Mods that can take a message for the window only (never echoed to game chat) say so.
  ws.quiet = hasFeature(data, 'quiet');
  // Mods that can receive themes other players send say so.
  ws.themes = hasFeature(data, 'themes');
  // Mods with the theme catalogue (the Themes window's Catalogue tab).
  ws.catalogue = hasFeature(data, 'catalogue');
  // Mods that know about ranks (/md rank and the owner's editor).
  ws.ranks = hasFeature(data, 'ranks');
  // Mods from 1.0.8 on check badges themselves (they also say 'visitor'); older ones are only sent allowed badges.
  ws.checksBadges = hasFeature(data, 'visitor');
  // Is this account already connected (a second game, say)? Then the others already know it uses the mod.
  const alreadyOnline = isOnline(profile.id);
  clients.add(ws);
  // guild = the server ID, so the mod can build "Open in Discord" links.
  // users = who is using the mod right now (UUIDs), names = their Minecraft names, for the mushroom on their
  // nametags and in chat.
  // Only the channels this player's ranks can see.
  const list = channels.channelsFor(ws);
  admin.markSent(ws, list);
  send(ws, {
    type: 'ready', channels: list, bridge: BRIDGE_CHANNEL_ID, invite: INVITE, guild: bridge.guild?.id ?? '',
    users: modUsers(), names: modUserNames(), relaying: relayingUsers(), badges: modBadges(ws), visitors: visitorUuids(),
    visitorNames: visitorNames(),
  });
  // The player's ranks and what they may give, and everyone's theme and ranks for the badge boxes.
  admin.refresh(ws);
  admin.sendProfiles(ws);
  admin.announceProfiles([profile.id]);
  // Every linked player's name and badge, for the badges in the mod's windows (a rename is sent to everyone).
  admin.sendLinked(ws);
  // Every guild member's ranks, for guild chat.
  admin.sendGuildRanks(ws);
  admin.announceLinked();
  if (!alreadyOnline) {
    broadcast({ type: 'users', add: [profile.id], names: { [profile.id]: profile.name } }, (c) => c !== ws);
    // Visitors get only who uses the mod (no names), for the mushroom and badges.
    toVisitors({ type: 'users', add: [profile.id] });
  }
  // The mod starts out reporting; it is told it isn't until it is picked (on its next presence update), so only the
  // picked players relay and the green mushroom shows who really is.
  send(ws, { type: 'relay', report: false });
  electReporters();
  globalBadges.sendTo(ws);
  directory.sendPillsAll();
  // The guild's owner and chiefs are reminded to open the Guild Log, so what happened while nobody with MycoBridge was
  // online gets logged too (newer mods show it once a session; older ones ignore it).
  const wynnRank = guildRoster().rankOf.get(profile.id);
  if ((wynnRank === 'owner' || wynnRank === 'chief') && logs.hasLog('bank')) send(ws, { type: 'guildLogSync', last: gameLogs.lastImport() });
  console.log(`member connected (${clients.size} online)`);
}

// ---- what a logged-in mod can ask for ----
// "can't read" warnings are logged once per channel.
const accessWarned = new Set();
function warnNoAccess(channel, message) {
  if (accessWarned.has(channel)) return;
  accessWarned.add(channel);
  console.error(message);
  logs.post('bot', `⚠️ ${message.replace(/^[a-z]+: /, '')}`);
}

// A message the mod typed in a channel or forum post.
async function onSay(ws, data) {
  const channel = String(data.channel);
  const text = cleanText(data.message, 1900);
  if (!text || limited(`say:${ws.uuid}`, 6, 5000)) return;
  const target = await channels.targetFor(ws, channel);
  if (!target) return;
  if (!channels.canSend(ws, target.parent)) return linkReply(ws, false, 'You can\'t send messages in that channel.');
  if (!target.thread) return postAs(channel, ws.name, text, 'chat', ws.uuid);
  const what = channels.forumOf(target.thread) ? 'post' : 'thread';
  if (target.thread.locked) return linkReply(ws, false, `That ${what} is locked.`);
  try {
    await postAs(target.parent, ws.name, text, 'chat', ws.uuid, { threadId: channel });
  } catch {
    // A closed (archived) post has to be reopened before anyone can reply in it.
    try {
      await target.thread.setArchived(false);
      await postAs(target.parent, ws.name, text, 'chat', ws.uuid, { threadId: channel });
    } catch (err) {
      console.error(`${what} reply failed in ${channel}: ${err.message}`);
      linkReply(ws, false, `Couldn't reply in that ${what}.`);
    }
  }
}

// A forum's list of posts.
async function onForum(ws, data) {
  const channel = String(data.channel);
  if (!ws.forums || !channels.isForum(channel) || !channels.canSee(ws, channel) || limited(`forum:${ws.uuid}`, 20, 60000)) return;
  try {
    send(ws, { type: 'forum', channel, ...(await forumListing(channel)) });
  } catch (err) {
    warnNoAccess(channel, `forum: can't read forum ${channel}: ${err.message}. The bot needs View Channel and Read Message History there.`);
    send(ws, { type: 'forum', channel, tags: [], posts: [], error: 'access' });
  }
}

// A new forum post from the mod: a title, the first message and (optionally) tags.
async function onPost(ws, data) {
  const channel = String(data.channel);
  const title = cleanText(data.title, 100);
  // The first message may have several lines (the mod's message box allows them), so line breaks are kept.
  const text = cleanBlock(data.message, 1900);
  const reply = (ok, message, thread = '') => sendIfOpen(ws, { type: 'postResult', ok, message, channel, thread });
  if (!ws.forums || !channels.isForum(channel) || !channels.canSee(ws, channel)) return;
  if (!channels.canSend(ws, channel)) return reply(false, 'You can\'t post in that forum.');
  if (!title || !text) return reply(false, 'A post needs a title and a message.');
  if (limited(`post:${ws.uuid}`, 3, 5 * 60 * 1000)) return reply(false, 'You can only start 3 posts every 5 minutes.');
  try {
    const forum = await discord.channels.fetch(channel);
    const allowed = new Set((forum.availableTags || []).filter((t) => !t.moderated).map((t) => t.id));
    const tags = [...new Set(Array.isArray(data.tags) ? data.tags.map(String) : [])].filter((id) => allowed.has(id)).slice(0, 5);
    if (forum.flags?.has(ChannelFlags.RequireTag) && !tags.length) return reply(false, 'This forum needs at least one tag.');
    const sent = await postAs(channel, ws.name, text, 'chat', ws.uuid, { threadName: title, appliedTags: tags });
    forumChanged(channel);
    reply(true, 'Post created.', sent.channelId ?? sent.channel_id ?? '');
  } catch (err) {
    console.error(`forum post failed in ${channel}: ${err.message}`);
    reply(false, 'Couldn\'t create the post.');
  }
}

// A channel's (or forum post's) recent messages.
async function onHistory(ws, data) {
  const channel = String(data.channel);
  if (limited(`history:${ws.uuid}`, 60, 60000) || !(await channels.targetFor(ws, channel))) return;
  try {
    send(ws, { type: 'history', channel, messages: await historyFor(channel) });
  } catch (err) {
    warnNoAccess(channel, `history: can't read channel ${channel}: ${err.message}. The bot needs View Channel and Read Message History there.`);
    send(ws, { type: 'history', channel, messages: [], error: 'access' });
  }
}

// One picture of a message, by its number: a still preview, the large copy, or the animated GIF.
async function onImage(ws, data) {
  const channel = String(data.channel);
  const id = String(data.id);
  const index = Number(data.index);
  const large = data.large === true;
  const reply = (extra) => send(ws, { type: 'image', id, index, ...(large ? { large: true } : {}), ...extra });
  const known = knownImages(id);
  const url = known && known.channel === channel && (await channels.targetFor(ws, channel)) ? known.urls[index] : undefined;
  if (!url || limited(`image:${ws.uuid}`, 40, 60000)) return reply({ error: true });
  const anim = data.animated === true ? known.anims?.[index] : null;
  if (anim) {
    try {
      return reply({ data: (await animatedBytes(anim)).toString('base64') });
    } catch {
      // no usable GIF: fall back to the still preview below
    }
  }
  try {
    reply({ data: (await imageBytes(url, large)).toString('base64') });
  } catch {
    reply({ error: true });
  }
}

// The badge of the theme this player uses.
function onBadge(ws, data) {
  if (limited(`badge:${ws.uuid}`, 10, 60000)) return;
  setBadge(ws, data);
  // A badge not known from the catalogue yet: its themes are read (once each), and it shows if one has it.
  if (ws.badge && !ws.badge.ok) catalogue.scanBadges();
  // Nothing about a visitor is kept, and the guild's profiles are for members only.
  if (ws.visitor) return;
  admin.rememberBadge(ws);
  // Newer mods send the theme's name with it, for the badge box.
  if (data.themeName !== undefined) admin.setTheme(ws, data);
}

// A nickname the player uses in guild chat (/dc nick), so their relayed lines get the right name and head.
function onNick(ws, data) {
  const reply = (ok, message) => (data.auto ? undefined : linkReply(ws, ok, message));
  if (limited(`nick:${ws.uuid}`, 5, 60000)) return reply(false, 'Too many attempts, wait a minute.');
  const nick = cleanText(data.nick, 32);
  for (const [k, u] of Object.entries(nicks)) if (u === ws.uuid) delete nicks[k];
  if (!nick) {
    saveNicks();
    return reply(true, 'Nickname removed.');
  }
  const key = nick.toLowerCase();
  const guild = guildRoster();
  const taken = nicks[key] && nicks[key] !== ws.uuid && guild.ids.has(nicks[key]);
  if (!/^[\w\- ]{1,32}$/.test(nick) || taken || (guild.names.has(key) && key !== ws.name.toLowerCase())) {
    saveNicks();
    return reply(false, 'That nickname can\'t be used.');
  }
  nicks[key] = ws.uuid;
  saveNicks();
  reply(true, `Nickname set to ${nick}.`);
}

// /dc link <code>: finishes a /link started in Discord.
async function onLink(ws, data) {
  if (limited(`link:${ws.uuid}`, 5, 60000)) return linkReply(ws, false, 'Too many attempts, wait a minute.');
  const pending = takePending(String(data.code || '').trim().toUpperCase());
  if (!pending) return linkReply(ws, false, 'That code is invalid or expired.');
  const old = linkedByUuid(ws.uuid);
  if (old) {
    delete links[old[0]];
    await setRole(old[0], false);
    await ranks.onUnlink(ws.uuid, old[0]);
  }
  links[pending.discordId] = { uuid: ws.uuid, name: ws.name };
  saveLinks();
  logs.post('member', `🔗 <@${pending.discordId}> linked their Minecraft account **${ws.name}**`);
  await setRole(pending.discordId, true);
  linkReply(ws, true, 'Linked to your Discord account.');
  admin.rememberBadge(ws);
  // Ranks and their Discord roles are put in step for the newly linked account.
  ranks.syncMember(pending.discordId, ws.uuid)
    .then(() => admin.refreshPlayer(ws.uuid))
    .catch((err) => console.error('rank sync failed:', err.message));
  const role = roleName();
  pending.interaction
    ?.editReply(`Linked to Minecraft account **${ws.name}**.${role ? ` You now have the **${role}** role.` : ''}`)
    .catch(() => {});
}

// ---- themes sent between players ----
// A theme file is too big for one message, so the mod sends it in pieces, in order. Each piece is passed straight
// on to the player it is for (nothing is kept here), and the sender is told when it all went, or why it couldn't.
const THEME_CHUNK = 6000;
const THEME_MAX_CHUNKS = 400;
const transfers = new Map();

function onThemeChunk(ws, data) {
  const id = String(data.id ?? '');
  const index = Number(data.index);
  const total = Number(data.total);
  const chunk = String(data.data ?? '');
  if (!/^[0-9a-f]{1,16}$/.test(id) || !Number.isInteger(index) || !Number.isInteger(total)) return;
  if (total < 1 || total > THEME_MAX_CHUNKS || index < 0 || index >= total) return;
  if (chunk.length > THEME_CHUNK || !/^[A-Za-z0-9+/=]*$/.test(chunk)) return;
  const key = `${ws.id}:${id}`;
  const reply = (ok, message) => sendIfOpen(ws, { type: 'themeResult', id, ok, message });
  let t = transfers.get(key);
  if (index === 0) {
    if (t) return;
    const wanted = String(data.to ?? '');
    if (!/^\w{3,16}$/.test(wanted)) return reply(false, 'That isn\'t a Minecraft name.');
    if (limited(`theme:${ws.uuid}`, 3, 5 * 60 * 1000)) return reply(false, 'You can send 3 themes every 5 minutes.');
    const targets = [...clients].filter((c) => c.authed && c.uuid !== ws.uuid && c.name?.toLowerCase() === wanted.toLowerCase());
    if (!targets.length) return reply(false, `${wanted} isn't using MycoBridge right now.`);
    const able = targets.filter((c) => c.themes);
    if (!able.length) return reply(false, `${targets[0].name}'s MycoBridge is too old to receive themes.`);
    t = { targets: able, total, next: 0, at: Date.now(), name: cleanText(data.name, 24) || 'a theme' };
    transfers.set(key, t);
  }
  if (!t) return;
  if (index !== t.next || total !== t.total) {
    transfers.delete(key);
    return reply(false, 'Sending went wrong, try again.');
  }
  t.next += 1;
  t.at = Date.now();
  const out = JSON.stringify({ type: 'themeChunk', from: ws.name, id: `${ws.id}-${id}`, index, total, name: t.name, data: chunk });
  for (const c of t.targets) if (c.readyState === 1) c.send(out);
  if (t.next === t.total) {
    transfers.delete(key);
    reply(true, `Sent "${t.name}" to ${t.targets[0].name}. They choose whether to add it.`);
  }
}

// Sends that stopped halfway (the game closed, say) are forgotten after two minutes.
function sweepTransfers(now) {
  for (const [key, t] of transfers) if (now - t.at > 2 * 60 * 1000) transfers.delete(key);
}

// A player outside the guild. They may browse, download, like, share and report catalogue themes, and see mod users'
// badges. Nothing about them is kept: they are forgotten when they disconnect.
function admitVisitor(ws, profile) {
  if ([...visitors].filter((c) => c.uuid === profile.id).length >= MAX_PER_ACCOUNT) return ws.close();
  const first = !visitorOnline(profile.id);
  ws.authed = true;
  ws.visitor = true;
  ws.catalogue = true;
  ws.uuid = profile.id;
  ws.name = profile.name;
  ws.checksBadges = true;
  visitors.add(ws);
  // visitors: the other MycoBridge players outside the guild, so players on other guilds' bots see "Visitor" too.
  send(ws, { type: 'visitor', users: modUsers(), badges: modBadges(ws), visitors: visitorUuids(), visitorNames: visitorNames() });
  // Global badges, and which guild this visitor is in (for their guild pill), are only on Sporax.
  globalBadges.sendTo(ws);
  // Set-up guilds' pills at once (the lookup below sends them again once this visitor's own guild is known, and
  // doesn't if the Wynncraft API is down).
  directory.sendPillsTo(ws);
  directory.lookUpVisitor(ws).catch(() => {});
  // Guild members' mods show "Visitor" on this player, so they know who is using the mod.
  if (first) {
    const added = { type: 'visitors', add: [profile.id], names: { [profile.id]: profile.name } };
    broadcast(added, (c) => c.authed);
    toVisitors(added);
  }
  console.log(`visitor connected (${visitors.size} visitors)`);
}

// All a visitor may do.
const VISITOR_TYPES = new Set(['catalogue', 'catalogueGet', 'catalogueChunk', 'catalogueRemove', 'catalogueLike', 'catalogueReport',
  'registerBot', 'supportList', 'supportHistory', 'supportNew', 'supportReply', 'globalBadgeEdit', 'globalPrefs', 'guildPill',
  // Their theme's badge, so guild members see it on their nametag (a personal theme not in the catalogue shows the
  // normal mushroom, as for members).
  'badge']);

const handlers = new Map([
  ['guild', handleGuildLine],
  ['presence', (ws, data) => {
    // Mods send this at most every 5 s (on a change), else every 20 s: 15 a minute leaves room and stops floods.
    if (limited(`presence:${ws.uuid}`, 15, 60000)) return;
    ws.active = data.active === true;
    ws.presenceAt = Date.now();
    electReporters();
  }],
  ['say', onSay],
  ['forum', onForum],
  ['post', onPost],
  ['history', onHistory],
  // A guild announcement the member's game saw (bank, wars, new members...), for the Logs category.
  ['gameLog', (ws, data) => gameLogs.report(ws, data.text)],
  // One page of Wynncraft's Guild Log menu that a member looked at, for what the live lines missed.
  ['guildLog', (ws, data) => gameLogs.importPage(ws, String(data.tab ?? ''), data.entries)],
  ['image', onImage],
  ['badge', onBadge],
  ['nick', onNick],
  ['link', onLink],
  ['themeChunk', onThemeChunk],
  ['catalogue', catalogue.onCatalogue],
  ['catalogueGet', catalogue.onCatalogueGet],
  ['catalogueChunk', catalogue.onCatalogueChunk],
  ['catalogueRemove', catalogue.onCatalogueRemove],
  ['catalogueLike', catalogue.onCatalogueLike],
  ['catalogueReport', catalogue.onCatalogueReport],
  ['registerBot', directory.onRegisterBot],
  ['globalBadgeEdit', globalBadges.onGlobalBadgeEdit],
  ['globalPrefs', globalBadges.onGlobalPrefs],
  ['guildPill', directory.onGuildPill],
  ['supportList', support.onSupportList],
  ['supportHistory', support.onSupportHistory],
  ['supportNew', support.onSupportNew],
  ['supportReply', support.onSupportReply],
  ['rankGive', admin.onRankGive],
  ['rankWho', admin.onRankWho],
  ['rankMembers', admin.onRankMembers],
  ['adminData', admin.onAdminData],
  ['rankEdit', admin.onRankEdit],
  ['channelEdit', admin.onChannelEdit],
  ['permEdit', admin.onPermEdit],
  ['displayRank', admin.onDisplayRank],
  ['profilePrefs', admin.onProfilePrefs],
]);

async function handle(ws, data) {
  if (ws.visitor && !VISITOR_TYPES.has(data.type)) return;
  const handler = handlers.get(data.type);
  if (handler) await handler(ws, data);
}

// ---- connections ----
function onConnection(ws, req) {
  const ip = clientIp(req);
  if (clients.size + visitors.size >= MAX_CLIENTS || isBlocked(ip) || (ipCounts.get(ip) || 0) >= MAX_PER_IP) {
    ws.close();
    return;
  }
  ipCounts.set(ip, (ipCounts.get(ip) || 0) + 1);

  ws.ip = ip;
  ws.authed = false;
  ws.authing = false;
  ws.isAlive = true;
  ws.id = nextClientId;
  nextClientId += 1;
  ws.since = Date.now();
  ws.active = false;
  ws.presenceAt = 0;
  ws.reporting = false;
  ws.on('error', () => {});
  ws.on('pong', () => { ws.isAlive = true; });

  const nonce = crypto.randomBytes(16).toString('hex');
  // bot: this bot's version (1.0.9+). Older mods ignore it; newer ones tell the guild's owner when it's out of date.
  send(ws, { type: 'hello', nonce, bot: BOT_VERSION });

  const timer = setTimeout(() => {
    if (!ws.authed) {
      // Only asking where a guild's bot is, then leaving, isn't a failed login.
      if (!ws.asked) recordFailure(ip);
      ws.close();
    }
  }, 10000);

  ws.on('message', async (raw) => {
    try {
      let data;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!data || typeof data.type !== 'string') return;
      // Before logging in a mod may ask where its guild's bot is (just a guild name).
      if (!ws.authed && data.type === 'whereIs') directory.onWhereIs(ws, data);
      else if (!ws.authed) await authenticate(ws, data, nonce);
      else await handle(ws, data);
    } catch (err) {
      console.error(err.message);
    }
  });

  ws.on('close', () => {
    clearTimeout(timer);
    if (ws.visitor) {
      visitors.delete(ws);
      catalogue.dropUploadOf(ws);
      if (!visitorOnline(ws.uuid)) {
        broadcast({ type: 'visitors', remove: [ws.uuid] }, (c) => c.authed);
        toVisitors({ type: 'visitors', remove: [ws.uuid] });
        // Their badge comes off too (unless the same player is also in the guild here).
        if (ws.badge && !isOnline(ws.uuid)) announceBadge(ws.uuid);
        // Their guild pill comes off too (only Sporax keeps pills; elsewhere this does nothing).
        directory.sendPillsAll();
      }
      releaseIp(ip);
      return;
    }
    clients.delete(ws);
    catalogue.dropUploadOf(ws);
    for (const key of transfers.keys()) if (key.startsWith(`${ws.id}:`)) transfers.delete(key);
    // The last game of this account left: the mushroom comes off its nametag for everyone.
    if (ws.authed && !isOnline(ws.uuid)) {
      broadcast({ type: 'users', remove: [ws.uuid] });
      toVisitors({ type: 'users', remove: [ws.uuid] });
      admin.forgetProfile(ws.uuid);
      directory.sendPillsAll();
    }
    // Another game of the same account is still on: its badge and theme are the ones shown now.
    else if (ws.authed) {
      if (ws.badge) announceBadge(ws.uuid);
      admin.announceProfiles([ws.uuid]);
    }
    electReporters();
    releaseIp(ip);
  });
}

let wss = null;

// discordGate: { start, stop } logs the bot in to (and out of) Discord. Through Sporax, a second copy of the same bot
// is kept off Discord (tunnel-link.js); otherwise it starts at once.
function startServer(discordGate) {
  wss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  // Through Sporax: no port is opened on this computer at all.
  if (config.TUNNEL) return tunnelLink.start(onConnection, discordGate);
  const server = http.createServer((req, res) => {
    // Sporax only: the MycoRealm website's linking (site-api.js; off on guild bots).
    if (siteApi.handles(req)) return siteApi.handle(req, res);
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('Upgrade Required');
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    // On Sporax: games and guild bots that connect through it (tunnel-hub.js).
    if (tunnelHub.handles(req)) return tunnelHub.upgrade(req, socket, head, clientIp(req));
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req));
  });
  server.on('error', (err) => {
    console.error(`Couldn't open port ${config.PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(config.PORT);
  tunnelLink.start(onConnection, discordGate);
}

// Every 30 seconds: connections that didn't answer the last ping are dropped.
function heartbeat() {
  tunnelHub.heartbeat();
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}

// Sends every mod its channel list again (after channels were added, renamed or hidden), where it changed for them.
function sendChannels() {
  admin.refreshAll();
}

// ---- every 2 minutes: membership check and cleanup ----
// Members who left the guild are disconnected, and their links and nicknames removed.
async function enforceMembership() {
  let refreshed = false;
  try {
    await refreshGuild();
    refreshed = true;
  } catch (err) {
    console.error('guild refresh failed:', err.message);
  }
  const fresh = rosterFresh();
  // Read on every check, since a login can reload the list while this waits on Discord.
  const isMember = (uuid) => guildRoster().ids.has(uuid);
  for (const ws of clients) {
    if (!fresh || !isMember(ws.uuid)) {
      sendIfOpen(ws, { type: 'denied' });
      ws.close();
    }
  }
  if (refreshed) {
    let changed = false;
    for (const [discordId, link] of Object.entries(links)) {
      if (!isMember(link.uuid)) {
        // Their ranks go, and the roles the bot looks after come off.
        await ranks.forgetMember(link.uuid, discordId);
        delete links[discordId];
        changed = true;
        await setRole(discordId, false);
      }
    }
    if (changed) saveLinks();
    let nickChanged = false;
    for (const [nick, uuid] of Object.entries(nicks)) {
      if (!isMember(uuid)) {
        delete nicks[nick];
        nickChanged = true;
      }
    }
    if (nickChanged) saveNicks();
    ranks.dropNonMembers(isMember);
    // Discord roles in step with ranks, and every mod sent what changed for it (its ranks, and its channels).
    await admin.periodic();
  }
  cleanPending();
  const now = Date.now();
  pruneFailures(now);
  pruneLimits(now);
  sweepCaches(now);
}

// Drops cache entries that are too old to ever be used again (each would be fetched fresh anyway). Without this,
// every forum post anyone ever opened would keep its last 20 messages in memory until the bot restarts.
function sweepCaches(now) {
  sweepHistory(now);
  sweepForums(now);
  support.sweepSupport(now);
  sweepImages(now);
  sweepTransfers(now);
  catalogue.sweepCatalogue(now);
}

module.exports = { startServer, heartbeat, sendChannels, enforceMembership };
