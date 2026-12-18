'use strict';

// Who may use the bridge: the Wynncraft guild's member list, and Mojang's check that a player is who they say.
const { GUILD_NAME, GUILD_PREFIX, GUILD_REFRESH_MS, GUILD_MAX_AGE_MS } = require('./config');
const relay = require('./relay');

// ids: member UUIDs. names: lowercase names. rankOf: UUID -> Wynncraft rank (owner, chief, strategist, captain,
// recruiter or recruit). byName: lowercase name -> { uuid, name }.
let roster = { at: 0, ids: new Set(), names: new Set(), rankOf: new Map(), byName: new Map() };
// Turns a name seen in guild chat (maybe a nickname) into the member behind it.
const resolver = new relay.Resolver();

function collectMembers(data) {
  const ids = new Set();
  const names = new Set();
  const members = [];
  const rankOf = new Map();
  const byName = new Map();
  for (const [rank, group] of Object.entries(data.members || {})) {
    if (rank === 'total' || !group || typeof group !== 'object') continue;
    for (const [key, member] of Object.entries(group)) {
      if (member && typeof member.uuid === 'string') {
        const uuid = member.uuid.replace(/-/g, '').toLowerCase();
        ids.add(uuid);
        rankOf.set(uuid, rank.toLowerCase());
        // Keyed by name, or by UUID with the name inside (depending on how the API is asked).
        const name = !/^[0-9a-f-]{32,36}$/i.test(key) ? key : typeof member.username === 'string' ? member.username : '';
        if (name) {
          names.add(name.toLowerCase());
          members.push({ name, uuid });
          byName.set(name.toLowerCase(), { uuid, name });
        }
      }
    }
  }
  return { ids, names, members, rankOf, byName };
}

async function refreshGuild() {
  const res = await fetch(`https://api.wynncraft.com/v3/guild/${encodeURIComponent(GUILD_NAME)}`, {
    headers: { 'User-Agent': 'Sporax-MycoBridge (guild member check)', Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Wynncraft API returned ${res.status}`);
  const data = await res.json();
  if (
    String(data.name).toLowerCase() !== GUILD_NAME.toLowerCase() ||
    String(data.prefix).toLowerCase() !== GUILD_PREFIX.toLowerCase()
  ) {
    throw new Error('guild name or prefix does not match the Wynncraft API response');
  }
  const { ids, names, members, rankOf, byName } = collectMembers(data);
  if (!ids.size) throw new Error('could not read any members from the Wynncraft API response');
  roster = { at: Date.now(), ids, names, rankOf, byName };
  resolver.setMembers(members);
}

// The member list as last loaded: { at, ids (UUIDs), names (lowercase), rankOf, byName }.
const guildRoster = () => roster;

// True while the member list is recent enough to be trusted.
const rosterFresh = () => Date.now() - roster.at <= GUILD_MAX_AGE_MS;

async function isGuildMember(uuid) {
  if (Date.now() - roster.at > GUILD_REFRESH_MS) {
    try {
      await refreshGuild();
    } catch (err) {
      console.error('guild refresh failed:', err.message);
    }
  }
  if (!rosterFresh()) return false;
  return roster.ids.has(uuid.toLowerCase());
}

async function verifyWithMojang(name, serverId) {
  try {
    const url =
      'https://sessionserver.mojang.com/session/minecraft/hasJoined' +
      `?username=${encodeURIComponent(name)}&serverId=${serverId}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    return res.status === 200 ? await res.json() : null;
  } catch {
    return null;
  }
}

module.exports = { resolver, refreshGuild, guildRoster, rosterFresh, isGuildMember, verifyWithMojang };
