# Menagerie

![Menagerie backs up an Orca bot with its memory to a private repo or shares a blueprint without memory in a project repo.](assets/images/cover.jpg)

**Move your Orca setup to another computer without rebuilding everything by hand.**

Menagerie is a free, open-source plugin for Orca. It backs up your Orca bots and project list to a private Git repository that you own, and brings them back on any Linux, macOS or Windows computer. It can also share a bot with everyone who works on a project.

*New to Git? A **repository** (or "repo") is a folder whose history Git keeps, usually with an online copy on a site such as GitHub.*

## Install and get started

You need **Orca 1.4.328 or newer** and **Git** signed in to your Git host.

1. Find **Menagerie** in Orca's plugin marketplace, review the permissions and install it.
2. Open **Menagerie** in the sidebar. All setup happens in this panel, organized into three tabs:
   - **Sync:** Locked to the bot you currently have open in Orca (shown as a non-editable **Bot** name). Pick **Private backup** in the **Project** dropdown to **Save \<Bot\>** or **Restore \<Bot\>**, or pick a workspace project to **Share \<Bot\>** (with optional settings tucked under **Options**). Use **Refresh** to reload status; a compact Settings link appears only when setup needs attention.
   - **Restore:** Automatically targets the bot you currently have open in Orca (matching by ID or name, with no multi-select bot list) so you can click **Restore \<Bot\>**, or expand **Options** for a one-shot **Overwrite local copy**. When no matching bot is open, Menagerie lists your saved bot names in plain text so you know what name to create on a new computer. **Projects** and **Project bot blueprints** (always available, even without a private backup repo) are tucked into collapsed sections, followed by the **After restoring or importing** checklist.
   - **Settings:** Private backup configuration, merged **Check setup** (items that need attention, **Connected** / **Connect**, **Backup folder**, **Changes**, and system/privacy checks), and collapsed **Advanced save** for multi-bot or project saves.
3. To share or import a bot without setting up private backups: open a bot and choose a project on **Sync** to click **Share \<Bot\>**, or open **Restore**, expand **Project bot blueprints**, and click **Import \<Bot\>**.

For personal backups, open the **Settings** tab (or click the compact Settings link on **Sync**), enter your **Private backup repo URL**, and click **Save settings**. Menagerie checks that the repo is private, then connects to it right away.

**Save**, **Restore**, **Share**, **Import**, **Connect**, **Set up backup folder** and **Update backup folder** start with one click. Check your selections first. The job card shows progress, changes, warnings, errors and next steps. If a safety check blocks the action, the card says **Nothing was changed** and lists the problems to fix.

## Why Menagerie exists

If you work across more than one computer—say a Linux workstation at your desk and a Mac or Windows laptop on the road—switching machines in Orca means setting up every bot, instruction file, skill, memory note, and code repository all over again.

Menagerie fixes that with three simple rules:
- **You choose the destination.** Use your private repo for backups or a project branch for team blueprints.
- **Each computer keeps its own paths.** Your Linux box can keep code in `/home/you/code` while your Windows laptop uses `C:\dev`, with no conflicts between them.
- **Your private stuff stays private.** Secrets, logins, and Orca's internal databases are never uploaded, and bot memory only goes to your private repository.

## Two ways to use Menagerie

You can use either one, or both.

### 1. Back up your own setup (private backup repo)

**Best for:** moving your bots and projects between your own computers.

Menagerie saves your project list and your bots to a private repo you control. That includes each bot's instructions (`SOUL.md`), memory (`MEMORY.md` and `memory/`), skills (`skills/`) and settings. On another computer, Menagerie copies down missing projects, links the ones you already have, and restores your bots.

**Want to see your backups as normal files?** Enter a **Backup folder location** on the **Settings** tab. Leave it blank to use Menagerie's default storage without an extra visible copy.

For example, if your repo is called `my-backups.git`, Menagerie creates a folder called `my-backups` inside the location you choose. Clicking **Save settings** connects to your repo and creates this copy right away, even if the repo is still empty. Changing or clearing the setting leaves the old copy where it is.

