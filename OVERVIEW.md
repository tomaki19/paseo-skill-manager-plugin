# Skills manager

Lists every agent skill — grouped by global scope and by workspace — and manages those skills on the daemon host.

## What it does

- Lists all skills agents can see, grouped into a Global section and one section per workspace: globally installed skills, skills in each workspace's own skills directories, bundled Paseo skills, and any other skill directory found there. Each row shows its name, description from `SKILL.md`, and scope badges (global, project, managed, external, bundled, disabled).
- Adds skills three ways: browse online skill inventories (skills.sh by default, configurable in Settings) and pick a search hit, enter a Git repository (with optional branch/tag and subpath), or point at a local folder that contains a `SKILL.md`. A skill can be installed globally (all workspaces) or into selected workspaces.
- Removes skills, globally or per project. Bundled Paseo skills are shown but not removable here because the daemon's own sync manages them.
- Enables and disables skills. Disabling removes the skills-directory link while keeping the skill in the plugin's store, so nothing is deleted. Project-scoped skills can be toggled per project; enabling a globally scoped skill for one project converts it to project scope, because skill directories offer no per-project opt-out of global visibility.
- Updates skills. Git-sourced skills are fetched and reset to their ref in the plugin's clone; skills linked from the store pick up changes immediately because the installed directories are symlinks. Local-source skills are re-copied from their source folder. Updates run per skill or for all skills at once.
- Updates automatically on a configurable interval when enabled in Settings, with an optional notification when a skill changes. Local-source skills are only updated manually, since their source folder may be gone.

## How it works

The plugin keeps one copy of each managed skill under its plugin data directory (`<Paseo home>/plugin-data/paseo-skills-manager`) and creates symlinks named after the skill inside the skills directories that providers scan: global directories under the home directory and per-project directories under each project root. Listing scans those same directories, resolves symlinks, and marks entries as managed (registered in the plugin's store), bundled (owned by Paseo's skill sync), or external.

## Setup

No accounts or tokens. Requires Paseo 0.23.2 or later. Works wherever the daemon runs (Linux, macOS, Windows); `git` must be on the daemon host's PATH to add or update Git-sourced skills.

## Capabilities and data

- RPCs: list (workspace.read), add, remove, enable/disable, update (daemon.manage). Collaborators can view the list but need Owner permissions to change skills.
- Reads and writes only the conventional skills directories (`.agents/skills`, `.claude/skills`, `.codex/skills` by default; both lists are configurable in Settings) and the plugin's own data directory. Git-sourced skills clone their repository into the plugin data directory.
- Limits: skills must be a directory containing a `SKILL.md`. Git refs are branches or tags, not raw commit SHAs. Skills linked into a directory by other tools (non-symlink, same name) are left untouched and reported as warnings.
