'use strict';

// Everything read from .env, checked once at startup. dotenv is loaded by index.js before this file.
const path = require('path');

const ROOT = path.join(__dirname, '..');
// Where the data files are kept: next to index.js, or DATA_DIR (MycoBridge Guild Host, the desktop app, sets it).
const DATA = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : ROOT;

const {
  DISCORD_TOKEN, BRIDGE_CHANNEL_ID, BRIDGE_FOLDER_NAME, EXTRA_CHANNEL_IDS, GUILD_NAME, GUILD_PREFIX, PUBLIC_URL,
  LINKED_ROLE_ID, DISCORD_INVITE_URL, REPORT_CONTACT, AUTO_VISIBLE_TO_ROLE_ID,
} = process.env;

// Sporax's address, as built into the mod (BridgeConfig.DEFAULT_URL). Only the bot there keeps the guild bot list.
// Addresses are always written with it (the guild bot list, tunnel addresses), so every version of the mod
// understands them.
const SPORAX_URL = 'wss://sporax.apps.bot-hosting.cloud';
// The same server under MycoBridge's own domain: connected to first (some internet providers block the host's name).
const HUB_URL = 'wss://hub.sporax.org';
// An address on the hub, written the usual way (with SPORAX_URL).
function canonicalUrl(url) {
  const u = String(url || '').trim();
  const lower = u.toLowerCase();
  return lower === HUB_URL || lower.startsWith(`${HUB_URL}/`) ? SPORAX_URL + u.slice(HUB_URL.length) : u;
}
const IS_SPORAX = canonicalUrl(process.env.PUBLIC_URL).replace(/\/+$/, '').toLowerCase() === SPORAX_URL;
// The Support & Suggestions forum, on Sporax's Discord: every MycoBridge player can use it from the game.
const SPORAX_SUPPORT_ID = ''; // Sporax's own forum: not in guild copies

if (![DISCORD_TOKEN, GUILD_NAME, GUILD_PREFIX].every(Boolean)) {
  console.error('Missing values in .env (see .env.example)');
  process.exit(1);
}
if (PUBLIC_URL && !/^wss:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/\S*)?$/.test(PUBLIC_URL.trim())) {
  console.error('PUBLIC_URL must start with wss:// (or leave it empty to connect through Sporax)');
  process.exit(1);
}
// No address of its own: members reach this bot through Sporax, end-to-end encrypted (tunnel-link.js).
const TUNNEL = !IS_SPORAX && !String(PUBLIC_URL || '').trim();

const ID_RE = /^\d{5,25}$/;
// The guild chat channel is optional: without it, guild chat isn't copied to Discord (everything else works).
if (BRIDGE_CHANNEL_ID && !ID_RE.test(BRIDGE_CHANNEL_ID)) {
  console.error('BRIDGE_CHANNEL_ID must be a channel id (a long number), or left empty');
  process.exit(1);
}

const INVITE_RE = /^https:\/\/(discord\.gg|discord\.com\/invite)\/[A-Za-z0-9-]{2,32}(\?[A-Za-z0-9=&%_.-]{0,100})?$/;
const INVITE = INVITE_RE.test(DISCORD_INVITE_URL || '') ? DISCORD_INVITE_URL : '';
if (DISCORD_INVITE_URL && !INVITE) {
  console.error('DISCORD_INVITE_URL ignored: it must look like https://discord.gg/yourcode');
}

// A comma-separated .env value as a list of trimmed, non-empty entries.
const list = (value) => (value || '').split(',').map((s) => s.trim()).filter(Boolean);

