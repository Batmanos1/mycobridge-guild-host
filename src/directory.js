'use strict';

// The guild bot list and guild pills live on Sporax (MycoBridge's own bot) only. A guild's bot has neither: these
// answers are what Sporax's code gives when they are off.
const { GUILD_NAME, GUILD_PREFIX, PUBLIC_URL } = require('./config');
const { sendIfOpen } = require('./util');

const enabled = () => false;
const urlOf = (guild) => (String(guild ?? '').trim().toLowerCase() === GUILD_NAME.toLowerCase() ? PUBLIC_URL : '');
const tunnelListed = () => false;
const onWhereIs = (ws) => sendIfOpen(ws, { type: 'guildBot', guild: '', url: '', off: true });
const onRegisterBot = (ws) => sendIfOpen(ws, { type: 'registerResult', ok: false, message: 'This bot doesn\'t keep the guild bot list.' });
const onGuildPill = (ws) => sendIfOpen(ws, { type: 'guildPillResult', ok: false, message: 'This bot doesn\'t keep guild pills.' });
const sendPillsTo = () => {};
const sendPillsAll = () => {};
const lookUpVisitor = async () => {};
const visitorGuild = () => null;

module.exports = { enabled, urlOf, tunnelListed, onWhereIs, onRegisterBot, onGuildPill, sendPillsTo, sendPillsAll, lookUpVisitor, visitorGuild, OWN: { name: GUILD_NAME, prefix: GUILD_PREFIX } };
