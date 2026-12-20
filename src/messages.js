'use strict';

// Turns Discord messages into what the mod shows: text, embeds, app cards, files and pictures. Also the short-lived
// cache of each channel's recent messages.
const { cleanContent, MessageType } = require('discord.js');
const { cleanText, cleanBlock, safeUrl, shared, sweep } = require('./util');
const { previewUrl, gifSource, directGifs, sizeOk, rememberImages } = require('./images');
const { isMirrored, forumOf, threadOf } = require('./channels');
const { links, optedOut } = require('./store');
const { discord } = require('./discord-client');

function embedText(e) {
  const out = {
    title: cleanBlock(e.title, 256),
    url: safeUrl(e.url),
    description: cleanBlock(e.description, 4096),
    color: Number.isInteger(e.color) ? e.color : -1,
    author: cleanBlock(e.author?.name || e.provider?.name, 256),
    footer: cleanBlock(e.footer?.text, 512),
    timestamp: e.timestamp ? Math.floor(Number(e.timestamp) / 1000) || Math.floor(Date.parse(e.timestamp) / 1000) || 0 : 0,
    fields: (e.fields || []).slice(0, 10).map((f) => ({
      name: cleanBlock(f.name, 256),
      value: cleanBlock(f.value, 1024),
    })),
  };
  return out.title || out.description || out.author || out.footer || out.fields.length ? out : null;
}