// FOLDER_1=Name:id,id  FOLDER_2=Name:id,id ...  (see .env.example)
function parseFolders() {
  const out = [];
  const used = new Set();
  for (let n = 1; n <= 30; n += 1) {
    const raw = process.env[`FOLDER_${n}`];
    if (!raw || !raw.includes(':')) continue;
    const at = raw.indexOf(':');
    const name = String(raw.slice(0, at)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 24);
    const ids = [];
    for (const token of list(raw.slice(at + 1))) {
      if (!ID_RE.test(token)) console.error(`FOLDER_${n}: "${token}" is not a channel id, skipped`);
      else if (!used.has(token)) {
        used.add(token);
        ids.push(token);
      }
    }
    if (name && ids.length) out.push({ name, ids });
  }
  if (BRIDGE_CHANNEL_ID && !used.has(BRIDGE_CHANNEL_ID)) {
    used.add(BRIDGE_CHANNEL_ID);
    out.unshift({ name: String(BRIDGE_FOLDER_NAME || 'Guild').trim().slice(0, 24) || 'Guild', ids: [BRIDGE_CHANNEL_ID] });
  }
  const loose = list(EXTRA_CHANNEL_IDS).filter((id) => ID_RE.test(id) && !used.has(id));
  if (loose.length) out.push({ name: 'Other', ids: [...new Set(loose)] });
  return out;
}

