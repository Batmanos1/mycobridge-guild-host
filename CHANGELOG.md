# MycoBridge Guild Host changelog

## 1.0.9.17
- **Behind the scenes:** the log channels can post a single card at once, for a feature only MycoBridge's own server uses. Nothing changes for your bot or your members.

## 1.0.9.16
- **Behind the scenes:** `/link` and `/unlink` share their code with a new feature that only MycoBridge's own server uses. Nothing changes for your bot or your members.

## 1.0.9.15
- **A shorter `/link` reply.** It shows two steps (join Wynncraft with MycoBridge, then type `/dc link CODE`) and a live countdown until the code expires, instead of a paragraph.

## 1.0.9.14
- **Your bot connects through hub.sporax.org now.** Bots without an address of their own reach members through MycoBridge's server, and some internet providers block the hosting company it runs on. Your bot now connects to hub.sporax.org first and to the old address if that fails, so it keeps working on those connections. Your members' address doesn't change.

## 1.0.9.13
- **The app's header fits again.** The credit has its own line under the version, and the header grows to fit, so it no longer pushes up and cuts off the app's name.

## 1.0.9.12
- **Visitors' badges show in chat.** Your bot now passes on the names of MycoBridge players outside the guild, so members' games put their theme's badge (or the mushroom) next to their name in chat and the tab list, not only above their head. Members need the newest MycoBridge for this.

## 1.0.9.11
- **Guild Log entries now post in order.** When a member opens a Guild Log tab, its pages arrive newest page first. Your bot now waits a few seconds for the rest of the tab, then posts everything together, oldest first. Before, the oldest page ended up at the bottom of the channel.
- **New: `/logs redo-guild-log`.** Fixes Guild Log posts that came out in the wrong order. Your bot deletes its posts copied from the Guild Log and forgets them; the next time someone opens the Guild Log, they're posted again, oldest first. Lines posted live from chat, scroll alerts and everything else stay. Scrolls aren't counted twice.

## 1.0.9.10
- **Nothing gets missed while nobody's online.** When a member on the newest MycoBridge opens Wynncraft's Guild Log (`/guild manage` > Guild Log) and looks through its tabs, your bot posts whatever its log channels don't have yet, with the real time it happened and who sent it. Entries already posted are never posted twice.
- **New channel: economy-logs**, for territory bonuses and upgrades, the guild headquarters and resource warnings. Run `/logs setup` once to add it.
- **guild-logs** now also gets guild boosts, plus what only the Guild Log has: rewards handed out, invites, rank changes and level ups.
- **Teleportation scrolls are due back within 1 hour** now (it was 24). If you picked a time yourself with `/logs scrolls`, it stays. A scroll put back with a charge used counts as put back.
- Your guild's owner and chiefs get a reminder to open the Guild Log when they log in, once a session.

## 1.0.9.9
- **In-game logs now really arrive.** Wynncraft hides a few invisible characters at the start of its guild messages, and they stopped your bot from recognising any of them, so nothing reached `bank-logs`, `war-logs` or `guild-logs`. They're ignored now. Members also need MycoBridge 1.0.8.3 or newer, which has the same fix.

## 1.0.9.8
- **More reliable connection through Sporax.** If your bot has no address of its own, one oversized message from anyone could cut its connection to Sporax, and every member was dropped until it reconnected. Sporax now stops such messages before they reach your bot, and your bot also accepts more room, so this can't happen again.
- Nothing changes in how you run the bot.

## 1.0.9.7
- **Private log channels.** Run `/logs setup` in your Discord (Manage Server) and the bot makes a **Logs** category with `bank-logs`, `war-logs`, `guild-logs`, `staff-logs`, `member-logs` and `bot-logs`. Nobody can see it except Discord admins and the roles or people you add with `/logs access`, and nobody but the bot can write in it. `/logs status` shows where everything is.
- **The bot needs Manage Channels and Manage Roles** to make the channels. If it's missing one, `/logs setup` tells you which.
- **In-game logs:** members on the newest MycoBridge pass on Wynncraft's own guild announcements: guild bank deposits and withdrawals, wars queued, territories taken or lost, new members, weekly objectives and guild raids finished. When several members are online each line is still posted once, and one only a single game saw is marked "seen by 1 player".
- **Teleportation scrolls:** a scroll taken from the guild bank and not put back within 24 hours is posted in `bank-logs`, and again if it comes back late. Change the time with `/logs scrolls hours:` (1 to 168). Only withdrawals two games saw (or the only game online) count, so one made-up line can't blame anyone.
- **staff-logs:** ranks given and taken, rank and permission changes, and channel edits from the in-game editor. **member-logs:** Discord accounts linked and unlinked, and opting in or out. **bot-logs:** the bot starting, updates, missing permissions and a full disk.
- Log lines never ping anyone. Members on older MycoBridge versions keep working as before; they just don't send in-game logs.

