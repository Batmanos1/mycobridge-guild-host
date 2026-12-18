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
// Themes shared, renamed, re-tagged or deleted in the catalogue forum.
// Posts made by hand on Discord are removed: themes are shared from the mod only.
discord.on(Events.ThreadCreate, onThreadCreate);
discord.on(Events.ThreadUpdate, onThreadUpdate);
discord.on(Events.ThreadDelete, onThreadDelete);

discord.once(Events.ClientReady, async () => {
  console.log(`discord.js ${version} (needs 14.19 or newer for app cards)`);
  console.log(config.TUNNEL
    ? `${discord.user.username} online, members connect through Sporax`
    : `${discord.user.username} online, ws on port ${config.PORT}`);
  require('./version').startUpdateChecks();
  await require('./profile').applyProfile(discord);
  await channels.rebuildChannels();
  try {
    const bridgeChannel = await discord.channels.fetch(BRIDGE_CHANNEL_ID);
    bridge.guild = bridgeChannel.guild;
    await registerCommands(bridge.guild);
  } catch (err) {
    console.error('Could not register slash commands. Invite the bot with the applications.commands scope.', err.message);
  }
  startSticky();
  await setupCatalogue();
  try {
    await getHook(BRIDGE_CHANNEL_ID, 'guild');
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

