import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SkillEntry, SkillSource, SkillUpdateResult } from "../shared/contracts";

export type GlobalScope = { kind: "global" };
export type ProjectsScope = { kind: "projects"; projectRoots: string[] };
export type SkillScope = GlobalScope | ProjectsScope;

export interface ManagedSkillRecord {
  name: string;
  source: Extract<SkillSource, { kind: "git" | "local" }>;
  scope: SkillScope;
  addedAt: string;
  lastUpdatedAt: string | null;
  /** Git head at the last update, used to detect changes. */
  head: string | null;
}

interface Registry {
  version: 1;
  skills: ManagedSkillRecord[];
}

export interface SkillsTargets {
  globalTargets: string[];
  projectTargets: string[];
}

/** All bundled Paseo skill names ever shipped; these belong to the daemon's own sync. */
const BUNDLED_NAMES = new Set([
  "paseo",
  "paseo-advisor",
  "paseo-committee",
  "paseo-handoff",
  "paseo-help",
  "paseo-plugin",
  "paseo-chat",
  "paseo-epic",
  "paseo-loop",
  "paseo-orchestrate",
  "paseo-orchestrator",
]);

export class SkillsStore {
  private queue: Promise<unknown> = Promise.resolve();
  private registry: Registry | null = null;

  constructor(
    readonly dataDir: string,
    private resolveTargets: () => SkillsTargets,
  ) {}


  private get registryPath() {
    return path.join(this.dataDir, "registry.json");
  }

  private get reposDir() {
    return path.join(this.dataDir, "repos");
  }

  private get skillsDir() {
    return path.join(this.dataDir, "skills");
  }

  /** Serializes every mutation so concurrent RPCs cannot interleave link changes. */
  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async readRegistry(): Promise<Registry> {
    if (this.registry) return this.registry;
    try {
      const raw = await fs.readFile(this.registryPath, "utf8");
      const parsed = JSON.parse(raw) as Registry;
      this.registry = {
        version: 1,
        skills: Array.isArray(parsed.skills) ? parsed.skills : [],
      };
    } catch {
      this.registry = { version: 1, skills: [] };
    }
    return this.registry;
  }

