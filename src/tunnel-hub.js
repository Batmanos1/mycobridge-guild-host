'use strict';

// Connecting through Sporax is Sporax's job (its own tunnel-hub.js). A guild's bot only ever connects to it, as a
// guild bot (tunnel-link.js), and never passes on anyone else's players.
const enabled = () => false;
const handles = () => false;
const upgrade = (req, socket) => socket.destroy();
const heartbeat = () => {};
const revalidate = () => {};
const stats = () => ({ hosts: 0, games: 0 });

module.exports = { enabled, handles, upgrade, heartbeat, revalidate, stats };
