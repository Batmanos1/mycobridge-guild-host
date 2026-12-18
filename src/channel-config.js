'use strict';

// The channels mirrored into the mod, kept in channels.json: folders in order, each with its channels, and for a
// folder or a channel who may see it and who may send in it, by rank. The first time the bot starts without the file it
// is made from the old .env lines (FOLDER_, EXTRA_CHANNEL_IDS, READONLY_, NOTIFY_, AUTO_CATEGORY_IDS). After that it is
// edited in game (the owner's Channels editor), or by hand while the bot is stopped.
//
// { "folders": [
//   { "key": "f1a2b3", "name": "Guild", "category": "", "see": [], "send": [], "readonly": false, "notify": false,
//     "channels": [{ "id": "123", "see": null, "send": null, "readonly": null, "notify": null, "hidden": false }] }
// ] }
//
// see: the ranks that can see it ([] = every guild member). send: the ranks that can send in it ([] = everyone who
// can see it). readonly: nobody can send. A channel's null setting means "as its folder". category: a Discord category
// whose channels are added on their own (the ones AUTO_VISIBLE_TO_ROLE_ID, or @everyone, can see); that folder's
// "channels" then only hold settings for some of them, and hidden leaves one out. The guild chat channel
// (BRIDGE_CHANNEL_ID) can always be seen by every member.
const crypto = require('crypto');
const fs = require('fs');
const config = require('./config');
const { CHANNELS_FILE, ID_RE } = config;
const { readJson, writeJson, cleanText } = require('./util');

const MAX_FOLDERS = 30;
const MAX_CHANNELS = 100;
const KEY_RE = /^f[0-9a-f]{6}$/;

let data = null;

const strings = (value) => (Array.isArray(value) ? [...new Set(value.filter((v) => typeof v === 'string'))].slice(0, 50) : []);
const listOrNull = (value) => (Array.isArray(value) ? strings(value) : null);
const boolOrNull = (value) => (typeof value === 'boolean' ? value : null);

function newKey() {
  let key;
  do key = `f${crypto.randomBytes(3).toString('hex')}`; while (data?.folders.some((f) => f.key === key));
  return key;
}

function cleanChannel(c) {
  return {
    id: String(c.id),
    see: listOrNull(c.see),
    send: listOrNull(c.send),
    readonly: boolOrNull(c.readonly),
    notify: boolOrNull(c.notify),
    hidden: c.hidden === true,
  };
}

function cleanFolder(f, used) {
  const channels = [];
  for (const c of Array.isArray(f.channels) ? f.channels : []) {
    if (!c || !ID_RE.test(String(c.id)) || used.has(String(c.id)) || channels.length >= MAX_CHANNELS) continue;
    used.add(String(c.id));
    channels.push(cleanChannel(c));
  }
  return {
    key: KEY_RE.test(String(f.key)) ? f.key : '',
    name: cleanText(f.name, 24) || 'Channels',
    category: ID_RE.test(String(f.category || '')) ? String(f.category) : '',
    see: strings(f.see),
    send: strings(f.send),
    readonly: f.readonly === true,
    notify: f.notify === true,
    channels,
  };
}

function clean(raw) {
  const used = new Set();
  const folders = (Array.isArray(raw?.folders) ? raw.folders : [])
    .filter((f) => f && typeof f === 'object')
    .slice(0, MAX_FOLDERS)
    .map((f) => cleanFolder(f, used));
  const keys = new Set();
  data = { folders };
  for (const f of folders) {
    if (!f.key || keys.has(f.key)) f.key = newKey();
    keys.add(f.key);
  }
  return data;
}

const save = () => writeJson(CHANNELS_FILE, data, 2);

