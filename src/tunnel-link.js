'use strict';

// A guild bot with no address of its own (PUBLIC_URL left empty) is reached through Sporax, so nothing has to be set
// up on the host's network (no port forwarding, no tunnel service):
//  - this bot keeps one connection open to Sporax, and members' games connect to Sporax at this bot's address
//    (wss://<Sporax>/via/<this bot's public key>);
//  - each game and this bot agree on keys only the two of them know (X25519). This bot signs that exchange with its
//    own key (Ed25519), whose public half is in the address, so a game knows it reached this bot and nobody else;
//  - everything after that is encrypted (AES-256-GCM), and big messages are compressed first. Sporax only passes the
//    bytes on: it can't read or change them, and keeps nothing.
// All the work (encryption, compression, pictures) is done here and in the games, never on Sporax. Sporax lets one
// copy of a bot in at a time, and only a bot the guild's owner listed, so no second bot can take a guild's members.
const crypto = require('crypto');
const zlib = require('zlib');
const { EventEmitter } = require('events');
const WebSocket = require('ws');
const config = require('./config');
const { BOT_VERSION } = require('./version');
const { readJson, writeJson } = require('./util');

const LABEL = 'mycobridge-tunnel-1';
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
// Messages from a game are small (the bot's own limit for them is 8 KB); bigger ones end the session.
const MAX_FROM_GAME = 16 * 1024;
// Past this much waiting to go out to Sporax, a session that keeps asking for more is closed instead of queued.
const MAX_QUEUED = 32 * 1024 * 1024;
const COMPRESS_FROM = 512;
// The biggest message taken from Sporax. Roomy on purpose: a message over it drops this bot's whole connection (every
// member at once), so it stays well above what Sporax lets a game send (GAME_MAX in tunnel-hub.js) plus its 4 byte
// session number. Messages that are really too big end only their own session (see Session.receive).
const LINK_MAX = 64 * 1024;

let privateKey = null;
let keyId = '';
let onConnection = null;
let link = null;
let state = 'off'; // off, connecting, online, unlisted, duplicate, offline
let retryTimer = null;
let retryMs = 5000;
let useOldName = false;
let lastPing = 0;
const instance = crypto.randomBytes(8).toString('hex');
const sessions = new Map(); // sid -> Session

// ---- this bot's key ----

function loadKey() {
  const saved = readJson(config.TUNNEL_KEY_FILE);
  if (saved && typeof saved.key === 'string') {
    try {
      const key = crypto.createPrivateKey(saved.key);
      if (key.asymmetricKeyType === 'ed25519') return key;
    } catch {
      // unreadable: a new key is made below (the owner then pastes the new address in game once)
    }
  }
  const { privateKey: key } = crypto.generateKeyPairSync('ed25519');
  writeJson(config.TUNNEL_KEY_FILE, { key: key.export({ format: 'pem', type: 'pkcs8' }) });
  console.log('tunnel: made this bot\'s key (kept in tunnel-key.json; keep that file private)');
  return key;
}

const rawPublic = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(12);

// The address members' games use, for the owner to paste in game. '' when this bot has an address of its own.
function address() {
  return config.TUNNEL && keyId ? `${config.SPORAX_URL}/via/${keyId}` : '';
}

// ---- one game's session ----
// Looks like a WebSocket to server.js (send, close, readyState, events), so the bot treats it like any other.

class Session extends EventEmitter {
  constructor(sid, ipToken) {
    super();
    this.sid = sid;
    this.ipToken = ipToken;
    this.readyState = 0;
    this.sendKey = null;
    this.readKey = null;
    this.sent = 0n;
    this.read = 0n;
  }