## 1.0.9.6
- **Players outside your guild show their theme's badge.** Members on the newest MycoBridge see it in front of a visitor's name, like their guildmates' badges. A personal theme that isn't in the catalogue still shows the normal mushroom.
- Nothing about a visitor is kept: their badge goes away when they leave.

## 1.0.9.5
- **Threads in the game.** Public threads in your mirrored channels now show for members on the newest MycoBridge: a card under the message the thread was started on, with its name and message count. Members can open it, read it and reply. Locked threads are read-only.
- **Private threads are never shown.** Only the people added to them can read them, as on Discord.
- Members on older MycoBridge versions keep working as before; they just don't see threads.

## 1.0.9.4
- **Safer pictures.** A GIF made to claim a giant size could crash the game of members on MycoBridge 1.0.8 or older. Your bot no longer passes such GIFs on, and leaves out their links when Discord reports them as huge. MycoBridge 1.0.9 refuses them by itself too.
- **Ranks never hand out powerful Discord roles.** A rank can't be linked to a role with Administrator, Manage Server, Manage Roles, Manage Channels, Manage Webhooks, Manage Messages, Ban, Kick, Timeout or Mention @everyone. If one of your ranks is already linked to such a role, the bot stops giving it out (people who have it keep it). Use a role without those permissions instead.
- **Rank editors are locked to their account.** Names in `RANK_EDITORS` still work, but each one is locked to the guild member who has it the first time the bot sees them, so someone who takes that name later can't edit anything. You can also use UUIDs.

## 1.0.9.3
- **Channel names stay names.** If Discord has trouble when your bot starts, or the bot can't see a channel any more, members used to see that channel as a long number in the game. Now it keeps its last name, and the bot tries again every minute until it can read it.
- **The console tells you why.** It says how many channels couldn't be read and Discord's reason (at most every 30 minutes), so you know to check the bot's **View Channel** permission.

## 1.0.9.2
- **Keeps running in the system tray.** Closing the window now leaves the app (and your bot) running in the tray. Click the icon to open it again, or right-click it to start or stop the bot, check for updates, or quit. You can turn this off in **Settings**.
- **Updates show up much sooner.** The app checks every 30 minutes (and when you open it from the tray), and a bot on a server checks every hour. While the app is in the tray, a notification tells you when an update is out.
- **On a server:** type `check` in the console to look for an update straight away. The same update is only asked about again every 6 hours, so your console doesn't fill up.
- **The guild chat channel is optional.** Leave it empty and everything else works (your channels, ranks and roles in the game); guild chat just isn't copied to Discord, and members' games don't send it. The bot uses the one Discord server it's in.

## 1.0.9.1
- **No more port forwarding.** Leave the public address empty and your members connect through Sporax, MycoBridge's own bot. Nothing to set up on your network, and it works from any home computer.
- **End-to-end encrypted.** Each member's game and your bot agree on keys only the two of them know, and your bot proves it's really your bot. Sporax only passes the data on: it can't read or change it, and keeps nothing.
- **Light on Sporax:** the encryption, compression and pictures are all handled by your bot, so Sporax stays fast for every guild. Big messages are compressed before they're sent.
- **One bot per guild:** once your guild has a bot, only your guild's owner can change or remove it, and the same bot can't be set up for a second guild. If a second copy of your bot starts (say, the old host left on after moving), it stays off Discord and says so until the first one stops.
- **Your bot's address is in the app:** Get started (step 6) shows it with a Copy button. Paste it in game once, as before.
- Have your own secure address (wss://) on a server? Put it in Settings and members connect to it directly, as before.
- **Smaller, much faster install:** the app is packed into a few files instead of thousands (Windows checked each one, which made installing slow), and only the English language files are included.
- Needs MycoBridge 1.0.9. Members on an older version keep working as visitors until they update.

## 1.0.9
- **First release.** Links your Wynncraft guild's Discord server to the MycoBridge mod (1.0.9 or newer): your Discord channels in the game, guild chat in your Discord, and your own ranks and badges.
- **The app (Windows):** runs the bot on your computer, with its console, live stats, your data files with backups, this changelog, and a button to download this version's source.
- **Your token stays safe:** the app keeps it encrypted on your computer and never shows it again.
- **Updates, always checked:** the app asks with a popup (Update now / Later) and updates itself. A bot on a server asks in its console (`[y/N]`), or updates by itself with `AUTO_UPDATE=yes`. Every update is signed by me and checked before anything changes, and your settings and data are always kept.
- **An installer now:** the app installs for your Windows account only (no admin needed), with a Start menu and desktop shortcut.
- **Make it your own:** give your bot its own name, profile picture, About me, status and activity (Playing, Watching, Listening to, Competing in, Streaming or a custom status). The only thing that stays is a small credit: "Using MycoBridge by MycoRealm [MYCR]" at the bottom of its About me and under its activity.
- **Move it without losing anything:** with MongoDB, your data follows the bot to another computer or host, between the app and a server too. Start the new one once with "take the data from MongoDB" and it picks up where the old one stopped (anything it already had is backed up first). If the old one is still running on the same data, the log says so.
- Runs on any Node.js host too, without the app.
