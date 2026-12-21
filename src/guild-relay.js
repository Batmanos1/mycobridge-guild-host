'use strict';

// ---- guild chat relay ----
// Mods report the guild chat lines they see; each line is posted once to the bridge channel under the sender's name.
const { BRIDGE_CHANNEL_ID, REQUIRE_SENDER_IN_GUILD } = require('./config');
const relay = require('./relay');
const { cleanText, limited, avatarUrl } = require('./util');
const { resolver } = require('./guild');
const { relayOptOut, saveRelayOptOut } = require('./store');
const { discord, isOwn } = require('./discord-client');
const { getHook } = require('./webhooks');
const { broadcast, clients } = require('./clients');
const { messageParts, authorName, forgetHistory } = require('./messages');

const witnesses = new relay.Witnesses();
const stats = { posted: 0, duplicates: 0, unknown: 0, unconfirmed: 0, ignored: 0 };
const totals = { posted: 0, duplicates: 0, unknown: 0, unconfirmed: 0, ignored: 0 };
// A mod that reported a line in the last 10 minutes is relaying: it would have seen any line another mod reports.
const RELAYING_MS = 10 * 60 * 1000;

// Another player's mod (not this account) that is picked to report and is relaying right now.
function otherWitness(ws) {
  const now = Date.now();
  for (const c of clients) {
    if (c !== ws && c.uuid !== ws.uuid && c.reporting && c.readyState === 1 && now - (c.lastLineAt || 0) < RELAYING_MS) return true;
  }
  return false;
}
const unknownNames = new Set();

async function sendGuildPost({ name, uuid, text }) {
  const hook = await getHook(BRIDGE_CHANNEL_ID, 'guild');
  const send = (username) => hook.send({
    username,
    avatarURL: avatarUrl(uuid || name),
    content: text,
    allowedMentions: { parse: [] },
  });
  try {
    await send(name);
  } catch (err) {
    if (err?.status === 400 && /username/i.test(String(err.message))) await send(relay.safeWebhookName(name));
    else throw err;
  }
}

const guildQueue = new relay.SendQueue(sendGuildPost, { max: 200, gapMs: 350, retries: 3 });
guildQueue.onFail = (err) => console.error('relay: gave up on a message after retries:', err.message);

// A line the mod saw in guild chat. Every player who saw it may report it, it is posted once.
function handleGuildLine(ws, data) {
  // No guild chat channel set: guild chat isn't copied to Discord.
  if (!BRIDGE_CHANNEL_ID) return;
  if (limited(`guild:${ws.uuid}`, 20, 5000)) return;
  const shown = cleanText(data.name, 32);
  const text = cleanText(data.message, 1900);
  if (!/^[\w\- ]{1,32}$/.test(shown) || !text) return;

  // The name in chat may be a nickname. Work out the real username and UUID, which also gives the right skin.
  const who = shown.toLowerCase() === ws.name.toLowerCase() ? { uuid: ws.uuid, name: ws.name } : resolver.resolve(shown);
  // The player's own line: their mod can only speak for them. Anything else only from mods picked to report.
  const own = who?.uuid === ws.uuid;
  if (!own && !ws.reporting) {
    stats.ignored += 1;
    return;
  }
  if (!who && REQUIRE_SENDER_IN_GUILD && resolver.hasMembers()) {
    stats.unknown += 1;
    if (unknownNames.size < 20) unknownNames.add(shown);
    return;
  }
  ws.lastLineAt = Date.now();
  const command = text.match(RELAY_OPT_RE);
  const optIn = Boolean(command) && command[1].toLowerCase() === 'in';
  const result = witnesses.report(relay.lineKey(who, shown, text), ws.id, {
    own,
    // Opting someone back in is never taken from one other player's word.
    strict: optIn,
    witnessNeeded: () => otherWitness(ws),
    onDrop: () => {
      stats.unconfirmed += 1;
      console.warn(`relay: a line said to be from ${shown}, reported only by ${ws.name}, wasn't confirmed by another mod: not posted`);
    },
    run: () => {
      const keys = relayOptOutKeys(who, shown);
      if (command) return relayOptCommand(who, shown, keys, !optIn);
      if (keys.some((k) => relayOptOut.has(k))) return;
      stats.posted += 1;
      guildQueue.push({ name: who?.name || shown, uuid: who?.uuid || null, text });
    },
  });
  if (result === 'duplicate') stats.duplicates += 1;
}

// ---- "relay opt out" / "relay opt in", typed in guild chat ----
// The line itself isn't posted. A small notice goes to the bridge channel instead (and to the mod's window, quietly);
// nothing is ever sent to game chat.
const RELAY_OPT_RE = /^relay\s+opt[\s-]?(out|in)[.!]?$/i;
const RELAY_NOTICE_FOOTER = 'Guild chat relay';

function relayOptOutKeys(who, shown) {
  const keys = [`name:${shown.toLowerCase()}`];
  if (who?.uuid) keys.unshift(`uuid:${who.uuid}`);
  if (who?.name) keys.push(`name:${who.name.toLowerCase()}`);
  return [...new Set(keys)];
}