  // The game's first message: its half of the key exchange. Answered with ours, signed with this bot's key.
  handshake(frame) {
    if (frame.length !== 33 || frame[0] !== 1) return this.close();
    const theirs = frame.subarray(1);
    const mine = crypto.generateKeyPairSync('x25519');
    const mineRaw = rawPublic(mine.privateKey);
    let shared;
    try {
      shared = crypto.diffieHellman({
        privateKey: mine.privateKey,
        publicKey: crypto.createPublicKey({ key: Buffer.concat([SPKI_X25519, theirs]), format: 'der', type: 'spki' }),
      });
    } catch {
      return this.close();
    }
    if (shared.every((b) => b === 0)) return this.close();
    const keys = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.concat([theirs, mineRaw]), Buffer.from(LABEL), 64));
    this.readKey = keys.subarray(0, 32);
    this.sendKey = keys.subarray(32, 64);
    const sig = crypto.sign(null, Buffer.concat([Buffer.from(LABEL), theirs, mineRaw]), privateKey);
    toSporax(this.sid, Buffer.concat([Buffer.of(2), mineRaw, sig]));
    this.readyState = 1;
    onConnection(this, { socket: { remoteAddress: this.ipToken }, headers: {} });
  }

  // An encrypted message from the game.
  receive(frame) {
    if (this.readyState === 0) return this.handshake(frame);
    if (this.readyState !== 1 || frame.length < 17 || (frame[0] !== 3 && frame[0] !== 4)) return this.close();
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', this.readKey, nonce(this.read));
      d.setAAD(frame.subarray(0, 1));
      d.setAuthTag(frame.subarray(frame.length - 16));
      let plain = Buffer.concat([d.update(frame.subarray(1, frame.length - 16)), d.final()]);
      if (frame[0] === 4) plain = zlib.inflateRawSync(plain, { maxOutputLength: MAX_FROM_GAME });
      if (plain.length > MAX_FROM_GAME) return this.close();
      this.read += 1n;
      this.emit('message', plain);
    } catch {
      // changed on the way, out of order, or too big: the session ends
      this.close();
    }
  }

  send(data) {
    if (this.readyState !== 1) return;
    if (!link || link.readyState !== 1) return this.close();
    if (link.bufferedAmount > MAX_QUEUED) return this.close();
    let plain = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    let flag = 3;
    if (plain.length >= COMPRESS_FROM) {
      const packed = zlib.deflateRawSync(plain, { level: 6 });
      if (packed.length < plain.length) {
        plain = packed;
        flag = 4;
      }
    }
    const c = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonce(this.sent));
    c.setAAD(Buffer.of(flag));
    const body = Buffer.concat([c.update(plain), c.final()]);
    this.sent += 1n;
    toSporax(this.sid, Buffer.concat([Buffer.of(flag), body, c.getAuthTag()]));
  }

  close() {
    if (this.readyState >= 2) return;
    const wasOpen = this.readyState === 1;
    this.readyState = 3;
    sessions.delete(this.sid);
    if (link && link.readyState === 1) link.send(JSON.stringify({ type: 'close', sid: this.sid }));
    if (wasOpen) this.emit('close');
  }

  terminate() {
    this.close();
  }

  // Sporax checks that the game is still there; a ping here is answered at once.
  ping() {
    this.emit('pong');
  }
}

function nonce(counter) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(counter, 4);
  return n;
}

function toSporax(sid, payload) {
  if (!link || link.readyState !== 1) return;
  const head = Buffer.alloc(4);
  head.writeUInt32BE(sid >>> 0);
  link.send(Buffer.concat([head, payload]), { binary: true });
}

function endAll() {
  for (const s of [...sessions.values()]) {
    s.readyState = 3;
    if (s.sendKey) s.emit('close');
  }
  sessions.clear();
}

// ---- the connection to Sporax ----

let gate = null; // { start, stop, running }

function allow() {
  if (gate && !gate.running) {
    gate.running = true;
    gate.start();
  }
}

function retry(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(connectLink, ms);
  retryTimer.unref?.();
}

