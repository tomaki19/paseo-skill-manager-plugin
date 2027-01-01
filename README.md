# Skills manager for Paseo

A [Paseo](https://paseo.sh) plugin with a global skills manager that lists every agent skill — grouped by global scope and by workspace — and manages those skills on the daemon host: add, remove, enable/disable, and update, globally or per workspace, manually or automatically.

## Why

Paseo has no native per-project skill management. Skills reach coding agents through directories the providers scan (`.agents/skills`, `.claude/skills`, `.codex/skills` — under your home directory and inside each project). This plugin manages those directories for you:

- It keeps **one copy of each skill** in its own store (`<Paseo home>/plugin-data/paseo-skills-manager`) and **symlinks** it into the skills directories you choose. Disabling a skill removes the link but keeps the copy.
- It scans the same directories, so the manager shows **everything agents can see**: managed skills, bundled Paseo skills, and skills you installed by hand.

## Features

| Feature | How it works |
| --- | --- |
| List | One row per skill (keyed by the name in `SKILL.md` frontmatter), with all install locations aggregated and badges for scope, managed/external/bundled state |
| Add | Browse online skill inventories (skills.sh by default) and install a hit with one click, or enter a Git repository (branch/tag + optional subpath) or a local folder containing a `SKILL.md` manually; installs globally or into selected projects. If the subpath has no `SKILL.md`, the clone is searched for a matching skill directory (e.g. `skills/engineering/<slug>`) |
| Remove | Managed skills are removed everywhere (links + store copy); external skills are deleted from disk after confirmation; bundled Paseo skills are read-only |
| Enable / disable | Link/unlink. Project-scoped skills toggle per project; enabling a global skill for one project converts it to project scope (directory-based discovery has no per-project opt-out of global visibility) |
| Adopt | External skills can be adopted into the managed store with one tap, which unlocks toggle/update/remove for them |
| Update | Git-sourced skills are fetched and reset to their ref (symlinks pick up changes instantly); local-source skills are re-copied. Per skill, all at once, or automatically on a timer |

## Install

```bash
paseo plugin install github:tomaki19/paseo-skill-manager-plugin
```

Or from a local checkout:

```bash
paseo plugin install /absolute/path/to/paseo-skill-manager-plugin
```

Requires Paseo >= 0.23.2 and `git` on the daemon host for Git-sourced skills. After editing the source, run `paseo plugin reload paseo-skills-manager`.

## Usage

Open the **Skills** screen from the sidebar header row "Skills". Skills are grouped into a **Global** section and one section per workspace; a skill linked in several places appears in each of them. The line under each name shows its source: `owner/repo` for Git, otherwise its folder or how it got there.

- The toolbar on the right holds **Update all** and **Add skill**. Each row keeps its actions on the right: update, remove, and a switch that turns the skill on or off. External skills show **Adopt** instead of the switch.
- **Add skill** opens a dialog with three modes: **Browse** lists the 50 most installed skills, searches the online inventories configured in Settings, and a "Use" button turns a hit into a Git install; **Git repo** and **Local folder** take a manual source. Hits you already have are tagged **Installed** (same repository) or **Same name installed** (another or unknown source), and the form says where. Then choose Global and/or specific projects.
- **Adopt** on an external skill copies it into the plugin store and takes over its links.
- **Remove** asks for confirmation and shows the exact path that will be deleted. For a symlinked skill only the link is removed — the real folder it points to survives.
- **Update all** refreshes every managed skill.

Settings live in **Settings -> Plugins -> Skills manager**:

- Auto-update (off by default), interval in minutes, and update notifications. Auto-update covers Git-sourced skills only.
- Global skills directories (default: `.agents/skills`, `.claude/skills`, `.codex/skills` relative to the home directory).
- Project skills directories (default: `.agents/skills`, `.claude/skills` relative to each project root).
- Online skill inventories searched by the browser (default: `https://skills.sh`), one base URL per line; each must expose `<url>/api/search?q=`. The popular list also reads `<url>/api/skills/all-time/0` and skips inventories without it; it is cached for an hour.

## Architecture

```
shared/contracts.ts    Zod RPC contracts (list, search, popular, add, remove, set-enabled, update)
shared/settings.ts     Settings schema with defaults
server/store.ts        Store, scanner, link management, git operations
server/inventories.ts  Online inventory search and popular list (skills.sh-compatible)
index.server.ts        RPC handlers + auto-update loop
client/SkillsScreen.tsx  Global skills screen (grouped by scope and workspace)
client/AddSkillForm.tsx  Body of the Add skill dialog
client/installed.ts      Matches a skill being added against the installed ones
client/controls.tsx      Shared buttons, switch, tags and input styling
client/SkillsSidebarItem.tsx  Sidebar header row that opens the screen
client/SkillsSettings.tsx
index.client.tsx       Registrations (screen, sidebar header item, settings screen)
```

All mutations are serialized through a queue and operate on a deep-copied registry that is persisted last, with link rollback on failure. Local adds and updates stage into a temporary directory and swap atomically. Skill names are validated as a single safe path segment; the plugin only replaces or removes symlinks that point at its own store.

## Limitations

- Skills must be a directory containing a `SKILL.md`.
- Git refs are branches or tags, not raw commit SHAs.
- A globally enabled skill cannot be hidden from a single project; use per-project scoping instead.
- Bundled Paseo skills (`paseo`, `paseo-plugin`, ...) are installed and synced by Paseo itself and are shown read-only.
- RPCs that change skills require Owner permissions (`daemon.manage`); the list only needs `workspace.read`.

## License

[MIT](LICENSE)
