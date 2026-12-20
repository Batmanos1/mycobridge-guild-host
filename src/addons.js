'use strict';

// Optional add-ons, one folder each in ../addons/ (for example addons/raid-event). Only Sporax loads them: guild bots
// have no addons folder, and this does nothing for them even if one is there. Removing a folder turns that add-on off.
// An add-on exports any of: COMMAND (a slash command), handle(interaction) -> true when it was its own, restore(client).
const fs = require('fs');
const path = require('path');
const { IS_SPORAX } = require('./config');

const DIR = path.join(__dirname, '..', 'addons');
const loaded = [];

if (IS_SPORAX && fs.existsSync(DIR)) {
  for (const name of fs.readdirSync(DIR).sort()) {
    if (!/^[a-z0-9-]+$/.test(name) || !fs.existsSync(path.join(DIR, name, 'index.js'))) continue;
    try {
      loaded.push({ name, mod: require(path.join(DIR, name)) });
      console.log(`add-on loaded: ${name}`);
    } catch (err) {
      console.error(`add-on ${name} could not be loaded:`, err.message);
    }
  }
}

// Slash commands the add-ons add (registered together with the bot's own).
const commands = () => loaded.map((a) => a.mod.COMMAND).filter(Boolean);

// Gives an interaction to each add-on until one takes it. Only in the bot's own server.
async function handle(interaction, serverId) {
  if (!loaded.length || !serverId || interaction.guildId !== serverId) return false;
  for (const a of loaded) {
    if (typeof a.mod.handle !== 'function') continue;
    try {
      if (await a.mod.handle(interaction)) return true;
    } catch (err) {
      console.error(`add-on ${a.name}:`, err.message);
    }
  }
  return false;
}

// Once Discord is ready: add-ons pick up what they were doing before a restart (timers of running events).
function restore(client) {
  for (const a of loaded) {
    if (typeof a.mod.restore !== 'function') continue;
    try {
      a.mod.restore(client);
    } catch (err) {
      console.error(`add-on ${a.name}:`, err.message);
    }
  }
}

module.exports = { commands, handle, restore };
