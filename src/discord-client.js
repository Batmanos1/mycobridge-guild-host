'use strict';

// The one Discord client the whole bot shares, and the server (guild) the bridge channel is in once it is known.
const { Client, GatewayIntentBits, Options, Partials } = require('discord.js');
const { presence } = require('./profile');

const discord = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message],
  // Keep in memory only what the bridge reads. By default discord.js keeps the last 200 messages of every channel in
  // the server, plus every emoji, sticker, reaction and so on. The bridge never reads those caches: history is fetched
  // (and cached briefly) and edits and deletions still arrive as partial messages. Members, users, roles, channels
  // and threads stay cached as before, since names, mentions and forum posts need them.
  makeCache: Options.cacheWithLimits({
    MessageManager: 0,
    ReactionManager: 0,
    ReactionUserManager: 0,
    GuildEmojiManager: 0,
    GuildStickerManager: 0,
    GuildScheduledEventManager: 0,
    GuildInviteManager: 0,
    GuildBanManager: 0,
    StageInstanceManager: 0,
    AutoModerationRuleManager: 0,
    ApplicationCommandManager: 0,
    GuildApplicationCommandManager: 0,
    ThreadMemberManager: 0,
    PresenceManager: 0,
    VoiceStateManager: 0,
  }),
  sweepers: Options.DefaultSweeperSettings,
  // The activity and status chosen by the bot's owner (profile.js), also kept after reconnecting.
  presence: presence(),
});

// bridge.guild is set when the bot is ready (see index.js); until then it is null.
const bridge = { guild: null };

// True for messages the bot itself posted (not through a webhook).
const isOwn = (msg) => msg.author?.id === discord.user?.id;

module.exports = { discord, bridge, isOwn };
