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

export interface ScanDir {
  dir: string;
  kind: "global" | "project";
  projectRoot: string | null;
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

/** A skill name must be one safe path segment: no separators, no "." or "..". */
export function isSafeSkillName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 100 &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    name !== "." &&
    name !== ".."
  );
}

/** A git ref must be a plain branch or tag name, never an option. */
export function isSafeGitRef(ref: string): boolean {
  return ref.length > 0 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) && !ref.includes("..");
}

/** A subpath must stay inside the clone: relative, no "..", no backslashes. */
export function isSafeSubpath(subpath: string): boolean {
  return (
    subpath.length > 0 &&
    !subpath.startsWith("/") &&
    !subpath.includes("\\") &&
    !subpath.split("/").includes("..") &&
    !subpath.includes("\0")
  );
}

function assertInside(parent: string, target: string): void {
  const rel = path.relative(parent, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to operate outside ${parent}: ${target}`);
  }
}

export class SkillsStore {
  private queue: Promise<unknown> = Promise.resolve();
  private registry: Registry | null = null;
  private realDataDir: string | null = null;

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

  /** The store root with symlinks resolved, so path comparisons are exact. */
  private async root(): Promise<string> {
    if (this.realDataDir === null) {
      this.realDataDir = await fs.realpath(this.dataDir).catch(() => path.resolve(this.dataDir));
    }
    return this.realDataDir;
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

  /**
   * Returns a private deep copy of the registry. Mutations work on the copy and
   * publish it with `writeRegistry`, so a failed change never desynchronizes the
   * cached registry from disk.
   */
  private async readRegistry(): Promise<Registry> {
    if (this.registry) return structuredClone(this.registry);
    let raw: string;
    try {
      raw = await fs.readFile(this.registryPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.registry = { version: 1, skills: [] };
        return structuredClone(this.registry);
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`${this.registryPath} is not valid JSON; fix or delete it before changing skills`);
    }
    const candidate = parsed as Registry;
    this.registry = {
      version: 1,
      skills: Array.isArray(candidate?.skills) ? candidate.skills : [],
    };
    return structuredClone(this.registry);
  }

  private async writeRegistry(registry: Registry): Promise<void> {
    await fs.mkdir(path.dirname(this.registryPath), { recursive: true });
    const tmp = `${this.registryPath}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(registry, null, 2), "utf8");
    await fs.rename(tmp, this.registryPath);
    this.registry = structuredClone(registry);
  }

  private skillDirFor(record: ManagedSkillRecord): string {
    if (record.source.kind === "local") {
      return path.join(this.skillsDir, record.name);
    }
    return path.join(this.repoDirFor(record.source.url, record.source.ref ?? null), record.source.subpath ?? "");
  }

  private repoDirFor(url: string, ref: string | null): string {
    const key = ref ? `${url}@${ref}` : url;
    const hash = crypto.createHash("sha256").update(key).digest("hex").slice(0, 8);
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

  private globalDirs(): string[] {
    const home = os.homedir();
    return this.resolveTargets().globalTargets.map((rel) => (path.isAbsolute(rel) ? rel : path.join(home, rel)));
  }

  private projectDirs(projectRoot: string): string[] {
    return this.resolveTargets().projectTargets.map((rel) => (path.isAbsolute(rel) ? rel : path.join(projectRoot, rel)));
  }

  private scanDirs(projectRoots: string[]): ScanDir[] {
    const dirs: ScanDir[] = this.globalDirs().map((dir) => ({ dir, kind: "global", projectRoot: null }));
    for (const root of projectRoots) {
      for (const dir of this.projectDirs(root)) dirs.push({ dir, kind: "project", projectRoot: root });
    }
    return dirs;
  }

  /**
   * Links (or relinks) `<dir>/<name>` to `skillDir`. Only a symlink that
   * already points at `skillDir` is replaced; anything else is reported as a
   * warning and left alone, so links the plugin did not create survive.
   */
  private async linkSkill(name: string, skillDir: string, dir: string): Promise<{ warning: string | null; created: boolean }> {
    const linkPath = path.join(dir, name);
    await fs.mkdir(dir, { recursive: true });
    const existing = await fs.lstat(linkPath).catch(() => null);
    if (existing?.isSymbolicLink()) {
      const currentReal = await fs.realpath(linkPath).catch(() => null);
      if (currentReal === skillDir) return { warning: null, created: false };
      return {
        warning: `${linkPath} already links to ${currentReal ?? "an unknown target"}; not touched`,
        created: false,
      };
    }
    if (existing) {
      return { warning: `${linkPath} already exists and is not a managed link; skipped`, created: false };
    }
    await fs.symlink(skillDir, linkPath, "dir");
    return { warning: null, created: true };
  }

  /**
   * Unlinks `<dir>/<name>` only when it is a symlink pointing at
   * `ownedTarget` (or, with `ownedTarget === null`, when removing an unmanaged
   * skill was explicitly confirmed). Real directories are never touched here.
   */
  private async unlinkSkill(name: string, dir: string, ownedTarget: string | null): Promise<boolean> {
    const linkPath = path.join(dir, name);
    const existing = await fs.lstat(linkPath).catch(() => null);
    if (!existing?.isSymbolicLink()) return false;
    if (ownedTarget !== null) {
      const real = await fs.realpath(linkPath).catch(() => null);
      if (real !== ownedTarget) return false;
    }
    await fs.unlink(linkPath);
    return true;
  }

  /**
   * Removes every link for a managed record. Returns a rollback that restores
   * links this call removed, used when a later step fails.
   */
  private async unlinkRecord(record: ManagedSkillRecord, projectRoots: string[]): Promise<() => Promise<void>> {
    const ownedTarget = path.resolve(this.skillDirFor(record));
    const removed: Array<{ name: string; dir: string; target: string }> = [];
    for (const dir of this.globalDirs()) {
      if (await this.unlinkSkill(record.name, dir, ownedTarget)) removed.push({ name: record.name, dir, target: ownedTarget });
    }
    for (const root of projectRoots) {
      for (const dir of this.projectDirs(root)) {
        if (await this.unlinkSkill(record.name, dir, ownedTarget)) removed.push({ name: record.name, dir, target: ownedTarget });
      }
    }
    return async () => {
      for (const link of removed) await fs.symlink(link.target, path.join(link.dir, link.name), "dir").catch(() => undefined);
    };
  }

  /**
   * Links a record according to its scope. Returns warnings plus a rollback
   * that removes the links this call created, used when a later step fails.
   */
  private async linkRecord(record: ManagedSkillRecord): Promise<{ warnings: string[]; rollback: () => Promise<void> }> {
    const warnings: string[] = [];
    const created: string[] = [];
    const skillDir = path.resolve(this.skillDirFor(record));
    const apply = async (dir: string) => {
      const result = await this.linkSkill(record.name, skillDir, dir);
      if (result.warning) warnings.push(result.warning);
      if (result.created) created.push(path.join(dir, record.name));
    };
    if (record.scope.kind === "global") {
      for (const dir of this.globalDirs()) await apply(dir);
    } else {
      for (const root of record.scope.projectRoots) {
        for (const dir of this.projectDirs(root)) await apply(dir);
      }
    }
    return {
      warnings,
      rollback: async () => {
        for (const link of created) await fs.unlink(link).catch(() => undefined);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Listing
  // ---------------------------------------------------------------------------

  /**
   * Lists every skill visible to the given roots, one entry per skill name.
   * The same skill may exist in several directories (per-provider copies); all
   * of them are locations of one entry, keyed by the name in SKILL.md
   * frontmatter or the directory name.
   */
  async list(options: {
    projectRoot?: string | null;
    allProjectRoots: string[];
    /** Extra directories to scan as project scope, e.g. a worktree directory. */
    additionalProjectDirs?: Array<{ dir: string; projectRoot: string | null }>;
  }): Promise<SkillEntry[]> {
    const registry = await this.readRegistry();
    const byManagedName = new Map(registry.skills.map((record) => [record.name, record]));
    const storeRoot = await this.root();

    const scanRoots = this.scanDirs(
      options.projectRoot
        ? [options.projectRoot, ...options.allProjectRoots.filter((root) => root !== options.projectRoot)]
        : options.allProjectRoots,
    );
    for (const extra of options.additionalProjectDirs ?? []) {
      scanRoots.push({ dir: extra.dir, kind: "project", projectRoot: extra.projectRoot });
    }

    const entries = new Map<string, SkillEntry>();
    for (const scan of scanRoots) {
      for (const found of await listSkillDirs(scan.dir)) {
        const skill = await identifySkill(found);
        if (!skill) continue;
        const managedRecord = byManagedName.get(skill.name) ?? null;
        const location = { kind: scan.kind, dir: scan.dir, projectRoot: scan.projectRoot };
        const existing = entries.get(skill.name);
        if (existing) {
          if (!existing.locations.some((l) => l.dir === scan.dir)) existing.locations.push(location);
          continue;
        }
        // A managed record's own directory wins over whatever copy was scanned,
        // and the resolved store path makes the comparison symlink-proof.
        const entryPath = managedRecord ? path.resolve(await this.root(), path.relative(storeRoot, this.skillDirFor(managedRecord))) : skill.real;
        const source: SkillSource = managedRecord
          ? managedRecord.source.kind === "git"
            ? { kind: "git", url: managedRecord.source.url, ref: managedRecord.source.ref, subpath: managedRecord.source.subpath }
            : { kind: "local", path: managedRecord.source.path }
          : skill.bundled
            ? { kind: "bundled" }
            : { kind: "external" };
        entries.set(skill.name, {
          name: skill.name,
          description: (await readSkillMeta(skill.real).catch(() => null))?.description ?? null,
          path: entryPath,
          locations: [location],
          managed: managedRecord !== null,
          bundled: skill.bundled && managedRecord === null,
          scopeKind: managedRecord ? managedRecord.scope.kind : null,
          source,
          updateState: "unknown",
          lastUpdatedAt: managedRecord?.lastUpdatedAt ?? null,
        });
      }
    }
    // Managed skills with no live link (disabled) would otherwise be invisible
    // and impossible to re-enable; append them with empty locations. The
    // registry name is used so enabling always targets the right record.
    for (const record of registry.skills) {
      if (entries.has(record.name)) continue;
      const real = path.resolve(this.skillDirFor(record));
      assertInside(storeRoot, real);
      const meta = await readSkillMeta(real).catch(() => null);
      entries.set(record.name, {
        name: record.name,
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
      const registry = await this.readRegistry();
      const storeRoot = await this.root();
      const warnings: string[] = [];
      let name: string;
      let finalDir: string | null = null;
      let stagedDir: string | null = null;

      if (input.source.kind === "git") {
        const ref = input.source.ref ?? null;
        if (ref !== null && !isSafeGitRef(ref)) throw new Error(`Invalid git ref: ${ref}`);
        if (input.source.subpath !== undefined && !isSafeSubpath(input.source.subpath)) {
          throw new Error(`Invalid subpath: ${input.source.subpath}`);
        }
        const repoDir = this.repoDirFor(input.source.url, ref);
        await this.cloneOrUpdateRepo(repoDir, input.source.url, ref);
        const skillDir = path.join(repoDir, input.source.subpath ?? "");
        assertInside(repoDir, skillDir);
        const meta = await readSkillMeta(skillDir).catch(() => null);
        if (!meta) {
          throw new Error(
            `No SKILL.md found at ${input.source.subpath ? `"${input.source.subpath}" in the clone` : "the repository root"}. Pass a subpath if the skill lives in a subdirectory.`,
          );
        }
        name = meta.name;
        if (!isSafeSkillName(name)) throw new Error(`Unsafe skill name in SKILL.md: ${JSON.stringify(name)}`);
      } else {
        const srcPath = input.source.path;
        const stat = await fs.stat(srcPath).catch(() => null);
        if (!stat?.isDirectory()) throw new Error(`Not a directory: ${srcPath}`);
        const hasSkill = await fs
          .access(path.join(srcPath, "SKILL.md"))
          .then(() => true)
          .catch(() => false);
        if (!hasSkill) throw new Error(`${srcPath} does not contain a SKILL.md`);
        const meta = await readSkillMeta(srcPath).catch(() => null);
        name = meta?.name ?? path.basename(srcPath);
        if (!isSafeSkillName(name)) throw new Error(`Unsafe skill name: ${JSON.stringify(name)}`);
        // Never adopt a path that is already the managed copy of the same skill:
        // staging would copy it, then the swap would delete the source.
        const existingRecord = registry.skills.find((record) => record.name === name);
        if (existingRecord) {
          const realSource = await fs.realpath(srcPath).catch(() => srcPath);
          if (path.resolve(this.skillDirFor(existingRecord)) === realSource) {
            throw new Error(`"${name}" is already managed by this plugin`);
          }
        }
        // Stage first: only after staging succeeds does anything destructive run.
        stagedDir = path.join(this.dataDir, `.staging-${crypto.randomBytes(6).toString("hex")}`);
        await copyDir(srcPath, stagedDir);
      }

      const existing = registry.skills.find((record) => record.name === name);
      if (existing && !input.overwrite) {
        if (stagedDir) await fs.rm(stagedDir, { recursive: true, force: true });
        throw new Error(`A managed skill named "${name}" already exists`);
      }

      if (stagedDir) {
        // Swap the staged copy into the store. The destination lives inside the
        // store; the source stays untouched.
        finalDir = path.join(this.skillsDir, name);
        assertInside(storeRoot, finalDir);
        await fs.mkdir(this.skillsDir, { recursive: true });
        let backup: string | null = null;
        if (await fs.stat(finalDir).then(() => true).catch(() => false)) {
          backup = `${finalDir}.backup-${crypto.randomBytes(4).toString("hex")}`;
          await fs.rename(finalDir, backup);
        }
        try {
          await fs.rename(stagedDir, finalDir);
        } catch (error) {
          if (backup) await fs.rename(backup, finalDir).catch(() => undefined);
          throw error;
        }
        if (backup) await fs.rm(backup, { recursive: true, force: true });
      }

      const next: Registry = registry;
      if (existing) {
        const restoreOld = await this.unlinkRecord(existing, await this.knownProjectRoots(next));
        next.skills = next.skills.filter((record) => record.name !== name);
        const record: ManagedSkillRecord = {
          name,
          source: input.source,
          scope: input.scope,
          addedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          head:
            input.source.kind === "git"
              ? await gitExec(["rev-parse", "HEAD"], this.repoDirFor(input.source.url, input.source.ref ?? null)).catch(() => null)
              : null,
        };
        const { warnings: linkWarnings, rollback } = await this.linkRecord(record);
        warnings.push(...linkWarnings);
        next.skills.push(record);
        try {
          await this.writeRegistry(next);
        } catch (error) {
          await rollback();
          await restoreOld();
          throw error;
        }
        return { name, warnings };
      }

      const record: ManagedSkillRecord = {
        name,
        source: input.source,
        scope: input.scope,
        addedAt: new Date().toISOString(),
        lastUpdatedAt: new Date().toISOString(),
        head: input.source.kind === "git" ? await gitExec(["rev-parse", "HEAD"], this.repoDirFor(input.source.url, input.source.ref ?? null)).catch(() => null) : null,
      };
      const { warnings: linkWarnings, rollback } = await this.linkRecord(record);
      warnings.push(...linkWarnings);
      next.skills.push(record);
      try {
        await this.writeRegistry(next);
      } catch (error) {
        await rollback();
        throw error;
      }
      return { name, warnings };
    });
  }

  /** Warnings from relinking after an overwrite (the first pass already ran). */

  async remove(input: {
    name: string;
    /** The exact entry path from the listing; required to disambiguate copies. */
    path?: string;
    confirmExternal?: boolean;
    allProjectRoots?: string[];
  }): Promise<{ removed: boolean; warnings: string[] }> {
    return this.serialize(async () => {
      const warnings: string[] = [];
      const registry = await this.readRegistry();
      const storeRoot = await this.root();
      const record = registry.skills.find((entry) => entry.name === input.name);
      const targetsManagedCopy =
        record !== undefined && input.path !== undefined && path.resolve(input.path) === path.resolve(this.skillDirFor(record));
      if (!record || (input.path !== undefined && !targetsManagedCopy)) {
        // External (unmanaged) skill, or one copy of a name that is also
        // managed elsewhere. Delete exactly the listed copy.
        const roots = this.scanDirs(input.allProjectRoots ?? []);
        const candidates: FoundSkill[] = [];
        for (const scan of roots) {
          const found = await identifySkill(path.join(scan.dir, input.name));
          if (found && (path.basename(found.linkPath) === input.name || found.name === input.name)) candidates.push(found);
        }
        const listedPath = input.path;
        const match = listedPath
          ? candidates.find((candidate) => candidate.real === path.resolve(listedPath) || candidate.linkPath === listedPath)
          : candidates[0];
        if (candidates.length > 1 && !input.path) {
          throw new Error(
            `"${input.name}" exists in multiple locations; remove a specific one. Found: ${candidates.map((candidate) => candidate.real).join(", ")}`,
          );
        }
        if (!match) throw new Error(`No visible skill named "${input.name}"${input.path ? ` at ${input.path}` : ""}`);
        if (match.bundled) {
          throw new Error(`"${input.name}" is a bundled Paseo skill; Paseo reinstalls it. Disable it via Paseo's own skills settings instead.`);
        }
        if (!input.confirmExternal) {
          throw new Error(`"${input.name}" is not managed by this plugin. Confirm to delete ${match.isSymlink ? `the link ${match.linkPath}` : match.real}.`);
        }
        if (match.isSymlink) {
          // Only the link goes; the real folder it points to survives.
          await fs.unlink(match.linkPath);
          warnings.push(`Removed link ${match.linkPath}; target ${match.real} was kept`);
        } else {
          // A real directory inside a skills dir we scanned; never a store path.
          await fs.rm(match.linkPath, { recursive: true, force: true });
        }
        return { removed: true, warnings };
      }
      if (BUNDLED_NAMES.has(record.name)) {
        throw new Error(`"${record.name}" collides with a bundled Paseo skill name; refusing to remove.`);
      }
      const rollbackLinks = await this.unlinkRecord(record, await this.knownProjectRoots(registry));
      const next: Registry = registry;
      next.skills = next.skills.filter((entry) => entry.name !== record.name);
      try {
        await this.writeRegistry(next);
      } catch (error) {
        await rollbackLinks();
        throw error;
      }
      // Drop store artifacts once nothing references them anymore.
      const recordUrl = record.source.kind === "git" ? record.source.url : null;
      const recordRef = record.source.kind === "git" ? record.source.ref ?? null : null;
      const stillUsed =
        recordUrl !== null &&
        next.skills.some(
          (entry) => entry.source.kind === "git" && entry.source.url === recordUrl && (entry.source.ref ?? null) === recordRef,
        );
      if (!stillUsed) {
        const artifact =
          record.source.kind === "git" ? this.repoDirFor(record.source.url, record.source.ref ?? null) : this.skillDirFor(record);
        assertInside(storeRoot, artifact);
        await fs.rm(artifact, { recursive: true, force: true });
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
          `"${input.name}" is not managed by this plugin. Use Adopt to manage it, or remove it and add it through the plugin.`,
        );
      }
      const next: Registry = registry;
      if (input.projectRoot && record.scope.kind === "projects") {
        const roots = new Set(record.scope.projectRoots);
        if (input.enabled) roots.add(input.projectRoot);
        else roots.delete(input.projectRoot);
        const previousScope = record.scope;
        record.scope = { kind: "projects", projectRoots: [...roots].sort() };
        const restoreOld = await this.unlinkRecord({ ...record, scope: previousScope }, [input.projectRoot]);
        if (input.enabled) {
          const { warnings: linkWarnings, rollback } = await this.linkRecord(record);
          warnings.push(...linkWarnings);
          try {
            await this.writeRegistry(next);
          } catch (error) {
            await rollback();
            await restoreOld();
            throw error;
          }
        } else {
          try {
            await this.writeRegistry(next);
          } catch (error) {
            await restoreOld();
            throw error;
          }
        }
      } else if (input.projectRoot && input.enabled && record.scope.kind === "global") {
        // Enabling a globally-scoped skill for one project converts it to
        // project scope; global visibility cannot be overridden per project.
        const restoreGlobal = await this.unlinkRecord(record, await this.knownProjectRoots(next));
        record.scope = { kind: "projects", projectRoots: [input.projectRoot] };
        const { warnings: linkWarnings, rollback } = await this.linkRecord(record);
        warnings.push(...linkWarnings);
        warnings.push(`"${record.name}" switched from global to per-project scope`);
        try {
          await this.writeRegistry(next);
        } catch (error) {
          await rollback();
          await restoreGlobal();
          throw error;
        }
      } else if (!input.enabled) {
        const restore = await this.unlinkRecord(record, await this.knownProjectRoots(next));
        try {
          await this.writeRegistry(next);
        } catch (error) {
          await restore();
          throw error;
        }
      } else {
        const { warnings: linkWarnings, rollback } = await this.linkRecord(record);
        warnings.push(...linkWarnings);
        try {
          await this.writeRegistry(next);
        } catch (error) {
          await rollback();
          throw error;
        }
      }
      return { ok: true, warnings };
    });
  }

  // ---------------------------------------------------------------------------
  // Update
  // ---------------------------------------------------------------------------

  /** Clones the repo if needed, then fetches and checks out the ref. Returns the new head. */
  private async cloneOrUpdateRepo(repoDir: string, url: string, ref: string | null): Promise<string> {
    if (ref !== null && !isSafeGitRef(ref)) throw new Error(`Invalid git ref: ${ref}`);
    const stat = await fs.stat(path.join(repoDir, ".git")).catch(() => null);
    if (!stat) {
      await fs.mkdir(path.dirname(repoDir), { recursive: true });
      const args = ["clone", "--no-checkout"];
      if (ref) args.push("--branch", ref);
      args.push("--", url, repoDir);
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
    return gitExec(["rev-parse", "HEAD"], repoDir);
  }

  /** Names of managed skills sourced from git; auto-update only refreshes these. */
  async gitSkillNames(): Promise<string[]> {
    const registry = await this.readRegistry();
    return registry.skills.filter((record) => record.source.kind === "git").map((record) => record.name).sort();
  }

  async update(names?: string[]): Promise<SkillUpdateResult[]> {
    return this.serialize(async () => {
      const registry = await this.readRegistry();
      const next: Registry = registry;
      const wanted = new Set(names ?? registry.skills.map((record) => record.name));
      const results: SkillUpdateResult[] = [];
      for (const name of [...wanted].sort()) {
        const record = registry.skills.find((entry) => entry.name === name);
        if (!record) {
          results.push({ name, status: "skipped", message: "Not a managed skill" });
          continue;
        }
        try {
          if (record.source.kind === "git") {
            const repoDir = this.repoDirFor(record.source.url, record.source.ref ?? null);
            const before = await gitExec(["rev-parse", "HEAD"], repoDir).catch(() => null);
            const head = await this.cloneOrUpdateRepo(repoDir, record.source.url, record.source.ref ?? null);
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
            const storeRoot = await this.root();
            const skillDir = this.skillDirFor(record);
            assertInside(storeRoot, skillDir);
            // Stage, then swap, so a failed copy never destroys the store copy.
            const staged = path.join(this.dataDir, `.staging-${crypto.randomBytes(6).toString("hex")}`);
            try {
              await copyDir(record.source.path, staged);
              let backup: string | null = null;
              if (await fs.stat(skillDir).then(() => true).catch(() => false)) {
                backup = `${skillDir}.backup-${crypto.randomBytes(4).toString("hex")}`;
                await fs.rename(skillDir, backup);
              }
              try {
                await fs.rename(staged, skillDir);
              } catch (error) {
                if (backup) await fs.rename(backup, skillDir).catch(() => undefined);
                throw error;
              }
              if (backup) await fs.rm(backup, { recursive: true, force: true });
            } finally {
              await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
            }
            record.lastUpdatedAt = new Date().toISOString();
            results.push({ name, status: "updated", message: "Re-copied from source" });
          }
        } catch (error) {
          results.push({ name, status: "failed", message: error instanceof Error ? error.message : String(error) });
        }
      }
      await this.writeRegistry(next);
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
    if (!isSafeSkillName(name)) return null;
    const registry = await this.readRegistry();
    if (registry.skills.some((record) => record.name === name)) return null;
    for (const scan of this.scanDirs(allProjectRoots)) {
      const found = await identifySkill(path.join(scan.dir, name));
      if (found && (found.name === name || path.basename(found.linkPath) === name)) {
        return { path: found.real, bundled: found.bundled };
      }
    }
    return null;
  }
}

/** Reads `name` and `description` out of a SKILL.md frontmatter block. */
export async function readSkillMeta(skillDir: string): Promise<{ name: string; description: string | null } | null> {
  const raw = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8").catch(() => null);
  if (raw === null) return null;
  const basename = path.basename(skillDir);
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return { name: basename, description: null };
  const frontmatter = match[1];
  const nameMatch = /^name:\s*(.+)\s*$/m.exec(frontmatter);
  const descriptionMatch = /^description:\s*(.+)\s*$/m.exec(frontmatter);
  const frontName = (nameMatch?.[1] ?? "").trim().replace(/^["']|["']$/g, "");
  return {
    // An unsafe frontmatter name (path traversal, separators) falls back to the
    // directory name, which is a real path segment by construction.
    name: isSafeSkillName(frontName) ? frontName : basename,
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

/** An installed skill found on disk: the directory inside a skills dir, plus what it points to. */
interface FoundSkill {
  /** The path inside the skills directory (a symlink when the skill is linked). */
  linkPath: string;
  /** The resolved real directory. */
  real: string;
  isSymlink: boolean;
  name: string;
  bundled: boolean;
}

async function identifySkill(linkPath: string): Promise<FoundSkill | null> {
  if (!(await isDirectoryWithSkill(linkPath))) return null;
  const stat = await fs.lstat(linkPath);
  const real = await fs.realpath(linkPath).catch(() => linkPath);
  const meta = await readSkillMeta(real).catch(() => null);
  const name = meta?.name || path.basename(real);
  return {
    linkPath,
    real,
    isSymlink: stat.isSymbolicLink(),
    name,
    bundled: BUNDLED_NAMES.has(name) || BUNDLED_NAMES.has(path.basename(linkPath)),
  };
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
