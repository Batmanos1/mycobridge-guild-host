'use strict';

// Forum (and media) channels: the list of posts the mod shows, cached briefly.
const { ChannelFlags, SnowflakeUtil } = require('discord.js');
const { cleanText, shared, mapLimit, sweep } = require('./util');
const { discord } = require('./discord-client');
const { FORUM_TYPES } = require('./channels');
const { broadcast, toForumMods } = require('./clients');
const { authorName } = require('./messages');
const { links, optedOut } = require('./store');

const MAX_POSTS = 50;
const FORUM_CACHE_MS = 60000;
const STARTER_CACHE_MS = 30 * 60 * 1000;

// A post's first message, cached: it gives the post's author and the preview line in the post list.
const starterCache = new Map();
async function starterOf(thread) {
  const hit = starterCache.get(thread.id);
  if (hit && Date.now() - hit.at < STARTER_CACHE_MS) return hit.value;
  const msg = await thread.fetchStarterMessage().catch(() => null);
  const value = msg
    ? { authorId: msg.author?.id ?? '', name: authorName(msg), preview: cleanText(msg.cleanContent, 160) }
    : null;
  starterCache.set(thread.id, { at: Date.now(), value });
  if (starterCache.size > 1000) starterCache.delete(starterCache.keys().next().value);
  return value;
}

const forumCache = new Map();

async function forumListing(forumId) {
  const hit = forumCache.get(forumId);
  if (hit && Date.now() - hit.at < FORUM_CACHE_MS) return hit.data;
  return shared(`forum:${forumId}`, () => fetchForumListing(forumId));
}

async function fetchForumListing(forumId) {
  const forum = await discord.channels.fetch(forumId);
  if (!FORUM_TYPES.has(forum.type)) throw new Error('not a forum');
  const threads = new Map();
  const active = await forum.threads.fetchActive();
  for (const t of active.threads.values()) if (t.parentId === forumId) threads.set(t.id, t);
  const archived = await forum.threads.fetchArchived({ type: 'public', limit: 30 }).catch(() => null);
  if (archived) for (const t of archived.threads.values()) if (t.parentId === forumId && !threads.has(t.id)) threads.set(t.id, t);

  const lastActive = (t) => (t.lastMessageId ? SnowflakeUtil.timestampFrom(t.lastMessageId) : t.createdTimestamp) || 0;
  const pinned = (t) => Boolean(t.flags?.has(ChannelFlags.Pinned));
  const list = [...threads.values()]
    .sort((a, b) => Number(pinned(b)) - Number(pinned(a)) || lastActive(b) - lastActive(a))
    .slice(0, MAX_POSTS);
  // Up to 50 first messages to look up: a few at a time rather than one after another.
  const starters = await mapLimit(list, 5, starterOf);
  const posts = [];
  list.forEach((t, n) => {
    const starter = starters[n];
    const ownerId = starter?.authorId || t.ownerId;
    if (optedOut.has(ownerId)) return;
    posts.push({
      id: t.id,
      name: cleanText(t.name, 100),
      author: starter?.name ?? links[t.ownerId]?.name ?? t.guild.members.cache.get(t.ownerId)?.displayName ?? '',
      preview: starter?.preview ?? '',
      tags: [...(t.appliedTags || [])],
      created: Math.floor((t.createdTimestamp || 0) / 1000),
      active: Math.floor(lastActive(t) / 1000),
      count: t.messageCount ?? 0,
      archived: Boolean(t.archived),
      locked: Boolean(t.locked),
      pinned: pinned(t),
    });
  });
  const data = {
    tags: (forum.availableTags || []).map((tag) => ({ id: tag.id, name: cleanText(tag.name, 40), moderated: Boolean(tag.moderated) })),
    requireTag: Boolean(forum.flags?.has(ChannelFlags.RequireTag)),
    sort: forum.defaultSortOrder === 1 ? 'created' : 'active',
    posts,
  };
  forumCache.set(forumId, { at: Date.now(), data });
  return data;
}

// Tells forum-aware mods a forum's post list changed (new post, rename, tags, archived...), so they can reload it.
function forumChanged(forumId) {
  forumCache.delete(forumId);
  broadcast({ type: 'forumChanged', channel: forumId }, toForumMods);
}

// A new message in a post: the post list (its activity and count) is fetched fresh next time.
const forgetForum = (forumId) => forumCache.delete(forumId);
// A post's first message was edited or the post deleted.
const forgetStarter = (threadId) => starterCache.delete(threadId);

function sweepForums(now) {
  sweep(forumCache, now, FORUM_CACHE_MS);
  sweep(starterCache, now, STARTER_CACHE_MS);
}

module.exports = { forumListing, forumChanged, forgetForum, forgetStarter, sweepForums };