function connectLink() {
  state = 'connecting';
  // Sporax by its own domain first; after a failed try, by the hosting company's name, and so on in turn.
  const ws = new WebSocket(`${useOldName ? config.SPORAX_URL : config.HUB_URL}/tunnel-host`, { maxPayload: LINK_MAX, perMessageDeflate: false, handshakeTimeout: 15000 });
  link = ws;
  let refused = '';
  lastPing = Date.now();
  ws.on('ping', () => { lastPing = Date.now(); });
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      if (raw.length < 5) return;
      const sid = raw.readUInt32BE(0);
      const s = sessions.get(sid);
      if (s) s.receive(raw.subarray(4));
      return;
    }
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (m.type === 'challenge' && typeof m.nonce === 'string') {
      const sig = crypto.sign(null, Buffer.from(`${LABEL}|host|${m.nonce}`), privateKey).toString('base64');
      ws.send(JSON.stringify({ type: 'host', key: keyId, instance, version: BOT_VERSION, sig }));
    } else if (m.type === 'ok') {
      if (state !== 'online') console.log(`tunnel: connected to Sporax. Members connect at ${address()}`);
      state = 'online';
      retryMs = 5000;
      allow();
    } else if (m.type === 'refused') {
      refused = String(m.reason || '');
      onRefused(refused);
    } else if (m.type === 'open' && Number.isInteger(m.sid)) {
      sessions.get(m.sid)?.close();
      sessions.set(m.sid, new Session(m.sid, `t:${String(m.ip || '').slice(0, 32)}`));
    } else if (m.type === 'close' && Number.isInteger(m.sid)) {
      const s = sessions.get(m.sid);
      if (s) {
        sessions.delete(m.sid);
        const wasOpen = s.readyState === 1;
        s.readyState = 3;
        if (wasOpen) s.emit('close');
      }
    }
  });
  ws.on('error', () => {});
  ws.on('close', () => {
    if (link === ws) link = null;
    endAll();
    if (refused) return retry(60000);
    if (state !== 'online') useOldName = !useOldName;
    if (state === 'online') console.error('tunnel: lost the connection to Sporax, connecting again…');
    state = 'offline';
    // Sporax can't be reached: the bot still starts (Discord works), members connect once Sporax is back.
    allow();
    retry(retryMs);
    retryMs = Math.min(retryMs * 2, 60000);
  });
}

function onRefused(reason) {
  if (reason === 'duplicate') {
    state = 'duplicate';
    console.error('tunnel: another copy of this bot is already connected to Sporax (on another computer or host).'
      + ' This copy stays off Discord so the two don\'t both answer. Stop the copy you don\'t use; this one takes over'
      + ' within a minute after that.');
    if (gate && gate.running) {
      gate.running = false;
      gate.stop();
    }
    return;
  }
  if (reason === 'unlisted') {
    if (state !== 'unlisted') {
      console.warn(`tunnel: not set up in game yet. Your guild's owner pastes this address in MycoBridge (Guild editor >`
        + ` Bot address): ${address()}`);
    }
    state = 'unlisted';
    allow();
    return;
  }
  state = 'offline';
  console.error(`tunnel: Sporax didn't let this bot in (${String(reason).slice(0, 60) || 'no reason given'}), trying again in a minute`);
  allow();
}

// Sporax pings every 30 seconds: none for 90 means the connection is dead (a sleeping computer, say).
setInterval(() => {
  if (link && link.readyState === 1 && Date.now() - lastPing > 90000) link.terminate();
}, 30000).unref();

// start: logs in to Discord. stop: logs out (another copy of this bot is running). Direct bots start at once.
function start(connectionHandler, discordGate) {
  gate = { ...discordGate, running: false };
  if (!config.TUNNEL) return allow();
  onConnection = connectionHandler;
  privateKey = loadKey();
  keyId = rawPublic(privateKey).toString('base64url');
  connectLink();
}

function stats() {
  return { mode: config.TUNNEL ? 'tunnel' : 'direct', address: config.TUNNEL ? address() : config.PUBLIC_URL, state, sessions: sessions.size };
}

module.exports = { start, address, stats, SPKI_ED25519, LINK_MAX };
