'use strict';

// The bot's slash commands in Discord: /link, /unlink, /optout, /optin and /bridge. (Channels used to come from .env
// lines that /envsnippet wrote; they are in channels.json now, edited in game with /md channels.)
const { MessageFlags, PermissionFlagsBits } = require('discord.js');
const { GUILD_NAME, GUILD_PREFIX, REPORT_CONTACT } = require('./config');
const { cleanText, limited } = require('./util');
const { bridge, discord } = require('./discord-client');
const { links, optedOut, saveLinks, saveOptOut } = require('./store');
const { startLink, setRole, roleName } = require('./linking');
const { channelIds } = require('./channels');
const ranks = require('./ranks');
const admin = require('./admin');
const { forgetAllHistory } = require('./messages');
const catalogue = require('./catalogue');
const addons = require('./addons');
const logs = require('./logs');

const COMMANDS = [
  { name: 'link', description: 'Link your Minecraft account to your Discord account' },
  { name: 'unlink', description: 'Remove the link to your Minecraft account' },
  { name: 'optout', description: 'Stop your messages being shown in the Minecraft mod' },
  { name: 'optin', description: 'Allow your messages to be shown in the Minecraft mod again' },
  { name: 'bridge', description: 'What this bot does, and how to report a problem' },
  logs.COMMAND,
  // Only for people who may manage threads (moderators); used inside a theme catalogue post.
  {
    name: 'catalogue-unhide',
    description: 'Show this reported theme in the game catalogue again (forgets its reports)',
    default_member_permissions: String(PermissionFlagsBits.ManageThreads),
  },
];

function aboutText() {
  const channels = channelIds().map((id) => `<#${id}>`).join(' ');
  const contact = REPORT_CONTACT ? cleanText(REPORT_CONTACT, 200) : 'a server moderator';
  return [
    `**${discord.user?.username || 'This bot'}** mirrors some channels into the MycoBridge Minecraft mod for members of ${GUILD_NAME} [${GUILD_PREFIX}], and sends guild chat and /dc messages back here.`,
    `Mirrored channels: ${channels}`,
    'It shows messages as they are posted, plus edits and deletions. It does not keep message content (only a one minute memory cache). If you use /link it also stores your Discord id and Minecraft account.',
    'Not comfortable with your messages being shown in the game? Use /optout. /optin undoes it.',
    `To report a problem or ask for something to be removed, contact ${contact}.`,
    '-# Using MycoBridge by MycoRealm [MYCR]',
  ].join('\n');
}

// ---- the commands ----
// Each one gets the interaction and say(), which answers so only that user sees it.
const handlers = new Map([
  ['link', async (i, say) => {
    if (limited(`slink:${i.user.id}`, 3, 60000)) return say('Slow down, try again in a minute.');
    const existing = links[i.user.id];
    if (existing) return say(`You are already linked to ${existing.name}. Use /unlink first.`);
    const code = startLink(i);
    const role = roleName();
    await say(
      `Your code is **${code}**. In Minecraft, on Wynncraft with the mod, type \`/dc link ${code}\` within 10 minutes.\n`
      + 'Once linked, your messages show your Minecraft name in the game.'
      + (role ? ` You will also be given the **${role}** role. It is removed if you /unlink or leave the guild.` : '')
      + '\nNothing changes on your account unless you finish that step.',
    );
  }],
  ['unlink', async (i, say) => {
    if (!links[i.user.id]) return say('You are not linked.');
    const { uuid } = links[i.user.id];
    delete links[i.user.id];
    saveLinks();
    await setRole(i.user.id, false);
    await ranks.onUnlink(uuid, i.user.id);
    admin.announceLinked();
    logs.post('member', `🔗 <@${i.user.id}> unlinked their Minecraft account`);
    await say(roleName() ? `Unlinked, and the **${roleName()}** role was removed.` : 'Unlinked.');
  }],
  ['optout', async (i, say) => {
    optedOut.add(i.user.id);
    saveOptOut();
    logs.post('member', `🙈 <@${i.user.id}> opted out: their messages aren't shown in the mod`);
    forgetAllHistory();
    await say('Done. Your messages will no longer be shown in the Minecraft mod. Messages already shown can\'t be taken back from people\'s screens, and none are stored. /optin undoes this.');
  }],
  ['optin', async (i, say) => {
    optedOut.delete(i.user.id);
    saveOptOut();
    logs.post('member', `👀 <@${i.user.id}> opted back in: their messages are shown in the mod again`);
    forgetAllHistory();
    await say('Your messages can be shown in the Minecraft mod again.');
  }],
  ['bridge', async (i, say) => {
    await say(aboutText());
  }],
  ['catalogue-unhide', async (i, say) => {
    if (!i.memberPermissions?.has(PermissionFlagsBits.ManageThreads)) return say('Only moderators can do that.');
    if (!catalogue.isCatalogue(i.channel?.parentId)) return say('Use this inside a theme catalogue post.');
    catalogue.unhide(i.channelId);
    await say('Done. Its reports are forgotten and it shows in the game catalogue again.');
  }],
]);

async function onInteraction(i) {
  if (!i.isChatInputCommand() || !bridge.guild || i.guildId !== bridge.guild.id) return;
  if (i.commandName === logs.COMMAND.name) return logs.handle(i);
  const handler = handlers.get(i.commandName);
  if (!handler) return;
  const say = (content) => i.reply({ content, flags: MessageFlags.Ephemeral });
  try {
    await handler(i, say);
  } catch (err) {
    console.error(err.message);
  }
}

// Registers the commands in the bridge channel's server.
async function registerCommands(guild) {
  // Add-ons' commands (Sporax only) go in the same list: set() replaces every command the bot has here.
  await guild.commands.set([...COMMANDS, ...addons.commands()]);
}

module.exports = { onInteraction, registerCommands };
