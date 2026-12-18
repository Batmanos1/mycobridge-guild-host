'use strict';

// Posting to Discord under a player's name and head: one webhook per channel and kind ("chat" for the mod's
// messages, "guild" for relayed guild chat), found or created once and then reused.
const { discord } = require('./discord-client');
const { avatarUrl } = require('./util');

const hooks = new Map();
// webhook id -> kind, so the mod can tell which messages came through which webhook.
const hookKinds = new Map();

async function getHook(channelId, kind) {
  const key = `${channelId}:${kind}`;
  if (hooks.has(key)) return hooks.get(key);
  const channel = await discord.channels.fetch(channelId);
  const wanted = `Sporax ${kind}`;
  const existing = (await channel.fetchWebhooks()).find(
    (h) => h.name === wanted && h.owner?.id === discord.user.id,
  );
  const hook = existing || (await channel.createWebhook({ name: wanted }));
  hooks.set(key, hook);
  hookKinds.set(hook.id, kind);
  return hook;
}

// extra: { threadId } to reply in a forum post, or { threadName, appliedTags } to start a new one.
async function postAs(channelId, name, text, kind, avatarKey = name, extra = {}) {
  const hook = await getHook(channelId, kind);
  return hook.send({
    username: name,
    avatarURL: avatarUrl(avatarKey),
    content: text,
    allowedMentions: { parse: [] },
    ...extra,
  });
}

// "guild", "chat" or "user" (a person, a bot or someone else's webhook).
const sourceOf = (msg) => hookKinds.get(msg.webhookId) || 'user';

module.exports = { getHook, postAs, sourceOf };
