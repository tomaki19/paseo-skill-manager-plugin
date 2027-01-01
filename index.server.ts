import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import crypto from "node:crypto";
import { SkillsStore } from "./server/store";
import { DEFAULT_SETTINGS, skillsSettingsDefinition, type SkillsSettings } from "./shared/settings";
import {
  skillAddRpc,
  skillAdoptRpc,
  skillPopularRpc,
  skillRemoveRpc,
  skillsListRpc,
  skillSearchRpc,
  skillSetEnabledRpc,
  skillUpdateRpc,
  type SkillUpdateResult,
} from "./shared/contracts";
import { popularSkills, searchInventories } from "./server/inventories";

async function readSettingsOrDefault(
  settings: ReturnType<PluginServerContext["registerSettings"]>,
): Promise<SkillsSettings> {
  const state = await settings.read();
  if (state.status === "ready") return state.values as SkillsSettings;
  return DEFAULT_SETTINGS;
}

/** Returns the daemon's projects, or a failure the caller surfaces as a warning. */
async function listProjectRoots(
  paseo: PluginServerContext["paseo"],
): Promise<{ projects: Array<{ id: string; displayName: string; rootPath: string }>; error: string | null }> {
  try {
    const result = await paseo.projects.list();
    return {
      projects: (result.projects ?? []).map((project) => ({
        id: project.projectId,
        displayName: project.projectDisplayName,
        rootPath: project.projectRootPath,
      })),
      error: null,
    };
  } catch (error) {
    return {
      projects: [],
      error: `Could not list projects: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(skillsSettingsDefinition);
  let currentTargets: SkillsSettings = {
    autoUpdate: DEFAULT_SETTINGS.autoUpdate,
    globalTargets: DEFAULT_SETTINGS.globalTargets,
    projectTargets: DEFAULT_SETTINGS.projectTargets,
    inventories: DEFAULT_SETTINGS.inventories,
  };
  const store = new SkillsStore(server.dataDir, () => currentTargets);

  async function refreshTargets(): Promise<void> {
    currentTargets = await readSettingsOrDefault(settings);
  }

  void refreshTargets();

  server.handle(skillsListRpc, async (input, context) => {
    await refreshTargets();
    const warnings: string[] = [];
    const { projects, error } = await listProjectRoots(context.paseo);
    let currentProjectRoot: string | null = null;
    let workspaceDirectory: string | null = null;
    if (input.workspaceId) {
      try {
        const workspaces = await context.paseo.workspaces.list();
        const entries =
          (workspaces as {
            entries?: Array<{ id?: string; workspaceDirectory?: string | null; projectRootPath?: string | null }>;
          }).entries ?? [];
        const match = entries.find((workspace) => workspace.id === input.workspaceId) ?? null;
        if (match) {
          // Toggles and scoping always use the project root; the worktree's
          // own skills directories are scanned additionally.
          currentProjectRoot = match.projectRootPath ?? null;
          workspaceDirectory = match.workspaceDirectory ?? null;
        }
      } catch (error) {
        warnings.push(`Could not look up the workspace: ${error instanceof Error ? error.message : String(error)}`);
        workspaceDirectory = null;
      }
    }
    // A worktree is scanned through the same relative skills directories as a
    // project root, never as a bare directory.
    const additionalProjectDirs =
      workspaceDirectory && workspaceDirectory !== currentProjectRoot
        ? currentTargets.projectTargets.map((rel) => ({
            dir: rel.startsWith("/") ? rel : path.join(workspaceDirectory, rel),
            projectRoot: currentProjectRoot,
          }))
        : [];
    if (error) warnings.push(error);
    const entries = await store.list({
      projectRoot: currentProjectRoot,
      allProjectRoots: projects.map((project) => project.rootPath),
      additionalProjectDirs,
    });
    return {
      entries,
      projects,
      currentProjectRoot,
      globalTargets: currentTargets.globalTargets,
      projectTargets: currentTargets.projectTargets,
      warnings,
    };
  });

  server.handle(skillSearchRpc, async (input) => {
    await refreshTargets();
    const inventories = input.inventories ?? currentTargets.inventories;
    return searchInventories(input.query, inventories);
  });

  server.handle(skillPopularRpc, async () => {
    await refreshTargets();
    return popularSkills(currentTargets.inventories);
  });

  server.handle(skillAddRpc, async (input) => {
    await refreshTargets();
    return store.add({ source: input.source, scope: input.scope, overwrite: input.overwrite });
  });

  server.handle(skillAdoptRpc, async (input) => {
    await refreshTargets();
    const { projects } = await listProjectRoots(server.paseo);
    return store.adopt({
      name: input.name,
      path: input.path,
      allProjectRoots: projects.map((project) => project.rootPath),
      locationDirs: input.locationDirs,
    });
  });

  server.handle(skillRemoveRpc, async (input) => {
    await refreshTargets();
    const { projects, error } = await listProjectRoots(server.paseo);
    const result = await store.remove({
      name: input.name,
      path: input.path,
      locationDirs: input.locationDirs,
      confirmExternal: input.confirmExternal,
      allProjectRoots: projects.map((project) => project.rootPath),
    });
    return { ...result, warnings: error ? [error, ...result.warnings] : result.warnings };
  });

  server.handle(skillSetEnabledRpc, async (input) => {
    await refreshTargets();
    const { projects } = await listProjectRoots(server.paseo);
    return store.setEnabled({
      name: input.name,
      enabled: input.enabled,
      projectRoot: input.projectRoot,
      locationDirs: input.locationDirs,
      allProjectRoots: projects.map((project) => project.rootPath),
    });
  });

  server.handle(skillUpdateRpc, async (input) => {
    await refreshTargets();
    return { results: await store.update(input.names) };
  });

  // Auto-update loop: on each tick, update managed git skills and notify when
  // something changed. Local-source skills are only refreshed manually, since
  // their source folder may be gone and they always "change" on re-copy.
  let timer: ReturnType<typeof setInterval> | null = null;
  let generation = 0;
  let disposed = false;
  let updating = false;

  async function runAutoUpdate(): Promise<void> {
    if (updating) return;
    updating = true;
    try {
      const values = await readSettingsOrDefault(settings);
      if (!values.autoUpdate.enabled || disposed) return;
      const results: SkillUpdateResult[] = await store.update(await store.gitSkillNames());
      const changed = results.filter((result) => result.status === "updated");
      const failed = results.filter((result) => result.status === "failed");
      if (values.autoUpdate.notify && (changed.length > 0 || failed.length > 0)) {
        const lines = [
          ...changed.map((result) => `Updated ${result.name} (${result.message ?? ""})`),
          ...failed.map((result) => `Failed to update ${result.name}: ${result.message ?? ""}`),
        ];
        await server.notifications.send({
          title: "Skills auto-update",
          body: lines.join("\n"),
          key: `skills-auto-update-${crypto.createHash("sha256").update(lines.join("|")).digest("hex").slice(0, 12)}`,
        });
      }
    } catch (error) {
      console.error("[paseo-skills-manager] auto-update failed:", error);
    } finally {
      updating = false;
    }
  }

  function scheduleAutoUpdate(): void {
    const current = ++generation;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    readSettingsOrDefault(settings)
      .then((values) => {
        if (disposed || current !== generation || !values.autoUpdate.enabled) return;
        timer = setInterval(() => void runAutoUpdate(), values.autoUpdate.intervalMinutes * 60_000);
        void runAutoUpdate();
      })
      .catch((error) => console.error("[paseo-skills-manager] scheduling auto-update failed:", error));
  }

  scheduleAutoUpdate();
  const unsubscribeSettings = settings.subscribe(() => scheduleAutoUpdate());

  return () => {
    disposed = true;
    generation += 1;
    unsubscribeSettings();
    if (timer) clearInterval(timer);
  };
}
