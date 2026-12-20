# MycoBridge Guild Host

This bot links your guild's Discord server to the MycoBridge mod. Once it runs, your members get:
- your Discord channels in the game,
- guild chat copied to Discord,
- your own ranks and badges.

Every guild runs its own copy of the bot. Your channels, ranks, roles and messages stay on your bot and never go through anyone else's.

## Two ways to run it
- **The app (Windows):** download `MycoBridge-Guild-Host-Setup-<version>.exe` from the [releases page](https://github.com/Batmanos1/mycobridge-guild-host/releases) and open it. Its **Get started** page walks you through every step below, with a button that adds the bot to your server with the right permissions. It shows the bot's console, stats, data files and changelog, and keeps your token encrypted on your computer. Your computer must stay on while members play. Nothing has to be set up on your network: members connect through Sporax, MycoBridge's own bot, end-to-end encrypted (Sporax only passes the data on and can't read it).
- **A host (any system):** run the bot on a small Node.js host so it's always online. This guide is for that: follow every step below.

Either way, steps 1, 4 and 5 are the same. In the app, step 3's settings are the fields in **Settings**.

You'll need:
- **A Discord bot account.** It's free, and step 1 shows how to make one.
- **A place to run the bot.** This can be any host that runs Node.js 18 or newer and lets other computers connect to it. Small hosts made for Discord bots work.
- **10–20 minutes.**

## 1. Make the Discord bot
1. Go to https://discord.com/developers/applications and press **New Application**. Give it your guild's name.
2. Open **Bot**, press **Reset Token** and copy the token. This is the bot's password: never share it or post it anywhere.
3. On the same page, turn on **Message Content Intent**. Without it the bot can't read the messages it shows in the game.
4. Open **OAuth2 > URL Generator**:
   - Tick **bot** and **applications.commands**.
   - Under permissions, tick: View Channels, Send Messages, Read Message History, Manage Webhooks, Attach Files, Embed Links, Manage Roles, and Manage Threads.
   - Open the link it gives you and add the bot to your server.

## 2. Put the bot on your host
1. Upload this folder to your host. The `app` folder is only for the desktop app: you can leave it out.
2. Run `npm install --omit=dev` there. This downloads what the bot needs (and skips the desktop app's tools).
3. Copy `.env.example` to a new file called `.env` and fill it in (step 3).
4. Start it with `node index.js`. Most hosts have a Start button that does this.

## 3. The settings (`.env`)
Only the first three are needed. Leave the rest as they are until you want them.

| Setting | What it is |
|---|---|
| `DISCORD_TOKEN` | The token from step 1. |
| `GUILD_NAME` | Your Wynncraft guild's exact name, e.g. `MycoRealm`. Only its members can connect. |
| `GUILD_PREFIX` | Your guild's tag, e.g. `MYCR`. Used to check it's the right guild. |
| `BRIDGE_CHANNEL_ID` | Optional. The Discord channel guild chat is copied into. Left empty, guild chat isn't copied (everything else works, and the bot uses the one Discord server it's in). In Discord, turn on Developer Mode (Settings > Advanced), then right-click the channel and pick **Copy Channel ID**. |
| `PUBLIC_URL` | Optional. Leave it empty and members connect through Sporax, end-to-end encrypted, with nothing to set up (the bot prints its address when it starts). Only if your host gives the bot its own secure address, put it here (starting with `wss://`, e.g. `wss://my-guild-bot.example.com`) and members connect to it directly. A forwarded port on its own isn't enough: a `wss://` address needs a certificate, which hosts and tunnel services give you. |
| `PORT` | Only with `PUBLIC_URL`: the port your host tells you to use. It's often set for you. |
| `DISCORD_INVITE_URL` | Optional. Your server's invite, shown as a **Join Discord** button in the game. |
| `LINKED_ROLE_ID` | Optional. A role given to members who link their Discord account. |
| `RANK_EDITORS` | Optional. Players besides the guild owner who may edit ranks and channels (Minecraft names or UUIDs, comma separated). A name is locked to the guild member who has it the first time the bot sees them, so someone who takes the name later gets nothing. |
| `MONGODB_URI` | Optional. A MongoDB database to keep a copy of the bot's files, in case your host loses them. Without it the bot keeps everything in small files next to it. |

Leave `THEME_CATALOGUE_ID` empty. The theme catalogue and the list of guild bots are shared by everyone and live on Sporax, MycoBridge's own bot.

## 4. Tell MycoBridge where your bot is
1. Join Wynncraft as your guild's owner or a chief.
2. Open the MycoBridge menu (`/mb`), go to **Guild editor** and press **Set up MycoBridge for (your guild)**.
3. Paste your bot's address and press **Save**. That's `PUBLIC_URL` if you set one, otherwise the `wss://…/via/…` address the bot prints when it starts (`Members connect at …`). MycoBridge checks with Wynncraft that you're the owner or a chief. Once it's set, only the owner can change it, and the same bot can't be set up for a second guild.

From then on, your members' games connect to your bot by themselves, with nothing to set up.

Run one copy of the bot at a time. Through Sporax, a second copy with the same data (say, the old host left on after moving) is kept off Discord and says so in its console, until the first one stops. Keep `tunnel-key.json` (next to the bot, or in its data folder) private and with the rest of the bot's files: it's what proves to the games that they reached your bot.

## 5. Set up your channels and ranks
In the game, open **Guild editor** (`/mb ranks`) as the guild owner:
- **Channels:** pick which Discord channels show in the game, and which ranks can see and write in each.
- **Ranks:** add your own ranks and badges, give them colours and descriptions, and link them with Discord roles.
- **Permissions:** let trusted members help manage.

For Discord roles to follow ranks, the bot's own role must be **above** those roles in your server's role list. For safety, the bot never gives a role with powerful permissions (Administrator, Manage Server, Manage Roles, Manage Channels, Manage Webhooks, Manage Messages, Ban, Kick, Timeout or Mention @everyone).

## Make it your own
Give your bot its own name, profile picture, About me, status and activity ("Playing …", "Watching …", "Listening to …", "Competing in …", "Streaming …" or a custom status). In the app: **Settings > Bot profile**. On a server: the `BOT_` settings in `.env`. Or set the name and picture in the Discord Developer Portal as usual.
The only thing that stays is the credit: "Using MycoBridge by MycoRealm [MYCR]" as the last line of the bot's About me and in small under its activity.

## Moving to another computer or host
Your data (ranks, channels, linked accounts and the rest) can move with the bot, between the app and a server too, through MongoDB:
1. Set `MONGODB_URI` (and `MONGODB_DB`) on the old bot and let it run once: it copies all its data to MongoDB, and keeps it up to date from then on.
2. Stop the old bot.
3. On the new computer or host, set the same `MONGODB_URI` and `MONGODB_DB` and start it once with `DATA_FROM_MONGODB=yes` (in the app: **Files > Take the data from MongoDB at the next start**). It uses MongoDB's copy of everything; any files it already had are kept in `data-backup/`. Set it back to `no` afterwards.
If the old bot is still running on the same data, the new one says so in its log: stop one of them, or they overwrite each other's changes.
Without MongoDB: copy the `.json` files from the old bot's folder (the app: **Files > Open folder**) to the new one.

## Keeping the bot up to date
New MycoBridge versions often need the newer bot for their new features. Older MycoBridge versions keep working on a newer bot, so updating never breaks anyone.
- **It checks by itself:** when it starts and every 12 hours. Your guild's owner is also told in game when your bot is older than the newest one.
- **In the app:** a popup asks whether to update now or later. "Update now" downloads the new version, checks it, installs it and opens the app again. Your settings and data are kept.
- **On a server:** the console asks `Update now? [y/N]`. Type `y` and press Enter (on most hosting panels, in the console's command box), then restart the bot when it says so. Type `update` any time later if you said no. Set `AUTO_UPDATE=yes` in `.env` to update without being asked, or `AUTO_UPDATE=off` to only be told.
- **Safe updates:** every update is signed by MycoBridge and checked before anything is changed: a changed or fake download is refused. Only the bot's code is replaced; your `.env`, your `.json` data files and `node_modules` are never touched, and the replaced files are kept in `update-backup/`.
- **By hand:** stop the bot, replace its files with the new release's (keep your `.env` and the `.json` files next to `index.js`), run `npm install --omit=dev`, and start it again.

## Is it safe?
- **Logging in:** players log in with Minecraft's normal login check. Their password and login token only ever go to Mojang, never to your bot.
- **Messages:** the bot doesn't keep message history. Messages are only held in memory for about a minute.
- **Opting out:** anyone on your Discord can use `/optout` to keep their messages out of the game.

## License
You may download this bot and run it for your own guild. You may not share, sell or publish it or a changed version. See [LICENSE](LICENSE).
