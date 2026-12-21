'use strict';

// Starts the bot. index.js loads this once the data is ready (datastore.init), as the modules below load theirs
// when they are required.
const { Events, version } = require('discord.js');
const config = require('./config');
const { GUILD_NAME, GUILD_PREFIX, BRIDGE_CHANNEL_ID, GUILD_REFRESH_MS } = config;
const { discord, bridge } = require('./discord-client');
const channels = require('./channels');
const { refreshGuild, guildRoster } = require('./guild');
const { electReporters } = require('./clients');
const { getHook } = require('./webhooks');
const { startSticky, pruneDuplicates, logRelayStats } = require('./guild-relay');
const { onInteraction, registerCommands } = require('./commands');
const { startServer, heartbeat, enforceMembership } = require('./server');
const { registerEvents } = require('./events');
const { setupCatalogue, onThreadCreate, onThreadUpdate, onThreadDelete } = require('./catalogue');

process.on('unhandledRejection', (err) => console.error(err));

// Memory running high: drop the caches that can be fetched again (pictures, message history, forum post lists).
const { onLowMemory } = require('./datastore');
const addons = require('./addons');
const logs = require('./logs');
const gameLogs = require('./game-logs');
const { sweepImages } = require('./images');
const { sweepHistory } = require('./messages');
const { sweepForums } = require('./forums');
onLowMemory(() => {
  sweepImages(Infinity);
  sweepHistory(Infinity);
  sweepForums(Infinity);
});

// Discord is logged in once the server is ready; through Sporax, only while this is the one running copy of the bot.
startServer({
  start: () => discord.login(config.DISCORD_TOKEN).catch((err) => console.error('Discord login failed:', err.message)),
  stop: () => discord.destroy(),
});

// Every 15 seconds: who relays guild chat, and forget old duplicate checks.
setInterval(() => {
  electReporters();
  pruneDuplicates();
}, 15000);
setInterval(logRelayStats, 60 * 60 * 1000);
setInterval(enforceMembership, GUILD_REFRESH_MS);
setInterval(heartbeat, 30000);

registerEvents();
discord.on(Events.InteractionCreate, onInteraction);
// Add-ons (Sporax only, see src/addons.js) get their own commands, buttons and forms, in this bot's server only.
discord.on(Events.InteractionCreate, (i) => addons.handle(i, bridge.guild?.id).catch((err) => console.error('add-ons:', err.message)));
// Themes shared, renamed, re-tagged or deleted in the catalogue forum.
// Posts made by hand on Discord are removed: themes are shared from the mod only.
discord.on(Events.ThreadCreate, onThreadCreate);
discord.on(Events.ThreadUpdate, onThreadUpdate);
discord.on(Events.ThreadDelete, onThreadDelete);

// The Discord server the bot works in: the guild chat channel's, or without one, the only server the bot is in.
async function findServer() {
  if (BRIDGE_CHANNEL_ID) {
    try {
      bridge.guild = (await discord.channels.fetch(BRIDGE_CHANNEL_ID)).guild;
    } catch (err) {
      console.error(`Could not read the guild chat channel (${BRIDGE_CHANNEL_ID}). Check the ID, and that the bot can see it.`, err.message);
    }
    return;
  }
  const servers = discord.guilds.cache;
  if (servers.size === 1) bridge.guild = servers.first();
  else if (!servers.size) console.warn('The bot isn\'t in a Discord server yet: add it to yours (the app\'s Get started page has a button).');
  else console.error('The bot is in more than one Discord server. Set the guild chat channel, or remove the bot from the servers it isn\'t for.');
  if (!bridge.guild) return;
  console.log(`Discord server: ${bridge.guild.name} (no guild chat channel set, so guild chat isn't copied to Discord)`);
}

async function registerIn(guild) {
  if (!guild) return;
  try {
    await registerCommands(guild);
  } catch (err) {
    console.error('Could not register slash commands. Invite the bot with the applications.commands scope.', err.message);
  }
}

// Added to its server after it started (with no guild chat channel set): it's picked up straight away.
discord.on(Events.GuildCreate, async () => {
  if (bridge.guild || BRIDGE_CHANNEL_ID) return;
  await findServer();
  if (!bridge.guild) return;
  await channels.rebuildChannels();
  await registerIn(bridge.guild);
});

discord.once(Events.ClientReady, async () => {
  console.log(`discord.js ${version} (needs 14.19 or newer for app cards)`);
  console.log(config.TUNNEL
    ? `${discord.user.username} online, members connect through Sporax`
    : `${discord.user.username} online, ws on port ${config.PORT}`);
  require('./version').startUpdateChecks();
  await require('./profile').applyProfile(discord);
  await findServer();
  await channels.rebuildChannels();
  await registerIn(bridge.guild);
  addons.restore(discord);
  logs.restore(discord);
  gameLogs.start();
  logs.post('bot', `🟢 Started · ${config.IS_SPORAX ? 'Sporax' : 'guild bot'} ${require('./version').BOT_VERSION}`);
  startSticky();
  await setupCatalogue();
  try {
    if (BRIDGE_CHANNEL_ID) await getHook(BRIDGE_CHANNEL_ID, 'guild');
    for (const id of channels.channelIds()) if (!channels.isReadOnly(id)) await getHook(id, 'chat');
  } catch (err) {
    console.error('Could not set up webhooks. Give the bot the Manage Webhooks permission.', err.message);
  }
});

refreshGuild()
  .then(() => console.log(`${GUILD_NAME} [${GUILD_PREFIX}]: ${guildRoster().ids.size} members loaded`))
  .catch((err) => console.error('Could not load the guild member list:', err.message));

// Inside MycoBridge Guild Host (the desktop app): report stats to it from the start, also while Discord connects.
require('./host-stats').startHostStats();

