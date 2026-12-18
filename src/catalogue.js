'use strict';

// The theme catalogue is on Sporax (MycoBridge's own bot), shared by every guild: players' games use it there. A
// guild's bot doesn't have it: these answers are what Sporax's code gives when it is off.
const { sendIfOpen } = require('./util');

const enabled = () => false;
const isCatalogue = () => false;
const setupCatalogue = async () => {};
const onThreadEvent = () => {};
const onThreadCreate = async () => {};
const onThreadUpdate = () => {};
const onThreadDelete = () => {};
const onCatalogue = async (ws) => sendIfOpen(ws, { type: 'catalogue', off: true, tags: [], posts: [] });
const onCatalogueGet = async (ws, data) => sendIfOpen(ws, { type: 'catalogueData', id: String(data?.id ?? ''), what: data?.what === 'card' ? 'card' : 'file', error: true });
const onCatalogueChunk = (ws) => sendIfOpen(ws, { type: 'catalogueResult', ok: false, message: 'The theme catalogue isn\'t set up on this bridge.', thread: '' });
const onCatalogueRemove = async (ws, data) => sendIfOpen(ws, { type: 'catalogueResult', ok: false, message: 'The theme catalogue isn\'t set up on this bridge.', removed: String(data?.id ?? '') });
const onCatalogueLike = async () => {};
const onCatalogueReport = async () => {};
const unhide = () => {};
const scanBadges = async () => {};
const sweepCatalogue = () => {};
const dropUploadOf = () => {};

module.exports = {
  setupCatalogue, isCatalogue, onThreadEvent, onThreadCreate, onThreadUpdate, onThreadDelete, onCatalogue, onCatalogueGet, onCatalogueChunk,
  onCatalogueRemove, onCatalogueLike, onCatalogueReport, unhide, scanBadges, enabled, sweepCatalogue, dropUploadOf,
};
