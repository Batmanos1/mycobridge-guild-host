'use strict';

// The channels mirrored into the mod (from channels.json, see channel-config.js), who may see and send in each by
// rank, and the list each mod is sent. Every read and write a mod makes is checked here, and so is every Discord
// message before it goes out, so a channel a player's ranks can't see never reaches their game.
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const config = require('./config');
const { ID_RE, BRIDGE_CHANNEL_ID } = config;
const { discord } = require('./discord-client');
const channelConfig = require('./channel-config');
const ranks = require('./ranks');

// Forum (and media) channels. Their posts are threads; only mods that say they understand forums
// ("features": ["forum"] when they log in) are sent these channels and their posts.
const FORUM_TYPES = new Set([ChannelType.GuildForum, ChannelType.GuildMedia]);
const TEXT_TYPES = new Set([ChannelType.GuildText, ChannelType.GuildAnnouncement, ...FORUM_TYPES]);

const state = {
  ids: [],
  set: new Set(), // the same ids, for quick lookups on every Discord message
  forumIds: new Set(),
  rules: new Map(), // channel id -> { see, send, readonly }
  byFolder: new Map(), // folder key -> the channel ids shown in it now
  info: [], // every channel as the mod is sent it (before each player's access is applied)
};

// Why each channel couldn't be read on the last rebuild (id -> Discord's error), for the log.
const readErrors = new Map();
const fetchChannel = (id) => discord.channels.fetch(id).catch((err) => {
  readErrors.set(id, err);
  return null;
});

// A channel that couldn't be read (Discord having trouble, or the bot lost View Channel) keeps its last name and is
// tried again every minute, through the handler events.js sets (it rebuilds and sends mods the new list). Deleted
// channels aren't tried again.
const RETRY_MS = 60 * 1000;
const UNKNOWN_CHANNEL = 10003;
let retryHandler = null;
let retryTimer = null;
let toldUnreadable = 0;
function setRetryHandler(fn) {
  retryHandler = fn;
}

function reportUnreadable(fetched) {
  const unreadable = [...fetched].filter(([, ch]) => !ch).map(([id]) => id);
  if (!unreadable.length) return;
  const reasons = [...new Set(unreadable.map((id) => readErrors.get(id)?.message || 'unknown error'))];
  const now = Date.now();
  if (now - toldUnreadable > 30 * 60 * 1000) {
    toldUnreadable = now;
    console.error(`channels: couldn't read ${unreadable.length} of ${fetched.size} channel(s) on Discord (${reasons.join('; ')}). `
      + 'Check that the bot can View Channel in them. They keep their last names and are tried again every minute.');
  }
  const retry = unreadable.some((id) => readErrors.get(id)?.code !== UNKNOWN_CHANNEL);
  if (retry && retryHandler && !retryTimer) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      retryHandler();
    }, RETRY_MS);
    retryTimer.unref?.();
  }
}

const kindOf = (ch) => (!ch ? 'missing' : ch.type === ChannelType.GuildCategory ? 'category' : FORUM_TYPES.has(ch.type) ? 'forum'
  : ch.type === ChannelType.GuildAnnouncement ? 'news' : 'text');

// ---- who may see and send ----
// [] = everyone; otherwise any one of the ranks. Editors (the owner) pass every check.
function allowed(list, ws) {
  if (!list.length || ranks.isEditor(ws.uuid, ws.name)) return true;
  const mine = ranks.ranksOf(ws.uuid);
  return list.some((r) => mine.has(r));
}

function canSee(ws, id) {
  const rule = state.rules.get(id);
  if (!rule) return false;
  return id === BRIDGE_CHANNEL_ID || allowed(rule.see, ws);
}

function canSend(ws, id) {
  const rule = state.rules.get(id);
  return Boolean(rule) && !rule.readonly && canSee(ws, id) && allowed(rule.send, ws);
}

// ---- building the list ----
// A channel's settings: its own where it has them, otherwise its folder's.
function ruleOf(folder, entry) {
  return {
    see: entry?.see ?? folder.see,
    send: entry?.send ?? folder.send,
    readonly: entry?.readonly ?? folder.readonly,
    notify: entry?.notify ?? (folder.notify ? true : null),
  };
}