// ---- the first start: made from .env ----
async function fromEnv(fetchChannel) {
  const readOnlyIds = new Set(config.READONLY_CHANNEL_IDS);
  const readOnlyFolders = new Set(config.READONLY_FOLDERS.map((s) => s.toLowerCase()));
  const notifyIds = config.NOTIFY_IDS;
  const parents = new Map();
  const parentOf = async (id) => {
    if (!parents.has(id)) parents.set(id, (await fetchChannel(id))?.parentId || '');
    return parents.get(id);
  };
  const folders = [];
  const used = new Set();
  for (const f of config.manualFolders) {
    const channels = [];
    for (const id of f.ids) {
      used.add(id);
      const notify = notifyIds.has(id) || notifyIds.has(await parentOf(id));
      channels.push({ id, see: null, send: null, readonly: readOnlyIds.has(id) ? true : null, notify: notify ? true : null, hidden: false });
    }
    folders.push({
      name: f.name, category: '', see: [], send: [], readonly: readOnlyFolders.has(f.name.toLowerCase()),
      notify: config.NOTIFY_FOLDERS.has(f.name.toLowerCase()), channels,
    });
  }
  // Read-only and notify settings of channels inside the automatic categories become settings in those folders.
  const loose = [...new Set([...readOnlyIds, ...notifyIds])].filter((id) => !used.has(id));
  for (const categoryId of config.AUTO_CATEGORY_IDS) {
    const category = await fetchChannel(categoryId);
    const name = String(category?.name || 'Channels').slice(0, 24);
    const channels = [];
    for (const id of loose) {
      if (await parentOf(id) !== categoryId) continue;
      channels.push({
        id, see: null, send: null, readonly: readOnlyIds.has(id) ? true : null, notify: notifyIds.has(id) ? true : null, hidden: false,
      });
    }
    folders.push({
      name, category: categoryId, see: [], send: [], readonly: readOnlyFolders.has(name.toLowerCase()),
      notify: notifyIds.has(categoryId) || config.NOTIFY_FOLDERS.has(name.toLowerCase()), channels,
    });
  }
  return { folders };
}

// Loads channels.json, making it from .env the first time. fetchChannel(id) gives a Discord channel or null.
async function ensureLoaded(fetchChannel) {
  if (data) return data;
  // On disk, or (the disk lost it) restored from MongoDB at startup.
  const saved = readJson(CHANNELS_FILE);
  if (saved !== undefined || fs.existsSync(CHANNELS_FILE)) {
    clean(saved);
    return data;
  }
  clean(await fromEnv(fetchChannel));
  save();
  console.log(`channels: made ${CHANNELS_FILE} from the channel lines in .env. From now on the channels are edited in game`
    + ' (/mb channels, for the guild owner) or in that file; the FOLDER_, EXTRA_CHANNEL_IDS, READONLY_, NOTIFY_IDS,'
    + ' NOTIFY_FOLDERS and AUTO_CATEGORY_IDS lines in .env are no longer read.');
  return data;
}

const folders = () => data?.folders || [];

// ---- editing (owner and RANK_EDITORS only; checked by the caller) ----
const folderOf = (key) => folders().find((f) => f.key === key) || null;
const channelEntry = (id) => {
  for (const f of folders()) {
    const c = f.channels.find((x) => x.id === id);
    if (c) return { folder: f, channel: c };
  }
  return null;
};

function setRules(target, changes, nullable) {
  for (const key of ['see', 'send']) {
    if (changes[key] === undefined) continue;
    target[key] = changes[key] === null && nullable ? null : strings(changes[key]);
  }
  for (const key of ['readonly', 'notify']) {
    if (changes[key] === undefined) continue;
    target[key] = changes[key] === null && nullable ? null : changes[key] === true;
  }
}

