'use strict';

// Support & Suggestions is Sporax's forum (MycoBridge's own bot): players reach it from the game through Sporax. A
// guild's bot doesn't have it: these answers are what Sporax's code gives when it is off.
const { sendIfOpen } = require('./util');

const enabled = () => false;
const onSupportList = async (ws) => sendIfOpen(ws, { type: 'supportList', off: true, tags: [], posts: [] });
const onSupportHistory = async () => {};
const onSupportNew = async (ws) => sendIfOpen(ws, { type: 'supportResult', ok: false, message: 'Support isn\'t available right now.', post: '' });
const onSupportReply = async (ws, data) => sendIfOpen(ws, { type: 'supportResult', ok: false, message: 'Support isn\'t available right now.', post: String(data?.post ?? '') });
const sweepSupport = () => {};

module.exports = { enabled, onSupportList, onSupportHistory, onSupportNew, onSupportReply, sweepSupport };