// The channels of a category folder: every text, announcement and forum channel in that Discord category that the
// chosen role (AUTO_VISIBLE_TO_ROLE_ID, or @everyone) can see, in Discord's order, minus hidden ones.
async function categoryChannels(folder, used) {
  const category = await fetchChannel(folder.category);
  if (!category || category.type !== ChannelType.GuildCategory) {
    console.error(`channels: folder "${folder.name}" uses category ${folder.category}, which the bot can't see. Skipped.`);
    return [];
  }
  const role = config.AUTO_VISIBLE_TO_ROLE_ID
    ? category.guild.roles.cache.get(config.AUTO_VISIBLE_TO_ROLE_ID)
    : category.guild.roles.everyone;
  if (!role) {
    console.error('AUTO_VISIBLE_TO_ROLE_ID is not a role in this server, no category channels added');
    return [];
  }
  const hidden = new Set(folder.channels.filter((c) => c.hidden).map((c) => c.id));
  return [...category.children.cache.values()]
    .filter((ch) => TEXT_TYPES.has(ch.type) && !used.has(ch.id) && !hidden.has(ch.id))
    .filter((ch) => ch.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel))
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((ch) => ch.id);
}

// Rebuilds the list from channels.json, reading names straight from Discord, so renames show up on their own.
async function rebuildChannels() {
  const { folders } = await channelConfig.ensureLoaded(fetchChannel);
  // The theme catalogue is a forum of its own (the Themes window shows it), never a channel in the list.
  const used = new Set(config.CATALOGUE_ID ? [config.CATALOGUE_ID] : []);
  // Channels listed in normal folders come first: a category folder never takes them.
  const listed = new Map();
  for (const f of folders) {
    if (f.category) continue;
    const ids = f.channels.filter((c) => !c.hidden && !used.has(c.id)).map((c) => c.id);
    ids.forEach((id) => used.add(id));
    listed.set(f.key, ids);
  }
  const built = [];
  for (const f of folders) {
    const ids = f.category ? await categoryChannels(f, used) : listed.get(f.key);
    ids.forEach((id) => used.add(id));
    built.push({ folder: f, ids });
  }
  // The guild chat channel is always there (when there is one).
  if (BRIDGE_CHANNEL_ID && !used.has(BRIDGE_CHANNEL_ID)) {
    const name = String(process.env.BRIDGE_FOLDER_NAME || 'Guild').trim().slice(0, 24) || 'Guild';
    built.unshift({ folder: { key: '', name, category: '', see: [], send: [], readonly: false, notify: false, channels: [] }, ids: [BRIDGE_CHANNEL_ID] });
  }

  const ids = built.flatMap((b) => b.ids);
  const oldNames = new Map(state.info.map((c) => [c.id, c.name]));
  readErrors.clear();
  const fetched = new Map(await Promise.all([...new Set(ids)].map(async (id) => [id, await fetchChannel(id)])));
  const info = [];
  const rules = new Map();
  const forums = new Set();
  const byFolder = new Map();
  for (const { folder, ids: folderIds } of built) {
    byFolder.set(folder.key, folderIds);
    const chans = folderIds.map((id) => [id, fetched.get(id)]);
    // The folder's Discord category ID, for "Copy Category ID" in the mod: a category folder is one category; a
    // normal folder counts as one only when all its channels sit in the same category.
    const parents = new Set(chans.map(([, ch]) => ch?.parentId ?? ''));
    const folderId = folder.category || (parents.size === 1 ? [...parents][0] : '');
    for (const [id, ch] of chans) {
      const rule = ruleOf(folder, folder.channels.find((c) => c.id === id));
      const forum = FORUM_TYPES.has(ch?.type);
      // news = an Announcement-type channel, so the mod can show its symbol. Older mods ignore it.
      const news = ch?.type === ChannelType.GuildAnnouncement;
      const notify = rule.notify ?? (config.NOTIFY_ANNOUNCEMENT_CHANNELS && news);
      if (forum) forums.add(id);
      rules.set(id, { see: rule.see, send: rule.send, readonly: rule.readonly });
      info.push({ id, name: ch?.name ?? oldNames.get(id) ?? id, folder: folder.name, folderId, readonly: rule.readonly, notify, forum, news });
    }
  }
  state.ids = ids;
  state.set = new Set(ids);
  state.forumIds = forums;
  state.rules = rules;
  state.byFolder = byFolder;
  state.info = info;
  reportUnreadable(fetched);
}

// The channel list a given mod is sent: only what its ranks can see, read-only where they can't send, and forums
// only to mods that understand them.
function channelsFor(ws) {
  return state.info
    .filter((c) => (ws.forums || !c.forum) && canSee(ws, c.id))
    .map((c) => ({ ...c, readonly: !canSend(ws, c.id) }));
}

// ---- forums ----
// The forum a thread belongs to, if it is a post in one of the mirrored forums.
function forumOf(ch) {
  return ch?.isThread?.() && state.forumIds.has(ch.parentId) ? ch.parentId : '';
}

