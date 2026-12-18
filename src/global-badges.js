'use strict';

// Global badges are made on Sporax (MycoBridge's own bot) only, and players' games get them from there. A guild's
// bot has none: these answers are what Sporax's code gives when they are off.
const { sendIfOpen } = require('./util');

const enabled = () => false;
const isCreator = () => false;
const sendTo = () => {};
const sendAll = () => {};
const onGlobalBadgeEdit = (ws) => sendIfOpen(ws, { type: 'globalBadgeResult', ok: false, message: 'Only MycoBridge\'s creator can edit global badges.' });
const onGlobalPrefs = () => {};

module.exports = { enabled, isCreator, sendTo, sendAll, onGlobalBadgeEdit, onGlobalPrefs };
