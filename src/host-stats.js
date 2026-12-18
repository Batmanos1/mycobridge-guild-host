'use strict';

// When the bot runs inside MycoBridge Guild Host (the desktop app), it tells the app how it's doing every 2 seconds:
// numbers only, never tokens, messages or player data beyond counts. On a server host this does nothing.
const { BOT_VERSION } = require('./version');

function startHostStats() {
  const port = process.parentPort; // Electron's utilityProcess
  const send = port ? (m) => port.postMessage(m) : typeof process.send === 'function' ? (m) => process.send(m) : null;
  if (!send) return;
  const { clients, visitors } = require('./clients');
  const { discord } = require('./discord-client');
  const { guildRoster } = require('./guild');
  const { relayStats } = require('./guild-relay');
  const startedAt = Date.now();
  const tick = () => {
    try {
      let players = 0;
      for (const c of clients) if (c.authed) players += 1;
      send({
        type: 'stats',
        version: BOT_VERSION,
        startedAt,
        discord: discord.isReady(),
        ping: discord.isReady() ? discord.ws.ping : -1,
        server: discord.guilds.cache.first()?.name || '',
        members: guildRoster().ids.size,
        players,
        visitors: visitors.size,
        relay: relayStats(),
        connection: require('./tunnel-link').stats(),
        memory: process.memoryUsage().rss,
      });
    } catch {
      // stats are best effort
    }
  };
  tick();
  setInterval(tick, 2000).unref();
}

module.exports = { startHostStats };
