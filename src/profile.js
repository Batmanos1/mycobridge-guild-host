'use strict';

// The bot's look on Discord, chosen by whoever hosts it: its name, profile picture, About me, online status and
// activity ("Playing …", "Watching …"). All optional (.env, or Settings > Bot profile in the desktop app); left empty,
// Discord keeps what was set in the Developer Portal.
//
// Credit: on guild bots, "Using MycoBridge by MycoRealm [MYCR]" stays as the last line of the bot's About me, under
// the owner's own text, and as the small line under its activity. Everything else is the owner's to choose.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ActivityType, Routes } = require('discord.js');
const config = require('./config');

const CREDIT = 'Using MycoBridge by MycoRealm [MYCR]';
const STATE_FILE = path.join(config.DATA, 'bot-profile.json');

const TYPES = {
  playing: ActivityType.Playing,
  watching: ActivityType.Watching,
  listening: ActivityType.Listening,
  competing: ActivityType.Competing,
  streaming: ActivityType.Streaming,
  custom: ActivityType.Custom,
};
const STATUSES = new Set(['online', 'idle', 'dnd', 'invisible']);
const clean = (v, max) => String(v || '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function writeState(s) {
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2), { mode: 0o600 }); } catch { /* best effort */ }
}

// The activity and status from the settings.
function presence() {
  const env = process.env;
  const type = String(env.BOT_ACTIVITY_TYPE || '').trim().toLowerCase();
  const text = clean(env.BOT_ACTIVITY_TEXT, 120);
  const status = STATUSES.has(String(env.BOT_STATUS || '').trim().toLowerCase()) ? env.BOT_STATUS.trim().toLowerCase() : 'online';
  const credit = !config.IS_SPORAX;
  const activities = [];
  if (type === 'custom' && text) {
    activities.push({ type: ActivityType.Custom, name: 'Custom Status', state: text });
  } else if (TYPES[type] !== undefined && text) {
    const a = { type: TYPES[type], name: text };
    // Streaming shows as "Live" only with a Twitch or YouTube link.
    const url = String(env.BOT_ACTIVITY_URL || '').trim();
    if (type === 'streaming' && /^https:\/\/(www\.)?(twitch\.tv|youtube\.com)\/[^\s]{1,200}$/.test(url)) a.url = url;
    if (credit) a.state = CREDIT;
    activities.push(a);
  } else if (credit && type !== 'none') {
    // Nothing chosen: the credit is the bot's status.
    activities.push({ type: ActivityType.Custom, name: 'Custom Status', state: CREDIT });
  }
  return { status, activities };
}

// About me: the owner's text (BOT_ABOUT, or what's in the Developer Portal), with the credit as its last line.
async function applyAbout(discord) {
  if (config.IS_SPORAX) return;
  const app = await discord.rest.get(Routes.currentApplication());
  const current = String(app?.description || '');
  const own = (process.env.BOT_ABOUT !== undefined && process.env.BOT_ABOUT.trim()
    ? clean(process.env.BOT_ABOUT.replace(/\\n/g, '\n'), 400)
    : current.split(CREDIT).join('')).trim();
  const room = 400 - CREDIT.length - 2;
  const wanted = own ? `${own.slice(0, room).trim()}\n\n${CREDIT}` : CREDIT;
  if (wanted !== current) {
    await discord.rest.patch(Routes.currentApplication(), { body: { description: wanted } });
    console.log('Bot profile: About me updated (your text, with the MycoBridge credit at the bottom).');
  }
}

// Name and picture: changed only when the setting changes (Discord allows few changes per hour).
async function applyNameAndAvatar(discord) {
  const state = readState();
  const name = clean(process.env.BOT_NAME, 32);
  if (name && name.length >= 2 && name !== discord.user.username && name !== state.name) {
    try {
      await discord.user.setUsername(name);
      state.name = name;
      console.log(`Bot profile: name set to ${name}.`);
    } catch (e) {
      console.error(`Bot profile: couldn't change the name (${e.message}). Discord allows only a few changes per hour.`);
    }
  }
  const file = String(process.env.BOT_AVATAR || '').trim();
  if (file) {
    const full = path.resolve(config.DATA, file);
    try {
      const st = fs.statSync(full);
      if (!/\.(png|jpe?g|gif|webp)$/i.test(full) || st.size > 8 * 1024 * 1024) throw new Error('use a png, jpg, gif or webp under 8 MB');
      const bytes = fs.readFileSync(full);
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      if (hash !== state.avatar) {
        await discord.user.setAvatar(bytes);
        state.avatar = hash;
        console.log('Bot profile: profile picture updated.');
      }
    } catch (e) {
      console.error(`Bot profile: couldn't set the profile picture from ${file} (${e.message}).`);
    }
  }
  writeState(state);
}

async function applyProfile(discord) {
  try {
    discord.user.setPresence(presence());
  } catch (e) {
    console.error(`Bot profile: couldn't set the activity (${e.message}).`);
  }
  await applyNameAndAvatar(discord);
  try {
    await applyAbout(discord);
  } catch (e) {
    console.error(`Bot profile: couldn't update About me (${e.message}).`);
  }
}

module.exports = { applyProfile, presence, CREDIT };