module.exports = {
  DISCORD_TOKEN,
  BRIDGE_CHANNEL_ID: BRIDGE_CHANNEL_ID || '',
  GUILD_NAME,
  GUILD_PREFIX,
  // Sporax answers with its usual address, whichever of its names PUBLIC_URL uses.
  PUBLIC_URL: IS_SPORAX ? SPORAX_URL : String(PUBLIC_URL || '').trim(),
  SPORAX_URL,
  HUB_URL,
  canonicalUrl,
  TUNNEL,
  LINKED_ROLE_ID,
  REPORT_CONTACT,
  AUTO_VISIBLE_TO_ROLE_ID,
  INVITE,
  ID_RE,
  // The forum channel used as the theme catalogue (optional). It is never shown as a channel in the mod.
  CATALOGUE_ID: ID_RE.test(process.env.THEME_CATALOGUE_ID || '') ? process.env.THEME_CATALOGUE_ID : '',

  PORT: Number(process.env.PORT) || 8080,
  AVATAR_URL: process.env.AVATAR_URL || 'https://mc-heads.net/avatar/{uuid}',

  // Files kept next to index.js.
  LINKS_FILE: process.env.LINKS_FILE || path.join(DATA, 'links.json'),
  NICKS_FILE: process.env.NICKS_FILE || path.join(DATA, 'nicks.json'),
  OPTOUT_FILE: process.env.OPTOUT_FILE || path.join(DATA, 'optout.json'),
  RELAY_OPTOUT_FILE: process.env.RELAY_OPTOUT_FILE || path.join(DATA, 'relay-optout.json'),
  CATALOGUE_LIKES_FILE: process.env.CATALOGUE_LIKES_FILE || path.join(DATA, 'catalogue-likes.json'),
  // Who reported which catalogue theme (Minecraft UUIDs), so enough reports hide it in game.
  CATALOGUE_REPORTS_FILE: process.env.CATALOGUE_REPORTS_FILE || path.join(DATA, 'catalogue-reports.json'),
  // Ranks and who holds them, and the channels with who may see and send in them (both edited in game).
  RANKS_FILE: process.env.RANKS_FILE || path.join(DATA, 'ranks.json'),
  CHANNELS_FILE: process.env.CHANNELS_FILE || path.join(DATA, 'channels.json'),
  // The guild bot list (which bot each guild uses). Only Sporax keeps it: it is on when this bot runs at Sporax's own
  // address (the one built into the mod), never on a guild's copy, and no setting turns it on.
  DIRECTORY: IS_SPORAX,
  IS_SPORAX,
  // Support & Suggestions (support.js): Sporax's own forum, or SUPPORT_FORUM_ID for a guild that wants its own.
  SUPPORT_ID: /^\d{5,25}$/.test(process.env.SUPPORT_FORUM_ID || '') ? process.env.SUPPORT_FORUM_ID : IS_SPORAX ? SPORAX_SUPPORT_ID : '',
  DIRECTORY_FILE: process.env.DIRECTORY_FILE || path.join(DATA, 'guild-bots.json'),
  // This bot's own key for connecting through Sporax (tunnel-link.js). Its public half is in the bot's address.
  TUNNEL_KEY_FILE: process.env.TUNNEL_KEY_FILE || path.join(DATA, 'tunnel-key.json'),
  // Each listed guild's pill style (colours and effect; its name always comes from Wynncraft). Sporax only.
  GUILD_PILLS_FILE: process.env.GUILD_PILLS_FILE || path.join(DATA, 'guild-pills.json'),
  // Global badges (shown in every guild), made and given only by MycoBridge's creator. Sporax only.
  GLOBAL_BADGES_FILE: process.env.GLOBAL_BADGES_FILE || path.join(DATA, 'global-badges.json'),
  // The private log channels (/logs): which channels, who can read them, the scroll limit.
  LOGS_FILE: process.env.LOGS_FILE || path.join(DATA, 'logs-settings.json'),
  // Teleportation scrolls taken from the guild bank and not put back yet (game-logs.js).
  GAME_LOGS_FILE: process.env.GAME_LOGS_FILE || path.join(DATA, 'game-logs.json'),
  // MycoBridge's creator (Batmanos1): the only Minecraft account that can make and give global badges.
  CREATOR_UUID: '', // set on Sporax only
  // Besides the guild's owner, these players (Minecraft names or UUIDs, comma separated) may edit ranks and channels.
  RANK_EDITORS: process.env.RANK_EDITORS || '',
  // MongoDB (optional): a copy of every data file above, so the bot's data survives losing its host (datastore.js).
  MONGODB_URI: process.env.MONGODB_URI || '',
  // Moving the bot to another computer or host: on this start, MongoDB's copy of the data replaces the files on disk
  // (which are backed up first, to data-backup/). See datastore.js.
  DATA_FROM_MONGODB: /^(yes|y|true|on|1)$/i.test(String(process.env.DATA_FROM_MONGODB || '').trim()),
  DATA,
  MONGODB_DB: process.env.MONGODB_DB || 'sporax',

  // Connections.
  MAX_CLIENTS: 200,
  MAX_PER_IP: 5,
  MAX_PER_ACCOUNT: 3,

  // Guild membership (Wynncraft API).
  GUILD_REFRESH_MS: 2 * 60 * 1000,
  GUILD_MAX_AGE_MS: 60 * 60 * 1000,

  // Guild chat relay.
  RELAY_REPORTERS: Math.max(1, Number(process.env.RELAY_REPORTERS) || 2),
  REQUIRE_SENDER_IN_GUILD: process.env.REQUIRE_SENDER_IN_GUILD !== 'false',

  // /link codes.
  LINK_TTL_MS: 10 * 60 * 1000,
  CODE_ALPHABET: 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789',

  // Channels. These .env lines are only read once, to make channels.json the first time the bot starts without it.
  manualFolders: parseFolders(),
  READONLY_CHANNEL_IDS: list(process.env.READONLY_CHANNEL_IDS).filter((id) => ID_RE.test(id)),
  READONLY_FOLDERS: list(process.env.READONLY_FOLDERS),
  // Discord categories whose text channels are added automatically, named after the category.
  AUTO_CATEGORY_IDS: list(process.env.AUTO_CATEGORY_IDS).filter((id) => ID_RE.test(id)),
  // Channels (or whole categories) whose every new message pops up as an on-screen notification in the mod.
  NOTIFY_IDS: new Set(list(process.env.NOTIFY_IDS).filter((s) => /^\d{5,25}$/.test(s))),
  NOTIFY_FOLDERS: new Set(list(process.env.NOTIFY_FOLDERS).map((s) => s.toLowerCase())),
  // Discord "Announcement" channels notify by default too, unless this is set to false.
  NOTIFY_ANNOUNCEMENT_CHANNELS: process.env.NOTIFY_ANNOUNCEMENT_CHANNELS !== 'false',
};