If you were offline or Menagerie was busy with another job, finish by hand on the **Settings** tab. Click **Connect** if the repo is not connected yet. Under **Backup folder**, choose **Set up backup folder** if the copy is missing, or **Update backup folder** if it is behind. Saving and restoring can also update the copy when Git can bring it up to date without replacing your edits.

**Can I edit files in the backup folder?** Yes. Menagerie leaves your edits untouched, but they are not in your backups yet. To add them, open a terminal in that folder and run:

```sh
git add -A
git commit -m "Update my bots"
git push
```

`git commit` records your edits, and `git push` uploads them. Until then, the panel shows a reminder on **Settings** (and a compact Settings link on **Sync**). Saving and restoring keep working. Menagerie's secret scan does not check what you push by hand, so look for passwords and keys first.

**What if a save hits a conflict?** This can happen when the same file changed both on this computer and in your backup. If this computer has the copy you want to keep:

1. Open the bot, go to **Sync** and choose **Private backup**.
2. Expand **Options** and turn on **Overwrite backup copy**.
3. Click **Overwrite \<Bot\> in backup**.

This replaces that bot's instructions, skills and memory in your private backup with this computer's copy, instead of combining the two. Your other bots in the backup are not touched. Secret scanning and the private repo check still run, and can still stop the save.

The switch is off by default and works for one save, then turns itself off. To overwrite from a multi-bot save, open **Settings** → **Advanced save**, select the bot and turn on its own **Overwrite backup copy** switch. The switch is only for private backups, not for bots shared through a project.

**Restoring onto a newly created bot:** On a new computer, create a bot in Orca with the same name as a saved bot (the **Restore** tab lists your saved bot names in plain text whenever no matching bot is open), open it, and click **Restore \<Bot\>**. Menagerie recognizes Orca's default starter `SOUL.md` and `MEMORY.md` on a first-time restore, so restoring onto a freshly created bot works cleanly in one click without `both_added` conflicts.

**What if a restore hits a conflict, or you want the backup copy instead?** If the backup has the copy you want to keep on this computer:

1. Open the bot in Orca and go to **Restore**.
2. Expand **Options** and turn on **Overwrite local copy**.
3. Click **Overwrite \<Bot\> on this computer**.

This replaces this computer's `SOUL.md`, `skills/`, `MEMORY.md`, and `memory/` for that bot with the backup copy (including removing local-only skills and memory files). Menagerie saves a local safety backup of your existing files before writing anything. The switch is off by default and resets automatically after one click or when you switch tabs or bots.

### 2. Share a bot with your team (bot blueprints in a project repo)

**Best for:** giving everyone on a project the same bot.

A **bot blueprint** is a bot's instructions, skills and settings, stored inside a project's own repo. It **never** includes the bot's memory. Memory stays private.

You do **not** need a private backup repo to share a bot or to use a shared one.

**To share a bot:**

1. Add the project to Orca. It needs an online Git repository you can push to.
2. Open the bot you want to share in Orca, then open **Menagerie** → **Sync**. The **Bot** name is locked to the currently open bot.
3. Choose the project from the **Project** dropdown. Expand **Options** if you want to change the **Project branch**, **Short name**, optional **Purpose**, or **Replace saved settings**.
4. Click **Share \<Bot\>**.

Menagerie puts the blueprint on a new branch (a separate copy of the project where changes can be reviewed). It does not touch your project folder or current branch. If you use GitHub and its `gh` tool is signed in, Menagerie also opens a **pull request**, which asks your team to accept the change. Otherwise, open one yourself from that branch.

If the project already shares that bot, its saved settings and tools stay the same unless you turn on **Replace saved settings** under **Options**. If you do have a private backup repo, you can also share a bot during a multi-item save: open **Settings**, expand **Advanced save**, and turn on **Publish a bot blueprint**.

**To use a shared bot:**

1. Add the project to Orca and bring its local branch up to date. Menagerie reads committed files from the project’s base branch, or the current branch when no base branch is set.
2. Open **Menagerie** → **Restore** (click **Refresh** if you just updated the project) and expand **Project bot blueprints**. Bots shared by your projects appear there even without a private backup repo.
3. Check the project and branch. If the blueprint includes tool commands, read them under **Tools it adds** above the Import button.
4. If you trust the project and its commands, click **Import \<Bot\>**. If Orca needs you to create or accept the bot first, do that, then import it again to add its files.

