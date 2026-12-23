'use strict';

// /logs: a private "Logs" category in the bot's Discord server, with one channel per kind of log. Every guild bot has
// the in-game logs (bank, wars, guild), staff, member and bot logs; Sporax also has its own kinds (events, badges,
// guild bot setups). Only the roles and people chosen with /logs access (and Discord admins, who see everything) can
// read them; nobody but the bot can write in them.
//
//   /logs setup                              Manage Server: makes the category and its channels (or repairs them)
//   /logs access action:add role:@X          Manage Server: let a role (or a person, with user:) read the logs
//   /logs scrolls hours:1                    Manage Server: when a teleportation scroll not put back is reported
//   /logs status                             Manage Server: where the logs are and who can read them
//
// Other code writes with post(kind, text) (this bot's server) or log(client, guildId, kind, text). Lines of one kind are
// gathered for a moment and posted together, so a burst (a whole bank haul) is one message. Log lines never ping.

const {
  ApplicationCommandOptionType: Opt,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  OverwriteType,
  PermissionFlagsBits: P,
} = require('discord.js');
const config = require('./config');
const { readJson, writeJson } = require('./util');

const SETTINGS_FILE = config.LOGS_FILE;
const COLOR = 0x5865f2;
const CATEGORY_NAME = 'Logs';
const FLUSH_MS = Number(process.env.LOGS_FLUSH_MS) || 2000;
const MAX_QUEUE = 300;
// The kinds of log, each with its own channel, in the order they are listed in Discord.
const BASE = {
  bank: { channel: 'bank-logs', topic: "The guild bank: who deposited or withdrew what, and teleportation scrolls that weren't put back." },
  war: { channel: 'war-logs', topic: 'Wars queued and started, and territories taken or lost.' },
  guild: { channel: 'guild-logs', topic: 'Members invited and joining, rank changes, rewards, weekly objectives, boosts, guild raids and level ups.' },
  economy: { channel: 'economy-logs', topic: 'Territory bonuses and upgrades, the guild headquarters, and resource warnings.' },
  staff: { channel: 'staff-logs', topic: 'Ranks given and taken, rank and permission changes, channel edits, and who can read the logs.' },
  member: { channel: 'member-logs', topic: 'Discord accounts linked and unlinked, and members opting in or out.' },
  bot: { channel: 'bot-logs', topic: 'The bot itself: starts, updates, missing permissions and data storage problems.' },
};
const SPORAX_ONLY = {
  events: { channel: 'event-logs', topic: 'Everything that happens in guild events: who did what, and when.' },
  badges: { channel: 'badge-logs', topic: 'Global badges given and taken, and themes shared to or removed from the catalogue.' },
  setup: { channel: 'setup-logs', topic: 'Guilds setting up their own MycoBridge bot.' },
  applications: { channel: 'application-logs', topic: 'Guild applications sent from the MycoRealm website, with the player\'s Wynncraft stats.' },
};
const KINDS = config.IS_SPORAX ? { ...SPORAX_ONLY, ...BASE } : BASE;
const MAX_ACCESS = 25;
const SCROLL_HOURS = [1, 168];
const DEFAULT_SCROLL_HOURS = 1;
const hoursText = (n) => `${n} ${n === 1 ? 'hour' : 'hours'}`;

const COMMAND = {
  name: 'logs',
  description: 'Private log channels for this server',
  contexts: [0],
  default_member_permissions: String(P.ManageGuild),
  options: [
    { type: Opt.Subcommand, name: 'setup', description: 'Make (or repair) the private Logs category and its channels' },
    {
      type: Opt.Subcommand,
      name: 'access',
      description: 'Choose which roles or people can read the logs',
      options: [
        {
          type: Opt.String,
          name: 'action',
          description: 'What to do',
          required: true,
          choices: [
            { name: 'Let them read the logs', value: 'add' },
            { name: 'Stop them reading the logs', value: 'remove' },
          ],
        },
        { type: Opt.Role, name: 'role', description: 'A role' },
        { type: Opt.User, name: 'user', description: 'A person' },
      ],
    },
    {
      type: Opt.Subcommand,
      name: 'scrolls',
      description: 'How long a teleportation scroll can be out of the guild bank before it is reported',
      options: [{ type: Opt.Integer, name: 'hours', description: 'Hours (1 to 168)', required: true, min_value: SCROLL_HOURS[0], max_value: SCROLL_HOURS[1] }],
    },
    { type: Opt.Subcommand, name: 'status', description: 'Where the logs are, and who can read them' },
    {
      type: Opt.Subcommand,
      name: 'redo-guild-log',
      description: "Take down what was copied from Wynncraft's Guild Log, so it is posted again in order",
    },
  ],
};