  private async writeRegistry(registry: Registry): Promise<void> {
    await fs.mkdir(path.dirname(this.registryPath), { recursive: true });
    const tmp = `${this.registryPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(registry, null, 2), "utf8");
    await fs.rename(tmp, this.registryPath);
    this.registry = registry;
  }

  private skillDirFor(record: ManagedSkillRecord): string {
    if (record.source.kind === "local") {
      return path.join(this.skillsDir, record.name);
    }
    return path.join(this.repoDirFor(record.source.url), record.source.subpath ?? "");
  }

  private repoDirFor(url: string): string {
    const hash = crypto.createHash("sha256").update(url).digest("hex").slice(0, 8);
    const slug = url
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .filter(Boolean)
      .pop() ?? "repo";
    return path.join(this.reposDir, `${slug}-${hash}`);
  }

  // ---------------------------------------------------------------------------
  // Links
  // ---------------------------------------------------------------------------

  private homeDir(): string {
    return os.homedir();
  }

  private globalDirs(): string[] {
    const home = this.homeDir();
    return this.resolveTargets().globalTargets.map((rel) => (path.isAbsolute(rel) ? rel : path.join(home, rel)));
  }

  private projectDirs(projectRoot: string): string[] {
    return this.resolveTargets().projectTargets.map((rel) => (path.isAbsolute(rel) ? rel : path.join(projectRoot, rel)));
  }

  /**
   * Links (or relinks) `<dir>/<name>` to `skillDir`. Returns a warning when a
   * non-managed directory with the same name is already there.
   */
  private async linkSkill(name: string, skillDir: string, dir: string): Promise<string | null> {
    const linkPath = path.join(dir, name);
    await fs.mkdir(dir, { recursive: true });
    const existing = await fs.lstat(linkPath).catch(() => null);
    if (existing?.isSymbolicLink()) {
      const current = await fs.readlink(linkPath).catch(() => null);
      const currentReal = current ? await fs.realpath(path.resolve(path.dirname(linkPath), current)).catch(() => null) : null;
      if (currentReal === skillDir) return null;
      await fs.unlink(linkPath);
    } else if (existing) {
      return `${linkPath} already exists and is not managed by this plugin; skipped`;
    }
    await fs.symlink(skillDir, linkPath, "dir");
    return null;
  }

  private async unlinkSkill(name: string, dir: string): Promise<boolean> {
    const linkPath = path.join(dir, name);
    const existing = await fs.lstat(linkPath).catch(() => null);
    if (!existing) return false;
    if (existing.isSymbolicLink()) {
      await fs.unlink(linkPath);
      return true;
    }
    return false;
  }

  /** Removes every link for a managed record across all scopes it may cover. */
  private async unlinkRecord(record: ManagedSkillRecord, projectRoots: string[]): Promise<void> {
    for (const dir of this.globalDirs()) await this.unlinkSkill(record.name, dir);
    for (const root of projectRoots) {
      for (const dir of this.projectDirs(root)) await this.unlinkSkill(record.name, dir);
    }
  }

  /** Links a record according to its scope; returns warnings for skipped targets. */
  private async linkRecord(record: ManagedSkillRecord): Promise<string[]> {
    const warnings: string[] = [];
    const skillDir = this.skillDirFor(record);
    if (record.scope.kind === "global") {
      for (const dir of this.globalDirs()) {
        const warning = await this.linkSkill(record.name, skillDir, dir);
        if (warning) warnings.push(warning);
      }
    } else {
      for (const root of record.scope.projectRoots) {
        for (const dir of this.projectDirs(root)) {
          const warning = await this.linkSkill(record.name, skillDir, dir);
          if (warning) warnings.push(warning);
        }
      }
    }
    return warnings;
  }

  // ---------------------------------------------------------------------------
  // Listing
  // ---------------------------------------------------------------------------

  /**
   * Lists every skill visible to the given project (or all skills on disk when
   * no project is given), one entry per skill name. The same skill may exist in
   * several directories (per-provider copies); all of them are locations of one
   * entry, keyed by the name in SKILL.md frontmatter or the directory name.
   */
  async list(options: { projectRoot?: string | null; allProjectRoots: string[] }): Promise<SkillEntry[]> {
    const registry = await this.readRegistry();
    const byManagedName = new Map(registry.skills.map((record) => [record.name, record]));
    const byManagedPath = new Map(registry.skills.map((record) => [path.resolve(this.skillDirFor(record)), record]));

    const scanRoots: Array<{ kind: "global" | "project"; dir: string; projectRoot: string | null }> = [];
    for (const dir of this.globalDirs()) scanRoots.push({ kind: "global", dir, projectRoot: null });
    const projectRoots = options.projectRoot
      ? [options.projectRoot, ...options.allProjectRoots.filter((root) => root !== options.projectRoot)]
      : options.allProjectRoots;
    for (const root of projectRoots) {
      for (const dir of this.projectDirs(root)) scanRoots.push({ kind: "project", dir, projectRoot: root });
    }

    const entries = new Map<string, SkillEntry>();
    for (const scan of scanRoots) {
      for (const found of await listSkillDirs(scan.dir)) {
        const real = await fs.realpath(found).catch(() => found);
        const meta = await readSkillMeta(real).catch(() => null);
        const name = meta?.name || path.basename(found);
        const managedRecord = byManagedName.get(name) ?? byManagedPath.get(real) ?? null;
        const location = { kind: scan.kind, dir: scan.dir, projectRoot: scan.projectRoot };
        const existing = entries.get(name);
        if (existing) {
          if (!existing.locations.some((l) => l.dir === scan.dir)) existing.locations.push(location);
          continue;
        }
        const source: SkillSource = managedRecord
          ? managedRecord.source.kind === "git"
            ? { kind: "git", url: managedRecord.source.url, ref: managedRecord.source.ref, subpath: managedRecord.source.subpath }
            : { kind: "local", path: managedRecord.source.path }
          : BUNDLED_NAMES.has(name) || BUNDLED_NAMES.has(path.basename(found))
            ? { kind: "bundled" }
            : { kind: "external" };
        entries.set(name, {
          name,
          description: meta?.description ?? null,
          path: managedRecord ? path.resolve(this.skillDirFor(managedRecord)) : real,
          locations: [location],
          managed: managedRecord !== null,
          bundled: source.kind === "bundled",
          scopeKind: managedRecord ? managedRecord.scope.kind : null,
          source,
          updateState: "unknown",
          lastUpdatedAt: managedRecord?.lastUpdatedAt ?? null,
        });
      }
    }
    // Managed skills with no live link (disabled) would otherwise be invisible
    // and impossible to re-enable; append them with empty locations.
    for (const record of registry.skills) {
      if (entries.has(record.name)) continue;
      const real = path.resolve(this.skillDirFor(record));
      const meta = await readSkillMeta(real).catch(() => null);
      entries.set(record.name, {
        name: meta?.name || record.name,
        description: meta?.description ?? null,
        path: real,
        locations: [],
        managed: true,
        bundled: false,
        scopeKind: record.scope.kind,
        source: record.source,
        updateState: "unknown",
        lastUpdatedAt: record.lastUpdatedAt,
      });
    }
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------------------------------------------------------------------------
  // Add / remove / toggle
  // ---------------------------------------------------------------------------

  async add(input: {
    source: Extract<SkillSource, { kind: "git" | "local" }>;
    scope: SkillScope;
    overwrite?: boolean;
  }): Promise<{ name: string; warnings: string[] }> {
    return this.serialize(async () => {
      const warnings: string[] = [];
      // Materialize the skill directory first; a failure here changes nothing.
      let skillDir: string;
      let name: string;
      if (input.source.kind === "git") {
        const repoDir = this.repoDirFor(input.source.url);
        const head = await this.cloneOrUpdateRepo(repoDir, input.source.url, input.source.ref ?? null, true);
        skillDir = path.join(repoDir, input.source.subpath ?? "");
        const meta = await readSkillMeta(skillDir);
        if (!meta) {
          throw new Error(
            `No SKILL.md found at ${input.source.subpath ? `"${input.source.subpath}" in the clone` : "the repository root"}. Pass a subpath if the skill lives in a subdirectory.`,
          );
        }
        name = meta.name || path.basename(skillDir);
      } else {
        const stat = await fs.stat(input.source.path).catch(() => null);
        if (!stat?.isDirectory()) throw new Error(`Not a directory: ${input.source.path}`);
        const hasSkill = await fs
          .access(path.join(input.source.path, "SKILL.md"))
          .then(() => true)
          .catch(() => false);
        if (!hasSkill) throw new Error(`${input.source.path} does not contain a SKILL.md`);
        const meta = await readSkillMeta(input.source.path);
        name = meta?.name || path.basename(input.source.path);
        skillDir = path.join(this.skillsDir, name);
        await fs.mkdir(this.skillsDir, { recursive: true });
        await fs.rm(skillDir, { recursive: true, force: true });
        await copyDir(input.source.path, skillDir);
      }

      const registry = await this.readRegistry();
      const existing = registry.skills.find((record) => record.name === name);
      if (existing && !input.overwrite) {
        throw new Error(`A managed skill named "${name}" already exists. Enable overwrite to replace it.`);
      }
      if (existing) {
        await this.unlinkRecord(existing, await this.knownProjectRoots(registry));
        registry.skills = registry.skills.filter((record) => record.name !== name);
      }

      const record: ManagedSkillRecord = {
        name,
        source: input.source,
        scope: input.scope,
        addedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        head: null,
      };
      if (input.source.kind === "git") {
        record.head = await gitExec(["rev-parse", "HEAD"], this.repoDirFor(input.source.url)).catch(() => null);
      }
      warnings.push(...(await this.linkRecord(record)));
      registry.skills.push(record);
      await this.writeRegistry(registry);
      return { name, warnings };
    });
  }

  async remove(input: {
    name: string;
    confirmExternal?: boolean;
    allProjectRoots?: string[];
  }): Promise<{ removed: boolean; warnings: string[] }> {
    return this.serialize(async () => {
      const warnings: string[] = [];
      const registry = await this.readRegistry();
      const record = registry.skills.find((entry) => entry.name === input.name);
      if (!record) {
        // External (unmanaged) skill: delete its directory from wherever it lives.
        const found = await this.findUnmanagedDir(input.name, input.allProjectRoots ?? []);
        if (!found) throw new Error(`No skill named "${input.name}" is visible; nothing to remove.`);
        if (!input.confirmExternal) {
          throw new Error(`"${input.name}" is not managed by this plugin. Repeat with confirmExternal to delete ${found.path}.`);
        }
        if (found.bundled) throw new Error(`"${input.name}" is a bundled Paseo skill; Paseo reinstalls it. Disable it via Paseo's own skills settings instead.`);
        await fs.rm(found.path, { recursive: true, force: true });
        return { removed: true, warnings };
      }
      if (BUNDLED_NAMES.has(record.name)) {
        throw new Error(`"${record.name}" collides with a bundled Paseo skill name; refusing to remove.`);
      }
      await this.unlinkRecord(record, await this.knownProjectRoots(registry));
      registry.skills = registry.skills.filter((entry) => entry.name !== record.name);
      await this.writeRegistry(registry);
      // Drop store artifacts once nothing references them anymore.
      const stillUsed =
        record.source.kind === "git" &&
        registry.skills.some((entry) => entry.source.kind === "git" && entry.source.url === (record.source as { kind: "git"; url: string }).url);
      if (!stillUsed) {
        if (record.source.kind === "git") {
          await fs.rm(this.repoDirFor(record.source.url), { recursive: true, force: true });
        } else {
          await fs.rm(this.skillDirFor(record), { recursive: true, force: true });
        }
      }
      return { removed: true, warnings };
    });
  }

  async setEnabled(input: {
    name: string;
    enabled: boolean;
    projectRoot?: string;
    allProjectRoots?: string[];
  }): Promise<{ ok: boolean; warnings: string[] }> {
    return this.serialize(async () => {
      const warnings: string[] = [];
      const registry = await this.readRegistry();
      const record = registry.skills.find((entry) => entry.name === input.name);
      if (!record) {
        const found = await this.findUnmanagedDir(input.name, input.allProjectRoots ?? []);
        if (!found) throw new Error(`No skill named "${input.name}" is visible.`);
        throw new Error(
          `"${input.name}" is not managed by this plugin, so it cannot be toggled. Remove it and add it through the plugin to manage it.`,
        );
      }
      if (input.projectRoot && record.scope.kind === "projects") {
        const roots = new Set(record.scope.projectRoots);
        if (input.enabled) roots.add(input.projectRoot);
        else roots.delete(input.projectRoot);
        record.scope = { kind: "projects", projectRoots: [...roots].sort() };
        await this.unlinkRecord(record, [input.projectRoot]);
        if (input.enabled) warnings.push(...(await this.linkRecord(record)));
      } else if (input.projectRoot && input.enabled && record.scope.kind === "global") {
        // Enabling a globally-scoped skill for one project converts it to
        // project scope; global visibility cannot be overridden per project.
        await this.unlinkRecord(record, await this.knownProjectRoots(registry));
        record.scope = { kind: "projects", projectRoots: [input.projectRoot] };
        warnings.push(...(await this.linkRecord(record)));
        warnings.push(`"${record.name}" switched from global to per-project scope`);
      } else if (!input.enabled) {
        await this.unlinkRecord(record, await this.knownProjectRoots(registry));
      } else {
        warnings.push(...(await this.linkRecord(record)));
      }
      await this.writeRegistry(registry);
      return { ok: true, warnings };
    });
  }

  // ---------------------------------------------------------------------------
  // Update
  // ---------------------------------------------------------------------------

  /** Clones the repo if needed, then fetches and hard-resets to the ref. Returns the new head. */
  private async cloneOrUpdateRepo(repoDir: string, url: string, ref: string | null, initial: boolean): Promise<string> {
    const stat = await fs.stat(path.join(repoDir, ".git")).catch(() => null);
    if (!stat) {
      await fs.mkdir(path.dirname(repoDir), { recursive: true });
      const args = ["clone", "--no-checkout"];
      if (ref) args.push("--branch", ref);
      args.push(url, repoDir);
      try {
        await gitExec(args, this.dataDir);
      } catch (error) {
        await fs.rm(repoDir, { recursive: true, force: true });
        throw error;
      }
    }
    if (ref) {
      await gitExec(["fetch", "--force", "origin", ref], repoDir);
      await gitExec(["checkout", "--force", "FETCH_HEAD"], repoDir);
      // Detached FETCH_HEAD checkout keeps a branch ref valid on later fetches.
    } else {
      const branch = (await gitExec(["rev-parse", "--abbrev-ref", "HEAD"], repoDir)).trim();
      if (branch === "HEAD") {
        await gitExec(["fetch", "--force", "origin", "HEAD"], repoDir);
        await gitExec(["checkout", "--force", "FETCH_HEAD"], repoDir);
      } else {
        await gitExec(["fetch", "--force", "origin", branch], repoDir);
        await gitExec(["reset", "--hard", `origin/${branch}`], repoDir);
      }
    }
    void initial;
    return gitExec(["rev-parse", "HEAD"], repoDir);
  }

  async update(names?: string[]): Promise<SkillUpdateResult[]> {
    return this.serialize(async () => {
      const registry = await this.readRegistry();
      const targets = registry.skills.filter((record) => !names || names.includes(record.name));
      const wanted = new Set(names ?? targets.map((record) => record.name));
      const results: SkillUpdateResult[] = [];
      for (const name of [...wanted].sort()) {
        const record = registry.skills.find((entry) => entry.name === name);
        if (!record) {
          results.push({ name, status: "skipped", message: "Not a managed skill" });
          continue;
        }
        try {
          if (record.source.kind === "git") {
            const repoDir = this.repoDirFor(record.source.url);
            const before = await gitExec(["rev-parse", "HEAD"], repoDir).catch(() => null);
            const head = await this.cloneOrUpdateRepo(repoDir, record.source.url, record.source.ref ?? null, false);
            if (before === head) {
              results.push({ name, status: "unchanged", message: null });
            } else {
              record.head = head;
              record.lastUpdatedAt = new Date().toISOString();
              results.push({ name, status: "updated", message: `${before?.slice(0, 7) ?? "?"} -> ${head.slice(0, 7)}` });
            }
          } else {
            const stat = await fs.stat(record.source.path).catch(() => null);
            if (!stat?.isDirectory()) {
              results.push({ name, status: "failed", message: `Source directory is gone: ${record.source.path}` });
              continue;
            }
            const skillDir = this.skillDirFor(record);
            await fs.rm(skillDir, { recursive: true, force: true });
            await copyDir(record.source.path, skillDir);
            record.lastUpdatedAt = new Date().toISOString();
            results.push({ name, status: "updated", message: "Re-copied from source" });
          }
        } catch (error) {
          results.push({ name, status: "failed", message: error instanceof Error ? error.message : String(error) });
        }
      }
      await this.writeRegistry(registry);
      return results;
    });
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async knownProjectRoots(registry: Registry): Promise<string[]> {
    const roots = new Set<string>();
    for (const record of registry.skills) {
      if (record.scope.kind === "projects") for (const root of record.scope.projectRoots) roots.add(root);
    }
    return [...roots];
  }

  /** Finds an unmanaged skill directory by skill name or directory name. */
  private async findUnmanagedDir(
    name: string,
    allProjectRoots: string[] = [],
  ): Promise<{ path: string; bundled: boolean } | null> {
    const registry = await this.readRegistry();
    if (registry.skills.some((record) => record.name === name)) return null;
    const scanDirs = [
      ...this.globalDirs().map((dir) => ({ dir, kind: "global" as const })),
      ...allProjectRoots.flatMap((root) => this.projectDirs(root).map((dir) => ({ dir, kind: "project" as const }))),
    ];
    for (const scan of scanDirs) {
      for (const found of await listSkillDirs(scan.dir)) {
        const real = await fs.realpath(found).catch(() => found);
        const meta = await readSkillMeta(real).catch(() => null);
        const skillName = meta?.name || path.basename(real);
        if (skillName !== name && path.basename(real) !== name) continue;
        return {
          path: real,
          bundled: BUNDLED_NAMES.has(skillName) || BUNDLED_NAMES.has(path.basename(real)),
        };
      }
    }
    return null;
  }
}