// One change from the editor. Returns an error message, or '' when it worked (and it is saved).
// isProtected(id): the guild chat channel, which can't be removed or hidden.
function edit(op, args, isProtected) {
  const list = folders();
  switch (op) {
    case 'folderAdd': {
      const name = cleanText(args.name, 24);
      const category = ID_RE.test(String(args.category || '')) ? String(args.category) : '';
      if (!name) return 'A folder needs a name.';
      if (list.length >= MAX_FOLDERS) return `There can be ${MAX_FOLDERS} folders at most.`;
      if (category && list.some((f) => f.category === category)) return 'That category already has a folder.';
      list.push({ key: newKey(), name, category, see: [], send: [], readonly: false, notify: false, channels: [] });
      break;
    }
    case 'folderUpdate': {
      const f = folderOf(args.folder);
      if (!f) return 'That folder no longer exists.';
      if (args.name !== undefined) {
        const name = cleanText(args.name, 24);
        if (!name) return 'A folder needs a name.';
        f.name = name;
      }
      setRules(f, args, false);
      break;
    }
    case 'folderMove': {
      const at = list.findIndex((f) => f.key === args.folder);
      const to = at + (Number(args.dir) < 0 ? -1 : 1);
      if (at < 0) return 'That folder no longer exists.';
      if (to < 0 || to >= list.length) return '';
      [list[at], list[to]] = [list[to], list[at]];
      break;
    }
    case 'folderDelete': {
      const f = folderOf(args.folder);
      if (!f) return 'That folder no longer exists.';
      if (!f.category && f.channels.some((c) => isProtected(c.id))) return 'The guild chat channel\'s folder can\'t be deleted. Move the channel first.';
      data.folders = list.filter((x) => x !== f);
      break;
    }
    case 'channelAdd': {
      const f = folderOf(args.folder);
      const id = String(args.id || '');
      if (!f) return 'That folder no longer exists.';
      if (f.category) return 'Channels in a category folder are added by Discord. Pick a normal folder.';
      if (!ID_RE.test(id)) return 'That isn\'t a channel.';
      if (f.channels.length >= MAX_CHANNELS) return `A folder can have ${MAX_CHANNELS} channels at most.`;
      const found = channelEntry(id);
      if (found && !found.folder.category) {
        // Moving it here from another normal folder, with its settings.
        found.folder.channels = found.folder.channels.filter((c) => c.id !== id);
        f.channels.push(found.channel);
      } else {
        if (found) found.folder.channels = found.folder.channels.filter((c) => c.id !== id);
        f.channels.push({ id, see: null, send: null, readonly: null, notify: null, hidden: false });
      }
      break;
    }
    case 'channelUpdate': {
      const id = String(args.id || '');
      let found = channelEntry(id);
      if (!found) {
        // A channel a category folder added on its own gets an entry the first time it is changed.
        const f = folderOf(args.folder);
        if (!f || !f.category || !ID_RE.test(id)) return 'That channel isn\'t in the list.';
        const c = { id, see: null, send: null, readonly: null, notify: null, hidden: false };
        f.channels.push(c);
        found = { folder: f, channel: c };
      }
      setRules(found.channel, args, true);
      if (args.hidden !== undefined) {
        if (args.hidden === true && isProtected(id)) return 'The guild chat channel can\'t be hidden.';
        found.channel.hidden = args.hidden === true;
      }
      break;
    }
    case 'channelMove': {
      const found = channelEntry(String(args.id || ''));
      if (!found || found.folder.category) return found ? 'Channels in a category folder keep Discord\'s order.' : 'That channel isn\'t in the list.';
      const chans = found.folder.channels;
      const at = chans.indexOf(found.channel);
      const to = at + (Number(args.dir) < 0 ? -1 : 1);
      if (to < 0 || to >= chans.length) return '';
      [chans[at], chans[to]] = [chans[to], chans[at]];
      break;
    }
    case 'channelRemove': {
      const id = String(args.id || '');
      const found = channelEntry(id);
      if (!found) return 'That channel isn\'t in the list.';
      if (isProtected(id)) return 'The guild chat channel can\'t be removed.';
      if (found.folder.category) return 'Hide it instead: it is in a category folder.';
      found.folder.channels = found.folder.channels.filter((c) => c.id !== id);
      break;
    }
    default:
      return 'Unknown change.';
  }
  save();
  return '';
}

// A rank was deleted: it comes off every see and send list. A list that only had that rank becomes owner-only, never
// empty (which would mean everyone), so a private channel can't open up by itself.
function dropRank(id) {
  let changed = false;
  const strip = (target) => {
    for (const key of ['see', 'send']) {
      if (Array.isArray(target[key]) && target[key].includes(id)) {
        const left = target[key].filter((r) => r !== id);
        target[key] = left.length ? left : ['owner'];
        changed = true;
      }
    }
  };
  for (const f of folders()) {
    strip(f);
    f.channels.forEach(strip);
  }
  if (changed) save();
}

module.exports = { ensureLoaded, folders, edit, dropRank };