class UserError extends Error {}

// ---------------------------------------------------------------- settings

// guildId -> { categoryId, channels: { kind: channelId }, roles: [id], users: [id], scrollHours, scrollHoursSet }
// scrollHours counts only when someone chose it with /logs scrolls (scrollHoursSet); before 1.0.9.10 the old default
// (24) was saved with everything else, and those servers get the new default.
let settings = load();

function load() {
  const data = readJson(SETTINGS_FILE);
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

const save = () => writeJson(SETTINGS_FILE, settings, 2);

const ID = /^\d{5,25}$/;
const ids = (list) => (Array.isArray(list) ? list.filter((id) => typeof id === 'string' && ID.test(id)) : []);
const settingsOf = (guildId) => {
  const s = settings[guildId] || {};
  const channels = {};
  for (const [kind, id] of Object.entries(s.channels || {})) if (typeof id === 'string' && ID.test(id)) channels[kind] = id;
  return {
    categoryId: typeof s.categoryId === 'string' && ID.test(s.categoryId) ? s.categoryId : null,
    channels,
    roles: ids(s.roles),
    users: ids(s.users),
    scrollHours: s.scrollHoursSet === true && Number.isInteger(s.scrollHours) && s.scrollHours >= SCROLL_HOURS[0] && s.scrollHours <= SCROLL_HOURS[1]
      ? s.scrollHours : DEFAULT_SCROLL_HOURS,
    scrollHoursSet: s.scrollHoursSet === true,
  };
};

// This bot's own Discord server (the bridge's), once it is known.
const ownServer = () => require('./discord-client').bridge.guild?.id || null;

// How long a teleportation scroll can be out of the bank before it is reported (game-logs.js).
const scrollHours = () => settingsOf(ownServer()).scrollHours;

// Whether this bot's Logs category has a channel of this kind.
const hasLog = (kind) => Boolean(settingsOf(ownServer()).channels[kind]);

// ---------------------------------------------------------------- writing logs

let client = null;
const queues = new Map();

// Queues one log line for this kind's channel. Never pings anyone, never throws: a log that can't be written is only
// reported in the console. Returns false when that log isn't set up.
function log(anyClient, guildId, kind, text) {
  const c = anyClient || client || require('./discord-client').discord;
  if (!c || !guildId || !Object.hasOwn(KINDS, kind) || !text || !settings[guildId]?.channels?.[kind]) return false;
  const key = `${guildId}:${kind}`;
  let q = queues.get(key);
  if (!q) queues.set(key, (q = { lines: [], client: c, timer: null }));
  q.client = c;
  q.lines.push(String(text).slice(0, 1500));
  if (q.lines.length > MAX_QUEUE) q.lines.shift();
  if (!q.timer) {
    q.timer = setTimeout(() => flush(guildId, kind).catch(() => {}), FLUSH_MS);
    q.timer.unref?.();
  }
  return true;
}

// The same, in this bot's own server.
const post = (kind, text) => log(null, ownServer(), kind, text);

async function flush(guildId, kind) {
  const key = `${guildId}:${kind}`;
  const q = queues.get(key);
  if (!q) return;
  queues.delete(key);
  const channelId = settings[guildId]?.channels?.[kind];
  if (!channelId || !q.lines.length) return;
  // As many lines as fit in one embed (4096 characters) go together.
  const chunks = [];
  let chunk = '';
  for (const line of q.lines) {
    if (chunk && chunk.length + line.length + 1 > 4000) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += `${chunk ? '\n' : ''}${line}`;
  }
  if (chunk) chunks.push(chunk);
  try {
    const channel = await q.client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return;
    for (const text of chunks) {
      await channel.send({
        embeds: [new EmbedBuilder().setColor(COLOR).setDescription(text).setTimestamp(new Date())],
        allowedMentions: { parse: [] },
      });
    }
  } catch (err) {
    console.error(`logs: could not write to the ${kind} log:`, err.message);
  }
}

// One card (an embed) at once in this bot's own server, for this kind's channel. Never pings anyone, never throws.
// False when that log isn't set up or the card couldn't be sent.
async function postCard(kind, embed) {
  const guildId = ownServer();
  const channelId = guildId && Object.hasOwn(KINDS, kind) ? settings[guildId]?.channels?.[kind] : null;
  if (!channelId) return false;
  try {
    const channel = await (client || require('./discord-client').discord).channels.fetch(channelId);
    if (!channel?.isTextBased()) return false;
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    return true;
  } catch (err) {
    console.error(`logs: could not write to the ${kind} log:`, err.message);
    return false;
  }
}

// ---------------------------------------------------------------- the category and its permissions

// Nobody sees the logs except the bot, Discord admins, and the roles and people allowed. Readers can't write.
function overwrites(guild, botId, s) {
  const read = [P.ViewChannel, P.ReadMessageHistory];
  const noWrite = [P.SendMessages, P.SendMessagesInThreads, P.CreatePublicThreads, P.CreatePrivateThreads, P.AddReactions];
  return [
    { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
    { id: botId, type: OverwriteType.Member, allow: [P.ViewChannel, P.SendMessages, P.EmbedLinks, P.ReadMessageHistory] },
    ...s.roles.map((id) => ({ id, type: OverwriteType.Role, allow: read, deny: noWrite })),
    ...s.users.map((id) => ({ id, type: OverwriteType.Member, allow: read, deny: noWrite })),
  ];
}

async function fetchChannel(guild, id) {
  if (!id) return null;
  try {
    return await guild.channels.fetch(id);
  } catch {
    return null;
  }
}

// Makes the category and every log channel, or brings back what was deleted, and sets who can read them.
async function build(guild, botId, s) {
  const perms = overwrites(guild, botId, s);
  let category = await fetchChannel(guild, s.categoryId);
  if (!category || category.type !== ChannelType.GuildCategory) {
    category = await guild.channels.create({ name: CATEGORY_NAME, type: ChannelType.GuildCategory, permissionOverwrites: perms, reason: '/logs setup' });
  } else {
    await category.permissionOverwrites.set(perms, '/logs access');
  }
  s.categoryId = category.id;
  for (const [kind, def] of Object.entries(KINDS)) {
    let channel = await fetchChannel(guild, s.channels[kind]);
    if (!channel || channel.type !== ChannelType.GuildText) {
      channel = await guild.channels.create({
        name: def.channel,
        type: ChannelType.GuildText,
        parent: category.id,
        topic: def.topic,
        permissionOverwrites: perms,
        reason: '/logs setup',
      });
    } else {
      if (channel.parentId !== category.id) await channel.setParent(category.id, { lockPermissions: false });
      await channel.permissionOverwrites.set(perms, '/logs access');
    }
    s.channels[kind] = channel.id;
  }
  return s;
}

const MISSING_PERMS = "I couldn't make or change the log channels. Give me the **Manage Channels** and **Manage Roles** permissions, then try again.";

async function buildOrExplain(interaction, s) {
  try {
    return await build(interaction.guild, interaction.client.user.id, s);
  } catch (err) {
    console.error('logs:', err.message);
    if (err.code === 50013 || err.code === 50001) throw new UserError(MISSING_PERMS);
    throw err;
  }
}

// ---------------------------------------------------------------- commands

const embed = (title, text) => new EmbedBuilder().setColor(COLOR).setTitle(title).setDescription(text);
const privately = (e) => ({ embeds: [e], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

function whoCanRead(s) {
  const list = [...s.roles.map((id) => `<@&${id}>`), ...s.users.map((id) => `<@${id}>`)];
  return list.length ? list.join(', ') : 'Nobody yet besides Discord admins. Add someone with `/logs access`.';
}

function statusText(s) {
  const channels = Object.keys(KINDS).map((kind) => `${KINDS[kind].channel}: ${s.channels[kind] ? `<#${s.channels[kind]}>` : 'not made yet'}`);
  const missing = Object.keys(KINDS).some((kind) => !s.channels[kind]);
  return [
    channels.join('\n'),
    missing ? '\nRun `/logs setup` to make the missing channels.' : '',
    `\n**Teleportation scrolls** not put back are reported after **${hoursText(s.scrollHours)}**.`,
    `\n**Who can read them**\n${whoCanRead(s)}`,
  ].join('');
}

async function setup(interaction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const s = await buildOrExplain(interaction, settingsOf(interaction.guildId));
  settings[interaction.guildId] = s;
  save();
  await interaction.editReply({ embeds: [embed('Logs are ready', statusText(s))], allowedMentions: { parse: [] } });
}

async function access(interaction, action, role, user) {
  if (!role && !user) throw new UserError('Pick a role or a person.');
  if (role && user) throw new UserError('Pick a role **or** a person, one at a time.');
  if (role?.id === interaction.guildId) throw new UserError("That's @everyone, which would make the logs public. Pick a specific role.");
  if (user?.bot) throw new UserError('Pick a person, not a bot.');
  const s = settingsOf(interaction.guildId);
  const list = role ? s.roles : s.users;
  const id = (role || user).id;
  const shown = role ? `<@&${id}>` : `<@${id}>`;
  if (action === 'add') {
    if (list.includes(id)) throw new UserError(`${shown} can already read the logs.`);
    if (s.roles.length + s.users.length >= MAX_ACCESS) throw new UserError(`At most ${MAX_ACCESS} roles and people. Remove one first.`);
    list.push(id);
  } else {
    if (!list.includes(id)) throw new UserError(`${shown} couldn't read the logs anyway.`);
    list.splice(list.indexOf(id), 1);
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  // Applied straight away when the logs exist; otherwise saved for /logs setup.
  if (s.categoryId) await buildOrExplain(interaction, s);
  settings[interaction.guildId] = s;
  save();
  const done = action === 'add' ? `${shown} can now read the logs.` : `${shown} can't read the logs anymore.`;
  await interaction.editReply({
    embeds: [embed('Who can read the logs', `${done}${s.categoryId ? '' : '\nRun `/logs setup` to make the channels.'}\n\n${whoCanRead(s)}`)],
    allowedMentions: { parse: [] },
  });
  log(interaction.client, interaction.guildId, 'staff', `🔐 <@${interaction.user.id}> ${action === 'add' ? 'let' : 'stopped'} ${shown} ${action === 'add' ? 'read' : 'reading'} the logs`);
}

async function scrolls(interaction, hours) {
  if (!Number.isInteger(hours) || hours < SCROLL_HOURS[0] || hours > SCROLL_HOURS[1]) throw new UserError('Pick 1 to 168 hours.');
  const s = settingsOf(interaction.guildId);
  s.scrollHours = hours;
  s.scrollHoursSet = true;
  settings[interaction.guildId] = s;
  save();
  await interaction.reply(privately(embed('Teleportation scrolls', `A scroll taken from the guild bank and not put back is reported in bank-logs after **${hoursText(hours)}**.`)));
  log(interaction.client, interaction.guildId, 'staff', `📜 <@${interaction.user.id}> set the teleportation scroll limit to ${hoursText(hours)}`);
}

// The logs Guild Log entries go to, and how far back their posts are looked for.
const GUILD_LOG_KINDS = ['guild', 'war', 'economy', 'bank'];
const GUILD_LOG_MARK = '*from the Guild Log, sent by ';
const REDO_LOOK_BACK_MS = 120 * 24 * 60 * 60_000;
const REDO_MAX_SCAN = 5000;

// Deletes this bot's posts copied from the Guild Log (a post that also has other lines keeps those), and makes the bot
// forget them: the next time someone opens the Guild Log, they are posted again, oldest first. Nothing else is touched.
async function redoGuildLog(interaction) {
  if (interaction.guildId !== ownServer()) throw new UserError("Guild Log entries are only posted in this bot's own server.");
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await Promise.all([...queues.keys()].filter((k) => k.startsWith(`${interaction.guildId}:`)).map((k) => flush(...k.split(':'))));
  const s = settingsOf(interaction.guildId);
  const me = interaction.client.user.id;
  const oldest = Date.now() - REDO_LOOK_BACK_MS;
  let deleted = 0;
  let edited = 0;
  for (const kind of GUILD_LOG_KINDS) {
    const channel = await fetchChannel(interaction.guild, s.channels[kind]);
    if (!channel?.isTextBased()) continue;
    let before;
    let scanned = 0;
    while (scanned < REDO_MAX_SCAN) {
      const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (!batch.size) break;
      for (const m of batch.values()) {
        scanned += 1;
        const text = m.author.id === me ? m.embeds[0]?.description : null;
        if (!text?.includes(GUILD_LOG_MARK)) continue;
        const keep = text.split('\n').filter((line) => !line.includes(GUILD_LOG_MARK));
        try {
          if (keep.length) {
            await m.edit({ embeds: [EmbedBuilder.from(m.embeds[0]).setDescription(keep.join('\n'))], allowedMentions: { parse: [] } });
            edited += 1;
          } else {
            await m.delete();
            deleted += 1;
          }
        } catch (err) {
          console.error(`logs: could not take down a Guild Log post in the ${kind} log:`, err.message);
        }
      }
      const last = batch.last();
      before = last.id;
      if (last.createdTimestamp < oldest) break;
    }
  }
  const forgot = require('./game-logs').forgetImports();
  await interaction.editReply({
    embeds: [embed('Guild Log posts taken down', `Deleted **${deleted}** post${deleted === 1 ? '' : 's'}${edited ? ` and removed Guild Log lines from **${edited}** more` : ''}.\n\nOpen \`/guild manage\` > Guild Log in Wynncraft and go through its tabs: the **${forgot}** entr${forgot === 1 ? 'y is' : 'ies are'} posted again, oldest first. Teleportation scrolls in them are not counted twice.`)],
    allowedMentions: { parse: [] },
  });
  log(interaction.client, interaction.guildId, 'staff', `🧹 <@${interaction.user.id}> took down the posts copied from the Guild Log, to post them again in order`);
}

// Returns true when the interaction was /logs.
async function handle(interaction) {
  if (!(interaction.isChatInputCommand?.() && interaction.commandName === COMMAND.name)) return false;
  client = client || interaction.client;
  try {
    if (!interaction.inGuild()) throw new UserError('This only works in a server.');
    // Only Manage Server, whatever Discord's command settings say.
    if (!interaction.memberPermissions?.has(P.ManageGuild)) throw new UserError('Only people with **Manage Server** can set up the logs.');
    const o = interaction.options;
    const sub = o.getSubcommand();
    if (sub === 'setup') await setup(interaction);
    else if (sub === 'access') await access(interaction, o.getString('action'), o.getRole('role'), o.getUser('user'));
    else if (sub === 'scrolls') await scrolls(interaction, o.getInteger('hours'));
    else if (sub === 'redo-guild-log') await redoGuildLog(interaction);
    else if (sub === 'status') await interaction.reply(privately(embed('Logs', statusText(settingsOf(interaction.guildId)))));
    else throw new UserError('Unknown option.');
  } catch (err) {
    const content = err instanceof UserError ? err.message : 'Something went wrong. Try again in a minute.';
    if (!(err instanceof UserError)) console.error('logs:', err);
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content, embeds: [], allowedMentions: { parse: [] } });
      else await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    } catch {}
  }
  return true;
}

function restore(readyClient) {
  client = readyClient;
}

module.exports = {
  COMMAND,
  KINDS,
  handle,
  restore,
  log,
  post,
  postCard,
  scrollHours,
  hasLog,
  _test: { reload: () => (settings = load()), settings: () => settings, flushAll: () => Promise.all([...queues.keys()].map((k) => flush(...k.split(':')))) },
};
