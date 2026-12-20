'use strict';

// Keeps the mod in step with Discord: new messages, edits and deletions, forum posts, and channel changes.
const { Events } = require('discord.js');
const { discord } = require('./discord-client');
const channels = require('./channels');
const { broadcast } = require('./clients');
const { messageParts, hasContent, mentionNames, authorName, reportEmpty, forgetHistory } = require('./messages');
const { forumChanged, forgetForum, forgetStarter } = require('./forums');
const { optedOut } = require('./store');
const { sourceOf } = require('./webhooks');
const { onBridgeMessage } = require('./guild-relay');
const { sendChannels } = require('./server');

// Who a message (or its edit or deletion) goes to: mods whose ranks can see the channel (for a forum post, its forum),
// and for forum posts only mods that understand forums.
const audience = (forum, channelId) => (c) => (forum ? c.forums : true) && channels.canSee(c, forum || channelId);

function onMessageCreate(msg) {
  onBridgeMessage(msg);
  const forum = channels.forumOf(msg.channel);
  if ((!channels.isMirrored(msg.channelId) && !forum) || msg.author.id === discord.user.id) return;
  forgetHistory(msg.channelId);
  if (forum) forgetForum(forum);
  if (optedOut.has(msg.author.id)) return;
  const parts = messageParts(msg);
  if (!hasContent(parts)) return reportEmpty(msg);
  broadcast({
    type: 'discord',
    channel: msg.channelId,
    ...(forum ? { forum } : {}),
    name: authorName(msg),
    ...parts,
    mentions: mentionNames(msg),
    source: sourceOf(msg),
  }, audience(forum, msg.channelId));
}

function onMessageDelete(msg) {
  const mirror = channels.mirrorOf(msg.channelId, msg.channel);
  if (!mirror) return;
  forgetHistory(msg.channelId);
  broadcast({ type: 'delete', channel: msg.channelId, id: msg.id }, audience(mirror.forum, msg.channelId));
}

function onMessageBulkDelete(messages, channel) {
  const mirror = channels.mirrorOf(channel.id, channel);
  if (!mirror) return;
  forgetHistory(channel.id);
  for (const id of messages.keys()) broadcast({ type: 'delete', channel: channel.id, id }, audience(mirror.forum, channel.id));
}

function onMessageUpdate(_old, msg) {
  const mirror = channels.mirrorOf(msg.channelId, msg.channel);
  if (!mirror) return;
  forgetHistory(msg.channelId);
  if (mirror.forum && msg.id === msg.channelId) forgetStarter(msg.id);
  if (msg.partial || !msg.author || msg.author.id === discord.user.id || optedOut.has(msg.author.id)) return;
  const parts = messageParts(msg);
  if (!hasContent(parts)) return;
  broadcast({ type: 'edit', channel: msg.channelId, name: authorName(msg), ...parts }, audience(mirror.forum, msg.channelId));
}

// New, renamed, re-tagged, closed or deleted forum posts.
function onThreadChange(thread) {
  if (channels.forumOf(thread)) forumChanged(thread.parentId);
}

function onThreadDelete(thread) {
  if (!channels.forumOf(thread)) return;
  forgetStarter(thread.id);
  forgetHistory(thread.id);
  forumChanged(thread.parentId);
}

// Channels added, renamed, moved or hidden: rebuilt 2 seconds after the last change, and mods are sent the new list.
let refreshTimer = null;
function scheduleChannelRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(async () => {
    try {
      const before = JSON.stringify(channels.channelsInfo());
      await channels.rebuildChannels();
      if (JSON.stringify(channels.channelsInfo()) !== before) {
        sendChannels();
        console.log('channel list updated');
      }
      // A forum's tags may have changed: forum-aware mods reload its post list.
      for (const id of channels.forumIds()) forumChanged(id);
    } catch (err) {
      console.error('channel refresh failed:', err.message);
    }
  }, 2000);
}

function registerEvents() {
  channels.setRetryHandler(scheduleChannelRefresh);
  discord.on(Events.MessageCreate, onMessageCreate);
  discord.on(Events.MessageDelete, onMessageDelete);
  discord.on(Events.MessageBulkDelete, onMessageBulkDelete);
  discord.on(Events.MessageUpdate, onMessageUpdate);
  discord.on(Events.ThreadCreate, onThreadChange);
  discord.on(Events.ThreadUpdate, (_old, thread) => onThreadChange(thread));
  discord.on(Events.ThreadDelete, onThreadDelete);
  for (const event of [
    Events.ChannelCreate, Events.ChannelUpdate, Events.ChannelDelete, Events.GuildRoleUpdate, Events.GuildRoleDelete,
  ]) {
    discord.on(event, scheduleChannelRefresh);
  }
}

module.exports = { registerEvents };