function relayOptCommand(who, shown, keys, out) {
  const was = keys.some((k) => relayOptOut.has(k));
  if (out === was) return; // already so: say nothing
  if (out) relayOptOut.add(keys[0]);
  else for (const k of keys) relayOptOut.delete(k);
  saveRelayOptOut();
  const name = who?.name || shown;
  console.log(`relay: ${name} opted ${out ? 'out' : 'in'}`);
  require('./logs').post('member', `📡 **${name}** opted ${out ? 'out of' : 'back in to'} the guild chat relay`);
  postRelayNotice(name, who?.uuid, out).catch((err) => console.error('relay: could not post the opt notice:', err.message));
}

async function postRelayNotice(name, uuid, out) {
  const channel = await discord.channels.fetch(BRIDGE_CHANNEL_ID);
  const sent = await channel.send({
    embeds: [{
      color: out ? 0xED4245 : 0x57F287,
      author: { name, icon_url: avatarUrl(uuid || name) },
      description: out
        ? `**${name}** opted out of the guild chat relay. Their guild messages won't be posted here.`
        : `**${name}** opted back in to the guild chat relay.`,
      footer: { text: RELAY_NOTICE_FOOTER },
    }],
    allowedMentions: { parse: [] },
  });
  showInModsQuietly(sent);
}

// A message the bot itself posted in the bridge channel (the relay notices), shown in the mod's window like any other
// Discord message, but marked quiet so it never goes to game chat. Only mods that understand "quiet" are sent it live;
// everyone sees it in the channel's history.
function showInModsQuietly(sent) {
  forgetHistory(BRIDGE_CHANNEL_ID);
  broadcast({
    type: 'discord', channel: BRIDGE_CHANNEL_ID, name: authorName(sent), ...messageParts(sent), mentions: [], source: 'bot', quiet: true,
  }, (c) => c.quiet);
}

// ---- the relay notice kept at the bottom of the bridge channel ----
// Posted by the bot itself (not a webhook). A while after anything new is posted in the channel, a fresh copy goes to
// the bottom and the old one is deleted, so there is always exactly one. Mods show it in the window but never in game
// chat.
const STICKY_TITLE = 'Guild chat relay';
const STICKY_TEXT = '- Don\'t want your messages on Discord? Type `relay opt out` in guild chat (works even without the mod), '
  + 'and `relay opt in` to undo it.';
const STICKY_DELAY_MS = 10000;
let stickyId = '';
let stickyTimer = null;
let stickyBusy = false;

function isSticky(m) {
  return isOwn(m) && m.embeds?.[0]?.title === STICKY_TITLE;
}

function scheduleSticky() {
  if (stickyTimer) return;
  stickyTimer = setTimeout(() => {
    stickyTimer = null;
    refreshSticky().catch((err) => console.error('relay notice: could not post it:', err.message));
  }, STICKY_DELAY_MS);
}

async function refreshSticky() {
  if (!BRIDGE_CHANNEL_ID) return;
  if (stickyBusy) return scheduleSticky();
  stickyBusy = true;
  try {
    const channel = await discord.channels.fetch(BRIDGE_CHANNEL_ID);
    if (stickyId && channel.lastMessageId === stickyId) return;
    // Old copies: the one this run posted, and (after a restart) any the bot left near the bottom.
    const old = new Set(stickyId ? [stickyId] : []);
    if (!stickyId) {
      const recent = await channel.messages.fetch({ limit: 50 });
      for (const m of recent.values()) if (isSticky(m)) old.add(m.id);
    }
    const sent = await channel.send({
      embeds: [{ color: 0x5865F2, title: STICKY_TITLE, description: STICKY_TEXT }],
      allowedMentions: { parse: [] },
    });
    stickyId = sent.id;
    showInModsQuietly(sent);
    for (const id of old) await channel.messages.delete(id).catch(() => {});
  } finally {
    stickyBusy = false;
  }
}

// Any new message in the bridge channel (other than the notice itself) moves the notice back to the bottom.
function onBridgeMessage(msg) {
  if (BRIDGE_CHANNEL_ID && msg.channelId === BRIDGE_CHANNEL_ID && !isSticky(msg)) scheduleSticky();
}

// Posts the notice when the bot starts.
function startSticky() {
  refreshSticky().catch((err) => console.error('relay notice: could not post it:', err.message));
}

// ---- upkeep ----
function pruneDuplicates() {
  witnesses.prune();
}

// Once an hour: what the relay did, then the counts start over.
function logRelayStats() {
  const q = guildQueue.stats;
  console.log(`relay (last hour): posted ${stats.posted}, duplicates removed ${stats.duplicates}, `
    + `unknown senders ${stats.unknown}, not confirmed ${stats.unconfirmed}, from mods not picked ${stats.ignored}, `
    + `sent ${q.sent}, failed ${q.failed}, dropped ${q.dropped}`);
  if (unknownNames.size) {
    console.log(`relay: senders I could not match to a guild member (nickname not registered with /dc nick?): ${[...unknownNames].join(', ')}`);
  }
  for (const k of Object.keys(stats)) totals[k] += stats[k];
  stats.posted = 0;
  stats.duplicates = 0;
  stats.unknown = 0;
  stats.unconfirmed = 0;
  stats.ignored = 0;
  unknownNames.clear();
}

// What the relay did since the bot started (for MycoBridge Guild Host's stats).
function relayStats() {
  const out = {};
  for (const k of Object.keys(stats)) out[k] = totals[k] + stats[k];
  return out;
}

module.exports = { handleGuildLine, onBridgeMessage, startSticky, pruneDuplicates, logRelayStats, relayStats };
