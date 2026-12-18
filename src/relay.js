'use strict';

/**
 * Guild chat relay logic. No Discord or network code lives here, so every piece can be tested alone.
 *  - Deduper:      several players see the same guild line and each reports it; it is posted once
 *  - pickReporters: only a couple of active players need to report at a time
 *  - Resolver:     turns the name shown in chat (maybe a nickname) into the real username and UUID
 *  - SendQueue:    posts to Discord one at a time, with spacing, retries and a size limit
 */

class Deduper {
  constructor(windowMs = 8000, now = Date.now) {
    this.windowMs = windowMs;
    this.now = now;
    this.map = new Map();
  }

  /**
   * Returns true if this report is a NEW chat line (post it), false if another player already reported it.
   * A player who reports the same text twice is reporting two separate lines, so both are posted.
   */
  report(key, clientId) {
    const t = this.now();
    const live = (this.map.get(key) || []).filter((o) => t - o.at <= this.windowMs);
    const same = live.find((o) => !o.reporters.has(clientId));
    if (same) {
      same.reporters.add(clientId);
      this.map.set(key, live);
      return false;
    }
    live.push({ at: t, reporters: new Set([clientId]) });
    this.map.set(key, live);
    return true;
  }

  prune() {
    const t = this.now();
    for (const [key, list] of this.map) {
      if (!list.some((o) => t - o.at <= this.windowMs)) this.map.delete(key);
    }
  }
}

/**
 * Guild chat lines are only reported by players' mods, so a changed mod could make up lines. Witnesses checks them:
 *  - a player's own line (their mod reports what they said themselves) is trusted at once;
 *  - a line about someone else needs a second player's mod to report it too, whenever another mod is relaying and
 *    could have seen it; it waits confirmMs for that, then is dropped;
 *  - "strict" lines (opting someone back in to the relay) always need a second report or the player's own.
 * Same as Deduper otherwise: a line reported by several players runs once, and one player reporting the same text
 * twice means two lines.
 */
class Witnesses {
  constructor({ windowMs = 8000, confirmMs = 4000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    Object.assign(this, { windowMs, confirmMs, now, setTimer, clearTimer });
    this.map = new Map();
    this.dropped = 0;
  }

  /**
   * opts: own (the reporter said it), witnessNeeded() (is another mod relaying right now?), strict, run().
   * Returns 'run', 'wait', 'duplicate' or 'dropped' (only from the timer, through onDrop).
   */
  report(key, clientId, opts) {
    const t = this.now();
    const live = (this.map.get(key) || []).filter((o) => t - o.at <= this.windowMs);
    const same = live.find((o) => !o.reporters.has(clientId));
    if (same) {
      same.reporters.add(clientId);
      if (opts.own) same.own = true;
      this.map.set(key, live);
      if (same.done) return 'duplicate';
      this.finish(same, true);
      return 'run';
    }
    const entry = { at: t, reporters: new Set([clientId]), own: Boolean(opts.own), strict: Boolean(opts.strict), opts, done: false };
    live.push(entry);
    this.map.set(key, live);
    if (entry.own || (!entry.strict && !opts.witnessNeeded())) {
      this.finish(entry, true);
      return 'run';
    }
    entry.timer = this.setTimer(() => {
      // Still alone: run it only if nobody else could have confirmed it (and it isn't strict).
      this.finish(entry, !entry.strict && !opts.witnessNeeded());
    }, this.confirmMs);
    return 'wait';
  }

  finish(entry, ok) {
    if (entry.done) return;
    entry.done = true;
    if (entry.timer) this.clearTimer(entry.timer);
    if (ok) entry.opts.run();
    else {
      this.dropped += 1;
      if (entry.opts.onDrop) entry.opts.onDrop();
    }
  }

  prune() {
    const t = this.now();
    for (const [key, list] of this.map) {
      if (!list.some((o) => t - o.at <= this.windowMs || !o.done)) this.map.delete(key);
    }
  }
}

/** The longest-connected active players, up to `count`. Players whose last sign of life is stale are skipped. */
function pickReporters(clients, count, now = Date.now(), staleMs = 90000) {
  return clients
    .filter((c) => c.active && now - c.presenceAt <= staleMs)
    .sort((a, b) => a.since - b.since || a.id - b.id)
    .slice(0, count)
    .map((c) => c.id);
}

class Resolver {
  constructor() {
    this.byName = new Map();
    this.byUuid = new Map();
    this.nicks = new Map();
  }

  setMembers(members) {
    this.byName = new Map(members.map((m) => [m.name.toLowerCase(), m]));
    this.byUuid = new Map(members.map((m) => [m.uuid, m]));
  }

  setNicks(nicks) {
    this.nicks = new Map(Object.entries(nicks).map(([nick, uuid]) => [nick.toLowerCase(), uuid]));
  }

  hasMembers() {
    return this.byName.size > 0;
  }

  /** The member behind a name seen in chat: a real username first, then a registered nickname. */
  resolve(shown) {
    const key = String(shown).trim().toLowerCase();
    const real = this.byName.get(key);
    if (real) return real;
    const owner = this.nicks.get(key);
    return (owner && this.byUuid.get(owner)) || null;
  }
}

const retryable = (err) => {
  const status = err?.status ?? err?.httpStatus;
  return !(status >= 400 && status < 500 && status !== 429 && status !== 408);
};

class SendQueue {
  constructor(send, { max = 200, gapMs = 350, retries = 3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    this.send = send;
    this.max = max;
    this.gapMs = gapMs;
    this.retries = retries;
    this.sleep = sleep;
    this.items = [];
    this.running = false;
    this.stats = { sent: 0, failed: 0, dropped: 0 };
    this.onFail = null;
  }

  push(job) {
    if (this.items.length >= this.max) {
      this.items.shift();
      this.stats.dropped += 1;
    }
    this.items.push({ job, tries: 0 });
    return this.pump();
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.items.length) {
        const item = this.items[0];
        try {
          await this.send(item.job);
          this.items.shift();
          this.stats.sent += 1;
          await this.sleep(this.gapMs);
        } catch (err) {
          item.tries += 1;
          if (item.tries >= this.retries || !retryable(err)) {
            this.items.shift();
            this.stats.failed += 1;
            if (this.onFail) this.onFail(err, item.job);
          } else {
            await this.sleep(Math.min(8000, 500 * 2 ** item.tries));
          }
        }
      }
    } finally {
      this.running = false;
    }
  }
}

/** Same sender and text means the same line, whichever player reported it. */
function lineKey(who, shownName, text) {
  return `${who?.uuid || shownName.toLowerCase()}|${text.replace(/\s+/g, ' ').trim().toLowerCase()}`;
}

/** Discord refuses webhook names that contain these words, so a player called DiscordFan would fail. */
function safeWebhookName(name) {
  return name.replace(/(clyde|discord)/gi, (m) => `${m[0]}_${m.slice(1)}`);
}

module.exports = { Deduper, Witnesses, pickReporters, Resolver, SendQueue, lineKey, safeWebhookName, retryable };
