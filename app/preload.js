'use strict';

// The only things the window can do: a short, fixed list. It has no Node.js and no access to files or the network.
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const listener = (_e, data) => fn(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('host', {
  info: () => ipcRenderer.invoke('info'),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (input) => ipcRenderer.invoke('settings:save', input),
    pickAvatar: () => ipcRenderer.invoke('profile:pickAvatar'),
    fromMongo: (on) => ipcRenderer.invoke('data:fromMongo', on === true),
  },
  bot: {
    start: () => ipcRenderer.invoke('bot:start'),
    stop: () => ipcRenderer.invoke('bot:stop'),
    restart: () => ipcRenderer.invoke('bot:restart'),
  },
  log: {
    get: () => ipcRenderer.invoke('log:get'),
    clear: () => ipcRenderer.invoke('log:clear'),
  },
  files: {
    list: () => ipcRenderer.invoke('files:list'),
    open: () => ipcRenderer.invoke('files:open'),
    backup: () => ipcRenderer.invoke('files:backup'),
    openBackups: () => ipcRenderer.invoke('files:openBackups'),
  },
  changelog: {
    local: () => ipcRenderer.invoke('changelog:local'),
    releases: () => ipcRenderer.invoke('changelog:releases'),
  },
  setup: {
    state: () => ipcRenderer.invoke('setup:state'),
    invite: () => ipcRenderer.invoke('setup:invite'),
  },
  update: {
    get: () => ipcRenderer.invoke('update:get'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
  },
  downloadSource: () => ipcRenderer.invoke('source:download'),
  link: (name) => ipcRenderer.invoke('link', String(name)),
  onLog: on('log'),
  onStats: on('stats'),
  onStatus: on('status'),
  onUpdate: on('update'),
});