// An embed's thumbnail (top right) and large image (bottom) stay inside that embed. Pictures that
// come from attachments, or from embeds with no text at all, are shown under the message.
// Newer apps (Dernal, for one) send "Components V2" cards instead of embeds. They have no msg.embeds, so
// each card is turned into the same shape as an embed: text, accent colour, a thumbnail and a big picture.
function cardsFrom(msg) {
  // Each container (type 17) is one card; loose top-level text, sections and galleries form one more card.
  const groups = [];
  let loose = null;
  for (const top of msg.components || []) {
    const root = top.toJSON?.() ?? top;
    if (root.type === 17) groups.push({ color: root.accent_color, nodes: [root] });
    else if ([9, 10, 11, 12, 14].includes(root.type)) {
      if (!loose) groups.push((loose = { color: undefined, nodes: [] }));
      loose.nodes.push(root);
    }
  }
  const cards = [];
  for (const group of groups) {
    const lines = [];
    const media = [];
    const walk = (n) => {
      if (!n) return;
      if (n.type === 10) lines.push(String(n.content ?? ''));
      else if (n.type === 14) lines.push('');
      else if (n.type === 11) media.push({ thumb: true, m: n.media });
      else if (n.type === 12) for (const item of n.items || []) media.push({ thumb: false, m: item.media });
      for (const child of n.components || []) walk(child);
      walk(n.accessory);
    };
    group.nodes.forEach(walk);
    const text = lines
      .join('\n')
      .split('\n')
      .map((l) => l.replace(/^\s*#{1,3}\s+(.*)$/, '**$1**').replace(/^\s*-#\s+/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
    const pic = (x) => (x?.m ? { proxyURL: x.m.proxy_url, url: x.m.url, width: x.m.width, height: x.m.height } : null);
    cards.push({
      text: cleanBlock(text, 4096),
      color: Number.isInteger(group.color) ? group.color : -1,
      thumb: pic(media.find((x) => x.thumb)),
      image: pic(media.find((x) => !x.thumb)),
    });
  }
  return cards;
}

// Like msg.cleanContent, but mentions of channels the mod shows stay as <#id>, so the mod can show them as "#name"
// and open them on click. Other channels, users and roles are written out as names, as before.
function contentFor(msg) {
  // Discord's notice for a thread started without a message: its content is just the thread's name.
  if (msg.type === MessageType.ThreadCreated) return 'started a thread';
  const raw = msg.content ?? '';
  if (!raw.includes('<#')) return msg.cleanContent;
  const kept = [];
  const marked = raw.replace(/<#(\d{15,20})>/g, (all, id) => (isMirrored(id) ? `\u0000${kept.push(all) - 1}\u0000` : all));
  if (!kept.length) return msg.cleanContent;
  return cleanContent(marked, msg.channel).replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

// The public thread started on a message, as the card shown under it: name, message count, locked and closed.
// Only for threads in a mirrored channel (never private threads, never a forum post's own first message). A thread
// started without a message gets its card under Discord's "started a thread" notice, which points to it.
function startedThreadId(msg) {
  return msg.type === MessageType.ThreadCreated ? msg.reference?.channelId ?? null : null;
}

function threadCard(msg, thread = null) {
  const started = startedThreadId(msg);
  const id = started ?? msg.id;
  const t = thread ?? (started ? discord.channels.cache.get(started) : null)
    ?? msg.thread ?? (msg.hasThread ? discord.channels.cache.get(msg.id) : null);
  if (!t || t.id !== id || threadOf(t) !== msg.channelId) return null;
  return {
    id: t.id,
    name: cleanText(t.name, 100) || 'Thread',
    count: Number.isInteger(t.messageCount) ? t.messageCount : 0,
    locked: Boolean(t.locked),
    archived: Boolean(t.archived),
  };
}

function messageParts(msg) {
  const snapshots = [...(msg.messageSnapshots?.values?.() ?? [])];
  const sources = [msg, ...snapshots];
  let text = cleanBlock(contentFor(msg), 4000);
  for (const snap of snapshots) {
    const quoted = cleanBlock(snap.content, 1000);
    if (quoted) text += `${text ? '\n' : ''}> forwarded: ${quoted}`;
  }

  const urls = [];
  // anims[i] says where an animated version of picture i can be found (see gifSource), or is null.
  const anims = [];
  const ref = (img, name, anim = gifSource(img)) => {
    const url = img?.proxyURL || img?.url;
    if (!url || urls.length >= 8 || !previewUrl(url)) return null;
    // A picture Discord says is huge is only shown as its still preview (which Discord shrinks): mods download GIFs
    // themselves, and older mods would try to make room for the whole size.
    if (anim && (img.width || img.height) && !sizeOk(img.width | 0, img.height | 0)) anim = null;
    urls.push(url);
    anims.push(anim);
    // u = small preview, L = large copy, g = GIFs to try: the mod downloads these itself (older mods ignore them).
    // a = an animated version only the bot can make (KLIPY), so the mod asks the bot for that one.
    const gifs = directGifs(anim);
    return {
      i: urls.length - 1, w: img.width | 0, h: img.height | 0, name: cleanText(name, 60),
      u: previewUrl(url), L: previewUrl(url, true), g: gifs, a: !!anim && !gifs.length,
    };
  };
  const embeds = [];
  const images = [];
  const files = [];
  for (const s of sources) {
    for (const a of s.attachments?.values() ?? []) {
      if (files.length < 5) files.push(cleanText(a.name, 60));
      if (String(a.contentType || '').startsWith('image/')) {
        const r = ref(a, a.name);
        if (r) images.push(r);
      }
    }
    for (const e of s.embeds || []) {
      // A GIF-site link (Tenor, Giphy, KLIPY...) shows as the GIF itself, like in Discord, not as a link card.
      const gifv = e.data?.type === 'gifv';
      const body = gifv ? null : embedText(e);
      if (!body) {
        const r = ref(e.image || e.thumbnail, e.title || (gifv ? 'gif' : 'image'), gifv ? gifSource(null, e) : undefined);
        if (r) images.push(r);
        // Discord hides the link when the message is nothing but the GIF's link.
        if (r && gifv && s === msg && text.trim() === String(e.url || '').trim()) text = '';
      } else if (embeds.length < 4) {
        embeds.push({ ...body, thumb: ref(e.thumbnail, 'thumbnail'), image: ref(e.image, e.title || 'image') });
      }
    }
    for (const card of cardsFrom(s)) {
      if (card.text && embeds.length < 4) {
        embeds.push({
          title: '', url: '', description: card.text, color: card.color, author: '', footer: '', timestamp: 0, fields: [],
          thumb: ref(card.thumb, 'thumbnail'), image: ref(card.image, 'image'),
        });
      } else {
        const r = ref(card.image || card.thumb, 'image');
        if (r) images.push(r);
      }
    }
  }
  rememberImages(msg.id, { channel: msg.channelId, urls, anims });
  const thread = threadCard(msg);
  return { id: msg.id, message: text, embeds, files, images, ...(thread ? { thread } : {}) };
}

// The mod accepts about 400 KB at a time, so a long history keeps its newest messages.
// (Same as checking JSON.stringify(messages).length after each removal, without serializing the list every time.)
function trimPayload(messages, maxBytes = 300000) {
  if (messages.length < 2) return;
  const sizes = messages.map((m) => JSON.stringify(m).length);
  // "[" + the messages joined by "," + "]"
  let total = sizes.reduce((sum, n) => sum + n, 0) + messages.length + 1;
  while (messages.length > 1 && total > maxBytes) {
    total -= sizes.shift() + 1;
    messages.shift();
  }
}

function hasContent(parts) {
  return Boolean(parts.message || parts.embeds.length || parts.files.length || parts.images.length || parts.thread);
}

// Minecraft names of linked players who were @mentioned, so their mod can show a notification.
function mentionNames(msg) {
  const names = [];
  for (const user of msg.mentions?.users?.values() ?? []) {
    const name = links[user.id]?.name;
    if (name && names.length < 20) names.push(name);
  }
  return names;
}

function authorName(msg) {
  return links[msg.author.id]?.name ?? msg.member?.displayName ?? msg.author.username;
}

// When a message ends up with nothing to show, say what it contained, once per channel, so missing cards or
// embeds can be traced without guessing.
const emptyWarned = new Set();
function reportEmpty(msg) {
  // Discord's own notices (like the one opening a thread) have nothing to show on purpose.
  if (msg.system || emptyWarned.has(msg.channelId)) return;
  emptyWarned.add(msg.channelId);
  const types = (msg.components || []).map((c) => (c.toJSON?.() ?? c).type);
  console.log(`nothing to show for message ${msg.id} in channel ${msg.channelId} from ${msg.author?.username}: `
    + `flags=${msg.flags?.bitfield ?? 0} content=${(msg.content || '').length} chars embeds=${msg.embeds?.length ?? 0} `
    + `components=[${types.join(',')}] attachments=${msg.attachments?.size ?? 0}`);
}

// ---- history ----
// Recent messages, cached for a minute so many players connecting don't each hit Discord's API.
const HISTORY_CACHE_MS = 60000;
const historyCache = new Map();

async function historyFor(channelId) {
  const hit = historyCache.get(channelId);
  if (hit && Date.now() - hit.at < HISTORY_CACHE_MS) return hit.messages;
  return shared(`history:${channelId}`, () => fetchHistory(channelId));
}

async function fetchHistory(channelId) {
  const ch = await discord.channels.fetch(channelId);
  const fetched = await ch.messages.fetch({ limit: 20 });
  const list = [...fetched.values()].reverse();
  // Closed threads aren't kept by discord.js, so a message whose thread isn't known yet has it looked up (once: it is
  // kept afterwards), so its card still shows.
  const threadIds = list.map((m) => startedThreadId(m) ?? (m.hasThread ? m.id : null)).filter(Boolean);
  await Promise.all(threadIds.filter((id) => !discord.channels.cache.has(id))
    .map((id) => discord.channels.fetch(id).catch(() => null)));
  // A forum post always opens with its first message, even when more than 20 replies came after it.
  if (forumOf(ch) && !fetched.has(ch.id)) {
    const starter = await ch.fetchStarterMessage().catch(() => null);
    if (starter) list.unshift(starter);
  }
  const messages = list
    .filter((m) => !optedOut.has(m.author.id))
    .map((m) => {
      const parts = { name: authorName(m), ...messageParts(m) };
      if (!hasContent(parts)) reportEmpty(m);
      return parts;
    })
    .filter(hasContent);
  trimPayload(messages);
  historyCache.set(channelId, { at: Date.now(), messages });
  return messages;
}

// A channel's (or forum post's) history changed: the next request fetches it fresh.
const forgetHistory = (channelId) => historyCache.delete(channelId);
const forgetAllHistory = () => historyCache.clear();
const sweepHistory = (now) => sweep(historyCache, now, HISTORY_CACHE_MS);

module.exports = {
  threadCard,
  messageParts, hasContent, mentionNames, authorName, reportEmpty,
  historyFor, forgetHistory, forgetAllHistory, sweepHistory,
};