The bot's memory on your computer stays on your computer. Importing a blueprint never uploads it.

## Built-in safety checks

- Menagerie refuses to back up to a repo it can see is public.
- It scans files and changes it is about to upload for passwords and API keys.
- It keeps a copy of your bot files before replacing them.
- **Restore** checks that each bot's AI agent and model are available on this computer before it changes any files, whenever Orca can report them.
- It stops with a clear message if two different bots would use the same short name.
- It combines `MEMORY.md` line by line, so notes added on two computers both survive.

### Permissions explained plainly

Menagerie runs as a `trusted-worker` plugin, which means it runs with your normal user access on your computer (not inside a locked sandbox). It needs that access to run Git, run Orca's command-line tool, and read or write your bots' files. Menagerie has no server of its own and collects no data—it talks only to Git (and GitHub's `gh` tool, if installed).

| Orca permission | Why Menagerie asks for it |
| --- | --- |
| Read your projects and workspaces | To see your registered projects and folders (Menagerie does not read your terminals). |
| Store its own data | To remember local folder mappings and what was last synced. |
| Read and change its own settings | To read your backup and command-line preferences. |
| Show notifications | Reserved for desktop status messages (not used yet). |

## Quick start for your own backups

*Only here to use a bot your team shared? Follow [Share a bot with your team](#2-share-a-bot-with-your-team-bot-blueprints-in-a-project-repo) instead.*

1. **Create an empty private repo** (for example on GitHub) for your backups.
2. In the **Menagerie** sidebar, open the **Settings** tab (or click the Settings link on **Sync**) and paste its address into **Private backup repo URL**. Leave passwords and tokens out of the URL.
3. If you want a visible copy, enter a **Backup folder location** on the **Settings** tab. Click **Save settings**. Menagerie checks that the repo is private, connects to it and creates the visible copy if you asked for one.
4. Still on **Settings**, look under **Check setup** for **Connected**. If you see **Connect** instead (for example, because you were offline), click it. Click **Check setup** anytime if you need help connecting or want to inspect **Connected**, **Backup folder**, **Changes**, and system checks.
5. On your main computer, open a bot and go to **Sync**, choose **Private backup** in the **Project** dropdown, and click **Save \<Bot\>** (or **Restore \<Bot\>** to pull updates for that bot). To save multiple bots or your project list at once, open **Settings** and expand **Advanced save**, choose the items and click **Save selected**.
6. On another computer, enter the same repo URL on **Settings** and click **Save settings**, then open **Restore**.
   - **To restore a bot:** Open the bot in Orca and click **Restore \<Bot\>**. If the bot does not exist on this computer yet, check the plain-text list of saved bot names on **Restore**, create a bot in Orca with that name, open it, and click **Restore \<Bot\>** (Menagerie recognizes Orca's default starter `SOUL.md` and `MEMORY.md` so first-time restore works without `both_added` conflicts).
   - **To restore projects:** Expand **Projects**, choose the projects to bring back, enter a **Folder for cloned projects** such as `~/Code` if any selected project is missing on this computer (projects already on the computer need no folder), and click **Restore projects**.

When you save a new bot from **Advanced save**, only its **Agent** is required (for example `claude` or `codex`). **Purpose** is optional. If you leave it blank, Menagerie fills it in from the bot's `SOUL.md`, or from the bot's name. First saves from **Sync** use Orca defaults automatically.

## What is synced vs. never synced

| Synced | Never synced |
| --- | --- |
| Project names, Git URLs, and relative folder names | Your project's source code (cloned from its own Git URL) |
| Bot instructions (`SOUL.md`) and skills (`skills/`) | Orca-generated files (`AGENTS.md`, `CLAUDE.md`, `bot.json`) and symlinks |
| Bot memory (`MEMORY.md` and `memory/`), **private repo only** | Chats, terminal history, worktrees, and unpushed code |
| Bot settings you enter (agent, purpose, model, effort, work choices) | Orca's internal SQLite databases |
| Non-secret MCP tool names and URLs/commands | Passwords, API keys, tokens, cookies, and account sign-ins |

> **Good to know:** Secret scanning is strong, but not magic—never paste real secrets into bot files. Also, files in your private Git repository are stored as plain text (not encrypted), and Git keeps history of older commits.

## One-time steps on a new computer

Because Menagerie never copies logins, do these once per machine (after Git sign-in, the **After restoring or importing** checklist on the **Restore** tab lists the rest for you to tick off):
- [ ] Sign in to Git so it can reach your repositories.
- [ ] Create or accept any missing bots in Orca, then run **Restore** once more to fill in their files.
- [ ] Set **Use worker agents** and **Track tasks and questions** in Orca’s **Bot Settings**. Orca blocks plugins from changing them automatically.
- [ ] Sign in to your AI agents (Claude, Codex, Gemini) and any connectors or MCP tools.

## Troubleshooting

- **Missing `menagerie.json` after a trial?** On **Sync**, click **Refresh** (or connect on **Settings** if needed). Click **Save \<Bot\>** (or **Advanced save** on **Settings**) to recreate the private repo’s index at its root. This works when the latest commit is empty or contains only Menagerie’s original, unchanged `.gitignore` and `.gitattributes`. If other files remain, including partial backups, restore the index from Git history or choose a new empty private repo.
- **Project index missing?** Sharing a blueprint adds `.menagerie/menagerie.json` on the review branch, even if the blueprint is unchanged. Older blueprints still work without it.
- **Restore works but Save or sharing is blocked?** Files such as `bots/<name>/memory/README.md` can look like private bot notes. Restore ignores those unrelated files. Menagerie blocks Save or publication involving that project to avoid sharing private data.
- **Save stopped by a conflict?** If this computer has the copy you want to keep, turn on **Overwrite backup copy** and save again. See [Back up your own setup](#1-back-up-your-own-setup-private-backup-repo).
- **Restore stopped by a conflict?** Open the bot, go to **Restore**, expand **Options**, turn on **Overwrite local copy**, and click **Overwrite \<Bot\> on this computer** to replace local `SOUL.md`, `skills/`, `MEMORY.md`, and `memory/` with the backup copy (Menagerie saves a local safety backup first). See [Back up your own setup](#1-back-up-your-own-setup-private-backup-repo).
- **Start with Check setup:** Open the **Settings** tab and click **Check setup** (or run the command **Menagerie: Check Setup**). It checks Git, Orca, your settings, repo privacy, the optional backup folder, and any changes or items that need attention.
- **A shared bot does not appear?** Make sure the project is in Orca and its blueprint has been merged (accepted into the project's main branch). Update your local copy of that branch, click **Refresh** on **Sync**, and check **Project bot blueprints** on **Restore**.
- **The backup folder shows a warning?** Menagerie found edits or a different setup there and left the folder alone. See [Back up your own setup](#1-back-up-your-own-setup-private-backup-repo).
- **Linux `orca` command opens a screen reader:** Ubuntu and other Linux systems ship a screen reader at `/usr/bin/orca`. Menagerie skips it automatically. Use `orca-ide` in a regular terminal, or set **Orca CLI path** on the panel's **Settings** tab under **Advanced (optional)**. Leave it blank for automatic detection.
- **Need an old bot file back?** Menagerie saves a backup before overwriting any bot file under `~/.local/share/menagerie/backups` (Linux), `~/Library/Application Support/menagerie/backups` (macOS), or `%LOCALAPPDATA%\menagerie\backups` (Windows).

## Development

No build step or external packages are needed. From this folder:

```sh
orca plugin validate .   # check orca-plugin.json
orca plugin test .       # run all tests (including two-machine end-to-end tests)
orca plugin check .      # check every sidebar screen
```

On Linux, macOS, or Windows without Orca installed (Node 22.18+):

```sh
node --test "src/core/*.test.ts" "src/security/*.test.ts" "src/adapters/**/*.test.ts"
```

## License

MIT. See [LICENSE](LICENSE).
