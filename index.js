// MycoBridge guild bot: mirrors Discord channels into the MycoBridge Minecraft mod, and relays guild chat back to Discord.
// This file starts everything; the bot itself is in src/ (see the top of each file for what it does).
require('dotenv').config();

// The data first (from disk, or MongoDB when that has a newer copy), then the bot, whose modules load it.
require('./src/datastore').init().then(() => require('./src/start'));