async function copyDir(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDir(src, dst);
    else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(src);
      await fs.symlink(target, dst).catch(() => undefined);
    } else await fs.copyFile(src, dst);
  }
}

/** Reads `name` and `description` out of a SKILL.md frontmatter block. */
export async function readSkillMeta(skillDir: string): Promise<{ name: string; description: string | null } | null> {
  const raw = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8").catch(() => null);
  if (raw === null) return null;
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return { name: path.basename(skillDir), description: null };
  const frontmatter = match[1];
  const nameMatch = /^name:\s*(.+)\s*$/m.exec(frontmatter);
  const descriptionMatch = /^description:\s*(.+)\s*$/m.exec(frontmatter);
  return {
    name: (nameMatch?.[1] ?? path.basename(skillDir)).trim().replace(/^["']|["']$/g, ""),
    description: descriptionMatch ? descriptionMatch[1].trim().replace(/^["']|["']$/g, "") : null,
  };
}

async function isDirectoryWithSkill(dir: string): Promise<boolean> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat) return false;
  if (stat.isDirectory()) {
    return fs
      .access(path.join(dir, "SKILL.md"))
      .then(() => true)
      .catch(() => false);
  }
  if (!stat.isSymbolicLink()) return false;
  const real = await fs.realpath(dir).catch(() => null);
  if (!real) return false;
  const realStat = await fs.stat(real).catch(() => null);
  if (!realStat?.isDirectory()) return false;
  return fs
    .access(path.join(real, "SKILL.md"))
    .then(() => true)
    .catch(() => false);
}

async function listSkillDirs(skillsDir: string): Promise<string[]> {
  const entries = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  const dirs: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(skillsDir, entry.name);
    if (await isDirectoryWithSkill(full)) dirs.push(full);
  }
  return dirs.sort();
}

export function gitExec(args: string[], cwd: string, timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`git ${args.join(" ")} failed: ${stderr || error.message}`));
        else resolve(stdout);
      },
    );
  });
}
