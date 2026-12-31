# Menagerie

**Move your Orca setup to another computer without rebuilding everything by hand.**

Menagerie is a free, open-source plugin for Orca. It backs up your Orca bots and project list to a private Git repository that you own, and restores them on any Linux, macOS, or Windows machine—adapting local folder paths to each computer automatically.

## Why Menagerie exists

If you work across more than one computer—say a Linux workstation at your desk and a Mac or Windows laptop on the road—switching machines in Orca means setting up every bot, instruction file, skill, memory note, and code repository all over again.

Menagerie fixes that with three simple rules:
- **You stay in control.** Every save, restore, or share shows a plain preview first. Nothing changes until you approve it.
- **Each computer keeps its own paths.** Your Linux box can keep code in `/home/you/code` while your Windows laptop uses `C:\dev`, with no conflicts between them.
- **Your private stuff stays private.** Secrets, logins, and Orca's internal databases are never uploaded, and bot memory only goes to your private repository.

## What Menagerie does

1. **Personal backup and restore (private Git repository)**
   Saves your list of projects, your bots' instructions (`SOUL.md`), memories (`MEMORY.md` and `memory/`), custom skills (`skills/`), and bot settings to a private Git repository you control. On a new computer, Menagerie clones missing repos, links existing ones, and restores your bots.
2. **Optional team sharing (workspace blueprints)**
   Want teammates on a project to use the same bot setup? Turn on **Publish a workspace blueprint** to push a new branch adding `.menagerie/bots/<bot-short-name>/` (`SOUL.md`, skills, and settings—**never** your personal memory) without touching your working folder or current branch. For GitHub projects with `gh` signed in, Menagerie also opens the pull request; otherwise, open one yourself from that branch.
3. **Built-in safety checks**
   Before pushing anything, Menagerie checks that your personal repo is private, scans files and unpushed commits for accidental passwords or API keys, backs up local bot files before replacing them, and merges `MEMORY.md` line by line so notes added on two computers both survive.

## Install

You need **Orca 1.4.328 or newer** and **Git** (already signed in to your Git host).

In Orca, open **Settings → Plugins** and install `https://github.com/Grisson/menagerie`, or run:

```sh
orca plugin install https://github.com/Grisson/menagerie
```

The first run stops and shows the permissions Menagerie asks for. If you agree, run the `--approve` command Orca prints. *(On Linux outside an Orca terminal, use `orca-ide` instead of `orca`—see Troubleshooting below.)*

### Permissions explained plainly

Menagerie runs as a `trusted-worker` plugin, which means it runs with your normal user access on your computer (not inside a locked sandbox). It needs that access to run Git, run Orca's command-line tool, and read or write your bots' files. Menagerie has no server of its own and collects no data—it talks only to Git (and GitHub's `gh` tool, if installed).

| Orca permission | Why Menagerie asks for it |
| --- | --- |
| Read your projects and workspaces | To see your registered projects and folders (Menagerie does not read your terminals). |
| Store its own data | To remember local folder mappings and what was last synced. |
| Read and change its own settings | To read the private repo URL and projects folder you set. |
| Show notifications | Reserved for desktop status messages (unused in v0.1). |

## Quick start

1. **Create an empty private Git repository** (for example on GitHub) to hold your personal backup and bot memory. Menagerie refuses any repository it can see is public.
2. In Orca's **Menagerie settings**, enter your **Private repository URL** (never put a password or token in the URL) and your **Projects folder** on this computer.
3. Open the **Menagerie** sidebar panel, go to **Doctor**, and click **Run Doctor** to make sure Git, Orca, and your settings look good.
4. Go to **Sync** → **Preview connection** and approve.
5. Use **Save** on your main computer to upload your setup, and **Restore** on any other computer to bring it back.

## What is synced vs. never synced

| Synced | Never synced |
| --- | --- |
| Project names, Git URLs, and relative folder names | Your project's source code (cloned from its own Git URL) |
| Bot instructions (`SOUL.md`) and skills (`skills/`) | Orca-generated files (`AGENTS.md`, `CLAUDE.md`, `bot.json`) and symlinks |
| Bot memory (`MEMORY.md` and `memory/`), **private repo only** | Chats, terminal history, worktrees, and unpushed code |
| Bot settings you enter (agent, model, effort, work choices) | Orca's internal SQLite databases |
| Non-secret MCP tool names and URLs/commands | Passwords, API keys, tokens, cookies, and account sign-ins |

> **Good to know:** Secret scanning is strong, but not magic—never paste real secrets into bot files. Also, files in your private Git repository are stored as plain text (not encrypted), and Git keeps history of older commits.

## One-time steps on a new computer

Because Menagerie never copies logins, do these once per machine (after Git sign-in, the panel's **Checklist** tab lists the rest for you to tick off):
- [ ] Sign in to Git so it can reach your repositories.
- [ ] Create or accept any missing bots in Orca, then run **Restore** once more to fill in their files.
- [ ] Set **Use worker agents** and **Track tasks and questions** in Orca’s **Bot Settings**. Orca blocks plugins from changing them automatically.
- [ ] Sign in to your AI agents (Claude, Codex, Gemini) and any connectors or MCP tools.

## Troubleshooting

- **Start with Doctor:** It checks Git, Orca, your settings, and repo privacy.
- **Linux `orca` command opens a screen reader:** Ubuntu and other Linux systems ship a screen reader at `/usr/bin/orca`. Menagerie skips it automatically. Use `orca-ide` in a regular terminal, or set **Orca CLI path** in Menagerie's settings if auto-detection fails.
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
