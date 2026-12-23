'use strict';

// Linking a Discord account to a Minecraft account: /link gives a code, /dc link <code> in game finishes it.
const crypto = require('crypto');
const { LINKED_ROLE_ID, LINK_TTL_MS, CODE_ALPHABET } = require('./config');
const { bridge } = require('./discord-client');
const { sendIfOpen } = require('./util');

// code -> { discordId, expires, interaction }
const pendingLinks = new Map();

function newCode() {
  let code = '';
  for (let n = 0; n < 6; n += 1) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

function cleanPending() {
  const now = Date.now();
  for (const [code, p] of pendingLinks) if (p.expires < now) pendingLinks.delete(code);
}

// A fresh code for this Discord user (replacing any earlier one), valid for 10 minutes. interaction is the /link
// command to answer once linked; null when the code came from the website.
function startLink(discordId, interaction = null) {
  cleanPending();
  for (const [code, p] of pendingLinks) if (p.discordId === discordId) pendingLinks.delete(code);
  const code = newCode();
  pendingLinks.set(code, { discordId, expires: Date.now() + LINK_TTL_MS, interaction });
  return code;
}

// The pending link for a code typed in game (used up), or null when it is unknown or expired.
function takePending(code) {
  const pending = pendingLinks.get(code);
  if (!pending || pending.expires < Date.now()) return null;
  pendingLinks.delete(code);
  return pending;
}

async function setRole(discordId, add) {
  if (!LINKED_ROLE_ID || !bridge.guild) return;
  try {
    const member = await bridge.guild.members.fetch(discordId);
    if (add) await member.roles.add(LINKED_ROLE_ID);
    else await member.roles.remove(LINKED_ROLE_ID);
  } catch (err) {
    console.error('role update failed:', err.message);
  }
}

function roleName() {
  if (!LINKED_ROLE_ID || !bridge.guild) return '';
  return bridge.guild.roles.cache.get(LINKED_ROLE_ID)?.name || '';
}

// The answer the mod shows under its text box (linking, nicknames, and sending errors).
function linkReply(ws, ok, message) {
  sendIfOpen(ws, { type: 'linkResult', ok, message });
}

module.exports = { cleanPending, startLink, takePending, setRole, roleName, linkReply };
