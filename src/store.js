'use strict';

// What the bot keeps on disk: Discord links, nicknames and the two opt-out lists. Loaded once at startup.
const { LINKS_FILE, NICKS_FILE, OPTOUT_FILE, RELAY_OPTOUT_FILE } = require('./config');
const { readJson, writeJson } = require('./util');
const { resolver } = require('./guild');

// Discord id -> { uuid, name } of the Minecraft account it is linked to.
const links = {};
for (const [id, l] of Object.entries(readJson(LINKS_FILE) || {})) {
  if (/^\d+$/.test(id) && l && typeof l.uuid === 'string' && typeof l.name === 'string') links[id] = l;
}

// nickname -> UUID of the member who registered it with /dc nick.
const nicks = {};
for (const [nick, uuid] of Object.entries(readJson(NICKS_FILE) || {})) if (typeof uuid === 'string') nicks[nick] = uuid;
resolver.setNicks(nicks);

// Discord users who asked not to be mirrored into the game. Only their numeric id is kept.
const optedOut = new Set(arrayOf(readJson(OPTOUT_FILE)).filter((id) => /^\d+$/.test(id)));

// Players who typed "relay opt out" in guild chat: their guild messages are never posted to Discord. Anyone in the
// guild can do it, with or without the mod. Kept as "uuid:<uuid>" (or "name:<name>" when the UUID isn't known).
const relayOptOut = new Set(arrayOf(readJson(RELAY_OPTOUT_FILE)).filter((k) => /^(uuid|name):[\w-]{1,40}$/.test(k)));

// A file that doesn't hold a list counts as empty.
function arrayOf(value) {
  return Array.isArray(value) ? value : [];
}

const saveLinks = () => writeJson(LINKS_FILE, links, 2);

function saveNicks() {
  resolver.setNicks(nicks);
  writeJson(NICKS_FILE, nicks, 2);
}

const saveOptOut = () => writeJson(OPTOUT_FILE, [...optedOut]);
const saveRelayOptOut = () => writeJson(RELAY_OPTOUT_FILE, [...relayOptOut]);

// [discordId, link] of the Discord account linked to this Minecraft UUID, if any.
function linkedByUuid(uuid) {
  return Object.entries(links).find(([, l]) => l.uuid === uuid);
}

module.exports = {
  links, nicks, optedOut, relayOptOut, saveLinks, saveNicks, saveOptOut, saveRelayOptOut, linkedByUuid,
};