// ---- threads ----
// Public threads in a mirrored text channel (Discord shows them as a card under the message they were started on).
// Private threads are never mirrored: only the people added to them may read them.
const PUBLIC_THREADS = new Set([ChannelType.PublicThread, ChannelType.AnnouncementThread]);

// The channel a thread belongs to, if it is a public thread in a mirrored (non-forum) channel.
function threadOf(ch) {
  return ch?.isThread?.() && PUBLIC_THREADS.has(ch.type) && state.set.has(ch.parentId) && !state.forumIds.has(ch.parentId)
    ? ch.parentId
    : '';
}

// What a mod may read or write: a normal mirrored channel its ranks can see, a post in a mirrored forum (forum-aware
// mods), or a public thread in a mirrored channel (thread-aware mods). parent is the channel whose settings and
// webhook apply.
async function targetFor(ws, id) {
  if (state.set.has(id)) return state.forumIds.has(id) || !canSee(ws, id) ? null : { id, parent: id, thread: null };
  if ((!ws.forums && !ws.threads) || !ID_RE.test(id)) return null;
  const ch = discord.channels.cache.get(id) ?? (await fetchChannel(id));
  const parent = (ws.forums && forumOf(ch)) || (ws.threads && threadOf(ch));
  return parent && canSee(ws, parent) ? { id, parent, thread: ch } : null;
}

// A Discord message (or channel event) belongs to the mod when it is in a mirrored channel, a mirrored forum's post, or
// a public thread in a mirrored channel. Returns null when it doesn't; otherwise { forum, thread } with the forum's or
// the thread's channel id ('' when it isn't one).
function mirrorOf(channelId, channel) {
  const forum = forumOf(channel);
  const thread = threadOf(channel);
  return state.set.has(channelId) || forum || thread ? { forum, thread } : null;
}

// ---- for the editor ----
// Every channel and category of the server the bot can see, in Discord's order, for adding channels and folders.
function discordChannels() {
  const guild = (BRIDGE_CHANNEL_ID && discord.channels.cache.get(BRIDGE_CHANNEL_ID)?.guild) || require('./discord-client').bridge.guild;
  if (!guild) return [];
  const position = (ch) => {
    const parent = ch.parentId ? guild.channels.cache.get(ch.parentId) : null;
    return ch.type === ChannelType.GuildCategory ? [ch.rawPosition, -1] : [parent ? parent.rawPosition : -1, ch.rawPosition];
  };
  return [...guild.channels.cache.values()]
    .filter((ch) => (TEXT_TYPES.has(ch.type) || ch.type === ChannelType.GuildCategory) && ch.id !== config.CATALOGUE_ID && ch.id !== config.SUPPORT_ID)
    .sort((a, b) => {
      const [pa, ca] = position(a);
      const [pb, cb] = position(b);
      return pa - pb || ca - cb;
    })
    .map((ch) => ({ id: ch.id, name: String(ch.name).slice(0, 40), type: kindOf(ch), parent: ch.parentId || '' }));
}

// The folders as the editor shows them: each with its settings and the channels in it (a category folder's automatic
// ones and hidden ones included), each with its own settings (null = as the folder).
function adminFolders() {
  return channelConfig.folders().map((f) => {
    const own = new Map(f.channels.map((c) => [c.id, c]));
    const order = f.category
      ? [...new Set([...(state.byFolder.get(f.key) || []), ...f.channels.filter((c) => c.hidden).map((c) => c.id)])]
      : f.channels.map((c) => c.id);
    return {
      key: f.key, name: f.name, category: f.category, see: f.see, send: f.send, readonly: f.readonly, notify: f.notify,
      channels: order.map((id) => {
        const c = own.get(id);
        const ch = discord.channels.cache.get(id);
        return {
          id, name: ch ? String(ch.name).slice(0, 40) : id, kind: kindOf(ch),
          see: c?.see ?? null, send: c?.send ?? null, readonly: c?.readonly ?? null, notify: c?.notify ?? null, hidden: Boolean(c?.hidden),
        };
      }),
    };
  });
}

module.exports = {
  FORUM_TYPES,
  rebuildChannels,
  setRetryHandler,
  channelsFor,
  canSee,
  canSend,
  forumOf,
  threadOf,
  targetFor,
  mirrorOf,
  discordChannels,
  adminFolders,
  channelIds: () => state.ids,
  channelsInfo: () => state.info,
  forumIds: () => state.forumIds,
  isMirrored: (id) => state.set.has(id),
  isForum: (id) => state.forumIds.has(id),
  // Read-only for everyone (nobody sends there through the mod), so it needs no sending webhook.
  isReadOnly: (id) => Boolean(state.rules.get(id)?.readonly),
};
