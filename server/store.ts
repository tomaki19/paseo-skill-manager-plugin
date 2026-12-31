import { execFile } from "node:child_process";
import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SkillEntry, SkillSource, SkillUpdateResult } from "../shared/contracts";

export type GlobalScope = { kind: "global" };
export type ProjectsScope = { kind: "projects"; projectRoots: string[] };
export type SkillScope = GlobalScope | ProjectsScope;

/** One link the plugin owns for a skill, with the location that owns it. */
export interface SkillLink {
  /** Absolute link path (any basename — adopted folders keep theirs). */
  path: string;
  /** Owning project root; null for global-dir links or extra (worktree) locations. */
  projectRoot: string | null;
  /** Which scan found it: a global home dir, a project dir, or an extra dir (worktree). */
  kind: "global" | "project" | "extra";
}

export interface ManagedSkillRecord {
  name: string;
  source: Extract<SkillSource, { kind: "git" | "local" | "adopted" }>;
  scope: SkillScope;
  addedAt: string;
  lastUpdatedAt: string | null;
  /** Git head at the last update, used to detect changes. */
  head: string | null;
  /** Every link this plugin owns for the skill; survives disable so enable restores the same paths. */
  links?: SkillLink[];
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

/** Target must be strictly inside parent (used before rm/rename). */
function assertInside(parent: string, target: string): void {
  const rel = path.relative(parent, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to operate outside ${parent}: ${target}`);
  }
}

/** Target must be inside parent or equal to it (read-side paths, e.g. a repo-root skill). */
function assertWithin(parent: string, target: string): void {
  const rel = path.relative(parent, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to operate outside ${parent}: ${target}`);
  }
}

/**
 * Forward-rollback transaction: every undo is registered BEFORE its step runs,
 * so a step that fails halfway still has its undo on the stack. Undos must be
 * safe to run when the step never (or only partly) ran. The first failure
 * rolls back everything in reverse and rethrows.
 */
class Txn {
  private undoSteps: Array<() => Promise<void>> = [];

  async step(doStep: () => Promise<void>, undo: () => Promise<void>): Promise<void> {
    this.undoSteps.push(undo);
    await doStep();
  }

  async rollback(): Promise<void> {
    const steps = this.undoSteps.reverse();
    this.undoSteps = [];
    for (const undo of steps) await undo().catch(() => undefined);
  }
}

export class SkillsStore {
  /** Writable plugin data directory; re-resolved through realpath on first use. */
  dataDir: string;
  private resolveTargets: () => SkillsTargets;
  private queue: Promise<unknown> = Promise.resolve();
  private registry: Registry | null = null;

  constructor(dataDir: string, resolveTargets: () => SkillsTargets) {
    this.dataDir = path.resolve(dataDir);
    this.resolveTargets = resolveTargets;
  }

  private get registryPath() {
    return path.join(this.dataDir, "registry.json");
  }

  private get reposDir() {
    return path.join(this.dataDir, "repos");
  }

  private get skillsDir() {
    return path.join(this.dataDir, "skills");
  }

  private get backupsDir() {
    return path.join(this.dataDir, "backups");
  }

  /**
   * The store root with symlinks resolved. Every store path is derived from
   * `this.dataDir`, which is re-pointed here once, so a symlinked Paseo home
   * does not break containment checks or link ownership comparisons.
   */
  private async root(): Promise<string> {
    const real = await fs.realpath(this.dataDir).catch(() => this.dataDir);
    if (real !== this.dataDir) this.dataDir = real;
    return real;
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
   * publish it with `writeRegistry`, so a failed change never desynchronizes
   * the cached registry from disk. Only a missing file is treated as empty;
   * anything else (truncation, EACCES) surfaces so skills cannot be lost
   * silently.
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
      skills: (Array.isArray(candidate?.skills) ? candidate.skills : []).map((skill) => ({
        ...skill,
        // Legacy manifests stored plain paths; treat them as extra locations.
        links: Array.isArray(skill.links)
          ? skill.links.map((link) =>
              typeof link === "string" ? { path: link, projectRoot: null, kind: "extra" as const } : link,
            )
          : undefined,
      })),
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
    if (record.source.kind === "git") {
      return path.join(this.repoDirFor(record.source.url, record.source.ref ?? null), record.source.subpath ?? "");
    }
    // local and adopted skills both live under the store's skills directory
    return path.join(this.skillsDir, record.name);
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

  /**
   * The link target a record's links must point at, fully resolved on both
   * sides: a symlinked data home or a symlinked git subpath still compares
   * equal. Throws when the resolved target escapes its store root or clone.
   */
  private async realSkillTarget(record: ManagedSkillRecord): Promise<string> {
    const target = path.resolve(this.skillDirFor(record));
    if (record.source.kind === "git") {
      const repoDir = this.repoDirFor(record.source.url, record.source.ref ?? null);
      const realRepo = await fs.realpath(repoDir).catch(() => repoDir);
      const realTarget = await fs.realpath(target).catch(() => target);
      assertWithin(realRepo, realTarget);
      return realTarget;
    }
    const storeRoot = await this.root();
    const realTarget = await fs.realpath(target).catch(() => target);
    assertWithin(storeRoot, realTarget);
    return realTarget;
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

  private scanDirs(projectRoots: string[], extraDirs: string[] = []): ScanDir[] {
    const dirs: ScanDir[] = this.globalDirs().map((dir) => ({ dir, kind: "global", projectRoot: null }));
    for (const root of projectRoots) {
      for (const dir of this.projectDirs(root)) dirs.push({ dir, kind: "project", projectRoot: root });
    }
    for (const dir of extraDirs) {
      if (!dirs.some((entry) => entry.dir === dir)) dirs.push({ dir, kind: "project", projectRoot: null });
    }
    return dirs;
  }

  /**
   * True when the symlink at `linkPath` belongs to this plugin: either it
   * resolves to the owned target, or (dangling link) its stored target equals
   * the owned target.
   */
  private async linkIsOwned(linkPath: string, ownedTarget: string): Promise<boolean> {
    const real = await fs.realpath(linkPath).catch(() => null);
    if (real !== null) return real === ownedTarget;
    const stored = await fs.readlink(linkPath).catch(() => null);
    if (stored === null) return false;
    return path.resolve(path.dirname(linkPath), stored) === ownedTarget;
  }

  /**
   * Links (or relinks) `linkPath` to `skillDir`. Only a symlink that already
   * points at `skillDir` is accepted; anything else is reported as a warning
   * and left alone, so links the plugin did not create survive. `created`
   * distinguishes a freshly created link from an already-correct one — only a
   * created link needs an undo.
   */
  private async linkSkill(linkPath: string, skillDir: string): Promise<{ warning: string | null; created: boolean }> {
    await fs.mkdir(path.dirname(linkPath), { recursive: true });
    const existing = await fs.lstat(linkPath).catch(() => null);
    if (existing?.isSymbolicLink()) {
      if (await this.linkIsOwned(linkPath, skillDir)) return { warning: null, created: false };
      const currentReal = await fs.realpath(linkPath).catch(() => null);
      return { warning: `${linkPath} already links to ${currentReal ?? "a missing target"}; not touched`, created: false };
    }
    if (existing) {
      return { warning: `${linkPath} already exists and is not a managed link; skipped`, created: false };
    }
    await fs.symlink(skillDir, linkPath, "dir");
    return { warning: null, created: true };
  }

  /**
   * Unlinks `linkPath` only when it is a symlink owned by the plugin (pointing
   * at `ownedTarget`, dangling links included). Real directories are never
   * touched here.
   */
  private async unlinkSkill(linkPath: string, ownedTarget: string): Promise<{ removed: boolean; skipped: string | null }> {
    const existing = await fs.lstat(linkPath).catch(() => null);
    if (!existing?.isSymbolicLink()) return { removed: false, skipped: null };
    if (!(await this.linkIsOwned(linkPath, ownedTarget))) {
      return { removed: false, skipped: `${linkPath} links to another target; left in place` };
    }
    await fs.unlink(linkPath);
    return { removed: true, skipped: null };
  }

  /**
   * Unlinks the record's owned links. Scope "all" covers the global
   * directories, every known project's directories and the whole manifest; a
   * projectRoots restriction covers only those projects' directories plus
   * manifest links owned by exactly those roots (never a nested project or an
   * external worktree). Registers one undo per removed link on the
   * transaction; the manifest survives so enable can restore the paths.
   */
  private async unlinkRecordTxn(
    record: ManagedSkillRecord,
    scope: { kind: "all"; projectRoots: string[] } | { kind: "projects"; projectRoots: string[] },
    txn: Txn,
  ): Promise<string[]> {
    const ownedTarget = await this.realSkillTarget(record);
    const warnings: string[] = [];
    const candidates = new Map<string, string>(); // resolved path -> basename to use
    if (scope.kind === "all") {
      for (const dir of this.globalDirs()) {
        const linkPath = path.join(dir, record.name);
        candidates.set(path.resolve(linkPath), record.name);
      }
      for (const root of scope.projectRoots) {
        for (const dir of this.projectDirs(root)) {
          const linkPath = path.join(dir, record.name);
          candidates.set(path.resolve(linkPath), record.name);
        }
      }
      for (const link of record.links ?? []) {
        candidates.set(path.resolve(link.path), path.basename(link.path));
      }
    } else {
      for (const root of scope.projectRoots) {
        for (const dir of this.projectDirs(root)) {
          const linkPath = path.join(dir, record.name);
          candidates.set(path.resolve(linkPath), record.name);
        }
        // Only links owned by exactly this project root; never a nested
        // project's links, never an external worktree location.
        for (const link of record.links ?? []) {
          if (link.kind === "project" && link.projectRoot !== null && path.resolve(link.projectRoot) === path.resolve(root)) {
            candidates.set(path.resolve(link.path), path.basename(link.path));
          }
        }
      }
    }
    for (const [linkPath, basename] of [...candidates].sort()) {
      const result = await this.unlinkSkill(linkPath, ownedTarget);
      if (result.removed) {
        await txn.step(
          async () => undefined,
          async () => {
            await fs.symlink(ownedTarget, linkPath, "dir").catch(() => undefined);
          },
        );
      }
      if (result.skipped) warnings.push(result.skipped);
      void basename;
    }
    return warnings;
  }

  /**
   * Links the record per its scope (or only the given projects) and replays
   * the manifest links owned by that same scope — so adopted worktree links
   * and links with a different basename come back exactly where they were.
   * Registers one undo per CREATED link; an already-correct link gets none, so
   * a later failure never deletes links that already worked.
   */
  private async linkRecordTxn(
    record: ManagedSkillRecord,
    txn: Txn,
    projectRoots?: string[],
  ): Promise<string[]> {
    const warnings: string[] = [];
    const skillDir = await this.realSkillTarget(record);
    const apply = async (linkPath: string, owner: string | null, kind: SkillLink["kind"], manifest: boolean) => {
      const resolved = path.resolve(linkPath);
      const parentDir = path.dirname(resolved);
      const parentLive = await fs.stat(parentDir).then(() => true).catch(() => false);
      if (!parentLive) {
        if (manifest) {
          // A replayed manifest link (adopted worktree, renamed folder) whose
          // parent is gone is never recreated by mkdir -p.
          warnings.push(`Skipped ${resolved}: the location no longer exists`);
          return;
        }
        // A standard location under a live project (or a global dir) is
        // created on demand; only a vanished project root itself is skipped.
        if (owner !== null && !(await fs.stat(owner).then(() => true).catch(() => false))) {
          warnings.push(`Skipped ${resolved}: the project no longer exists`);
          return;
        }
        await fs.mkdir(parentDir, { recursive: true });
      }
      // Avoid a duplicate beside a renamed adopted folder: when the manifest
      // already owns a differently named link in this directory, only that one
      // is (re)created here.
      if (!manifest && (record.links ?? []).some((link) => path.resolve(link.path) !== resolved && path.dirname(path.resolve(link.path)) === path.dirname(resolved))) {
        return;
      }
      const { warning, created } = await this.linkSkill(resolved, skillDir);
      if (warning) {
        warnings.push(warning);
        return;
      }
      if (!(record.links ?? []).some((link) => path.resolve(link.path) === resolved)) {
        record.links = [...(record.links ?? []), { path: resolved, projectRoot: owner, kind }].sort((a, b) => a.path.localeCompare(b.path));
      }
      if (created) {
        await txn.step(
          async () => undefined,
          async () => {
            const current = await fs.lstat(resolved).catch(() => null);
            if (current?.isSymbolicLink() && (await this.linkIsOwned(resolved, skillDir))) await fs.unlink(resolved).catch(() => undefined);
          },
        );
      }
    };
    if (projectRoots !== undefined) {
      for (const root of projectRoots) {
        for (const dir of this.projectDirs(root)) await apply(path.join(dir, record.name), root, "project", false);
        for (const link of record.links ?? []) {
          if (link.kind === "project" && link.projectRoot !== null && path.resolve(link.projectRoot) === path.resolve(root)) {
            await apply(link.path, link.projectRoot, "project", true);
          }
        }
      }
      return warnings;
    }
    if (record.scope.kind === "global") {
      for (const dir of this.globalDirs()) await apply(path.join(dir, record.name), null, "global", false);
      for (const link of record.links ?? []) {
        await apply(link.path, link.projectRoot, link.kind, true);
      }
    } else {
      for (const root of record.scope.projectRoots) {
        for (const dir of this.projectDirs(root)) await apply(path.join(dir, record.name), root, "project", false);
      }
      for (const link of record.links ?? []) {
        if (link.kind === "global") continue;
        const linkRoot = link.kind === "project" ? link.projectRoot : null;
        if (link.kind === "project" && linkRoot !== null && !record.scope.projectRoots.some((root) => path.resolve(root) === path.resolve(linkRoot))) {
          continue;
        }
        await apply(link.path, link.projectRoot, link.kind, true);
      }
    }
    return warnings;
  }

  // ---------------------------------------------------------------------------
  // Listing
  // ---------------------------------------------------------------------------

  /**
   * Lists every skill visible to the given roots, one entry per skill name
   * (the name in SKILL.md frontmatter, or the directory name). The same skill
   * may exist in several directories; all of them are locations of one entry.
   */
  async list(options: {
    projectRoot?: string | null;
    allProjectRoots: string[];
    /** Extra skills directories to scan as project scope, e.g. inside a worktree. */
    additionalProjectDirs?: Array<{ dir: string; projectRoot: string | null }>;
  }): Promise<SkillEntry[]> {
    await this.root();
    const registry = await this.readRegistry();
    const byManagedName = new Map(registry.skills.map((record) => [record.name, record]));
    const byManagedPath = new Map(
      registry.skills.map((record) => [path.resolve(this.skillDirFor(record)), record]),
    );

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
        // Match the managed record by its resolved store path first, so an
        // upstream rename (frontmatter name changed) still maps to the record.
        const managedRecord = byManagedPath.get(skill.real) ?? byManagedName.get(skill.name) ?? null;
        const location = { kind: scan.kind, dir: scan.dir, projectRoot: scan.projectRoot };
        const entryName = managedRecord ? managedRecord.name : skill.name;
        const existing = entries.get(entryName);
        if (existing) {
          if (!existing.locations.some((l) => l.dir === scan.dir)) existing.locations.push(location);
          continue;
        }
        const source: SkillSource = managedRecord
          ? managedRecord.source.kind === "git"
            ? { kind: "git", url: managedRecord.source.url, ref: managedRecord.source.ref, subpath: managedRecord.source.subpath }
            : managedRecord.source.kind === "adopted"
              ? { kind: "adopted" }
              : { kind: "local", path: managedRecord.source.path }
          : skill.bundled
            ? { kind: "bundled" }
            : { kind: "external" };
        entries.set(entryName, {
          name: entryName,
          description: skill.description,
          path: managedRecord ? path.resolve(this.skillDirFor(managedRecord)) : skill.real,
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
      assertWithin(await this.root(), real);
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
  // Add / adopt / remove / toggle
  // ---------------------------------------------------------------------------

  async add(input: {
    source: Extract<SkillSource, { kind: "git" | "local" }>;
    scope: SkillScope;
    overwrite?: boolean;
  }): Promise<{ name: string; warnings: string[] }> {
    await this.root();
    return this.serialize(async () => {
      const registry = await this.readRegistry();
      // Snapshot for the registry undo BEFORE anything is mutated (N6).
      const previousRegistry = structuredClone(registry);
      const storeRoot = await this.root();
      const warnings: string[] = [];
      let name = "";
      let existing: ManagedSkillRecord | undefined;
      let stagedDir: string | null = null;
      // Set once the clone has been advanced; every failure after that must
      // roll it back so sibling skills in a shared clone keep working (B5).
      let advancedRepo: { repoDir: string; previousHead: string | null; head: string } | null = null;

      if (input.source.kind === "git") {
        const ref = input.source.ref ?? null;
        if (ref !== null && !isSafeGitRef(ref)) throw new Error(`Invalid git ref: ${ref}`);
        if (input.source.subpath !== undefined && !isSafeSubpath(input.source.subpath)) {
          throw new Error(`Invalid subpath: ${input.source.subpath}`);
        }
        const repoDir = this.repoDirFor(input.source.url, ref);
        const previousHead = await gitExec(["rev-parse", "HEAD"], repoDir).catch(() => null);
        const head = await this.cloneOrUpdateRepo(repoDir, input.source.url, ref);
        advancedRepo = { repoDir, previousHead, head };
      } else {
        const srcPath = input.source.path;
        const stat = await fs.stat(srcPath).catch(() => null);
        if (!stat?.isDirectory()) throw new Error(`Not a directory: ${srcPath}`);
        if (!(await hasSkillMd(srcPath))) throw new Error(`${srcPath} does not contain a SKILL.md`);
        const meta = await readSkillMeta(srcPath).catch(() => null);
        name = meta?.name ?? path.basename(srcPath);
        if (!isSafeSkillName(name)) throw new Error(`Unsafe skill name: ${JSON.stringify(name)}`);
        if (BUNDLED_NAMES.has(name)) throw new Error(`"${name}" is reserved for Paseo's own bundled skills`);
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
        stagedDir = await this.stageCopy(srcPath);
      }

      try {
      let resolvedSubpath = input.source.kind === "git" ? input.source.subpath : undefined;
      if (input.source.kind === "git" && advancedRepo) {
        // Every registered skill of this clone must survive the fetch (B5);
        // all remaining checks run under clone-restore protection. The new
        // skill's name is resolved first so the replaced record can be
        // excluded from the sibling check (an add may repair a skill whose
        // subpath moved within the repository).
        const repoDir = advancedRepo.repoDir;
        let skillDir = path.join(repoDir, resolvedSubpath ?? "");
        assertWithin(repoDir, skillDir);
        if (!(await hasSkillMd(skillDir))) {
          // A search hit's id is a slug, not necessarily the repo subpath
          // (mattpocock/skills nests skills under skills/engineering/<slug>).
          // Fall back to the clone's */<slug>/SKILL.md.
          const leaf = resolvedSubpath ? path.basename(resolvedSubpath) : null;
          const fallback = leaf ? await findSkillDirByLeafName(repoDir, leaf) : null;
          if (fallback) {
            resolvedSubpath = fallback;
            skillDir = path.join(repoDir, fallback);
            warnings.push(
              `No SKILL.md at ${input.source.subpath ? `"${input.source.subpath}"` : "the repository root"}; using "${fallback}" from the clone instead`,
            );
          } else {
            throw new Error(
              `No SKILL.md found at ${input.source.subpath ? `"${input.source.subpath}" in the clone` : "the repository root"} on ref ${input.source.ref ?? "HEAD"}`,
            );
          }
        }
        const meta = await readSkillMeta(skillDir).catch(() => null);
        const gitName = meta?.name ?? path.basename(skillDir);
        if (!isSafeSkillName(gitName)) throw new Error(`Unsafe skill name in SKILL.md: ${JSON.stringify(gitName)}`);
        const conflict = registry.skills.find((entry) => entry.name === gitName);
        if (conflict !== undefined && !input.overwrite) {
          throw new Error(`A managed skill named "${gitName}" already exists`);
        }
        const missing = await this.firstBrokenCloneSkill(
          { version: 1, skills: registry.skills.filter((entry) => !(conflict !== undefined && input.overwrite && entry.name === gitName)) },
          repoDir,
        );
        if (missing !== null) {
          throw new Error(`"${missing}" is gone from the upstream of this repository`);
        }
        if (BUNDLED_NAMES.has(gitName)) throw new Error(`"${gitName}" is reserved for Paseo's own bundled skills`);
        name = gitName;
      }

      existing = registry.skills.find((record) => record.name === name);
      if (existing && !input.overwrite) {
        if (stagedDir) await fs.rm(stagedDir, { recursive: true, force: true });
        throw new Error(`A managed skill named "${name}" already exists`);
      }

      // When replacing, merge the scopes AND the manifest: a skill installed
      // in project A (or adopted into a worktree) must not disappear because
      // it was re-added from project B.
      let scope = input.scope;
      if (existing) {
        for (const link of existing.links ?? []) {
          const linkRoot = link.kind === "project" ? link.projectRoot : null;
          if (linkRoot !== null && scope.kind === "projects" && !scope.projectRoots.some((root) => path.resolve(root) === path.resolve(linkRoot))) {
            scope = { kind: "projects", projectRoots: [...scope.projectRoots, linkRoot].sort() };
          }
        }
        if (scope.kind === "projects" && existing.scope.kind === "projects") {
          scope = {
            kind: "projects",
            projectRoots: [...new Set([...existing.scope.projectRoots, ...scope.projectRoots])].sort(),
          };
          warnings.push(`Merged install locations: ${scope.projectRoots.join(", ")}`);
        } else if (scope.kind === "projects" && existing.scope.kind === "global") {
          scope = existing.scope;
          warnings.push(`Kept global scope of the existing "${name}" install`);
        }
      }

      const txn = new Txn();
      try {
        // Swap staged content into the store. The backup lives in the store's
        // backups directory (outside every scanned skills directory) and is
        // restored if anything later fails. Each undo is registered before
        // its step runs.
        if (stagedDir) {
          const dirToStage: string = stagedDir;
          const finalDir = path.join(this.skillsDir, name);
          assertInside(storeRoot, finalDir);
          await fs.mkdir(this.skillsDir, { recursive: true });
          let backup: string | null = null;
          await txn.step(
            async () => {
              if (await fs.stat(finalDir).then(() => true).catch(() => false)) {
                backup = await this.moveToBackup(finalDir, name);
              }
            },
            async () => {
              if (backup) await this.restoreFromBackup(backup, finalDir);
            },
          );
          await txn.step(
            async () => {
              await fs.rename(dirToStage, finalDir);
            },
            async () => {
              await fs.rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
            },
          );
          stagedDir = null;
        }

        const next: Registry = registry;
        const record: ManagedSkillRecord = {
          name,
          source: input.source.kind === "git" ? { ...input.source, subpath: resolvedSubpath } : input.source,
          scope,
          addedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          head:
            input.source.kind === "git"
              ? await gitExec(["rev-parse", "HEAD"], this.repoDirFor(input.source.url, input.source.ref ?? null)).catch(() => null)
              : null,
          links: existing ? (existing.links ?? []).map((link) => ({ ...link })) : [],
        };

        if (existing) {
          warnings.push(...(await this.unlinkRecordTxn(existing, { kind: "all", projectRoots: await this.knownProjectRoots(next) }, txn)));
          next.skills = next.skills.filter((entry) => entry.name !== name);
        }

        warnings.push(...(await this.linkRecordTxn(record, txn)));
        next.skills.push(record);
        await txn.step(
          async () => {
            await this.writeRegistry(next);
          },
          async () => {
            await this.writeRegistry(previousRegistry);
          },
        );
      } catch (error) {
        await txn.rollback();
        throw error;
      } finally {
        if (stagedDir) await fs.rm(stagedDir, { recursive: true, force: true }).catch(() => undefined);
      }

      } catch (error) {
        // A failed or rejected add never leaves the clone advanced (B5).
        if (advancedRepo?.previousHead) {
          await gitExec(["checkout", "--force", advancedRepo.previousHead], advancedRepo.repoDir).catch(() => undefined);
        }
        throw error;
      }
      if (name === "") {
        // Unreachable: both branches above assign the name.
        throw new Error("Skill name was not resolved");
      }

      // The replaced record's store artifact is retired after the commit (N4).
      if (existing && existing.source.kind !== "git" && input.source.kind === "git") {
        try {
          const oldArtifact = path.join(this.skillsDir, existing.name);
          assertInside(storeRoot, oldArtifact);
          if (await fs.stat(oldArtifact).then(() => true).catch(() => false)) {
            const backup = await this.moveToBackup(oldArtifact, existing.name);
            warnings.push(`Previous store copy of "${existing.name}" moved to ${backup}`);
          }
        } catch (error) {
          warnings.push(`Could not retire the old store copy: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { name, warnings };
    });
  }

  /**
   * Adopts an external skill into the managed store: copies it in, then backs
   * up and replaces every existing copy with owned links. Everything is rolled
   * back when any step or the registry write fails.
   */
  async adopt(input: {
    name: string;
    /** The exact entry path from the listing; picks one copy as the source. */
    path?: string;
    allProjectRoots: string[];
    /** Extra skills directories to search, e.g. inside a worktree. */
    locationDirs?: string[];
  }): Promise<{ name: string; warnings: string[] }> {
    await this.root();
    return this.serialize(async () => {
      const registry = await this.readRegistry();
      const previousRegistry = structuredClone(registry);
      const storeRoot = await this.root();
      if (registry.skills.some((record) => record.name === input.name)) {
        throw new Error(`"${input.name}" is already managed by this plugin`);
      }
      const candidates = await this.findExternalCopies(input.name, input.allProjectRoots, input.locationDirs ?? []);
      if (candidates.length === 0) throw new Error(`No visible skill named "${input.name}" to adopt`);
      const listedPath = input.path;
      const source = listedPath
        ? candidates.find((candidate) => candidate.real === path.resolve(listedPath) || candidate.linkPath === listedPath)
        : candidates[0];
      if (!source) throw new Error(`No visible copy of "${input.name}" at ${listedPath ?? "(any location)"}`);
      if (source.bundled) {
        throw new Error(`"${input.name}" is a bundled Paseo skill; Paseo reinstalls it, so it cannot be adopted`);
      }
      const name = source.name;
      if (!isSafeSkillName(name)) throw new Error(`Unsafe skill name: ${JSON.stringify(name)}`);

      const warnings: string[] = [];
      let staged: string | null = await this.stageCopy(source.real);
      const txn = new Txn();
      try {
        const finalDir = path.join(this.skillsDir, name);
        assertInside(storeRoot, finalDir);
        await fs.mkdir(this.skillsDir, { recursive: true });
        if (await fs.stat(finalDir).then(() => true).catch(() => false)) {
          throw new Error(`Store already contains "${name}"`);
        }
        const stagedNow = staged;
        await txn.step(
          async () => {
            await fs.rename(stagedNow, finalDir);
          },
          async () => {
            await fs.rm(finalDir, { recursive: true, force: true }).catch(() => undefined);
          },
        );
        staged = null;

        // Back up (outside all scanned directories) and replace every copy
        // with an owned link. Each undo is registered before its step.
        const projectRoots = new Set<string>();
        let globalSeen = false;
        const newLinks: SkillLink[] = [];
        for (const candidate of candidates) {
          const owned = path.resolve(finalDir);
          if (candidate.isSymlink) {
            const previousTarget = await fs.readlink(candidate.linkPath);
            const linkPath = candidate.linkPath;
            await txn.step(
              async () => {
                await fs.unlink(linkPath);
                await fs.symlink(owned, linkPath, "dir");
              },
              async () => {
                // Undo of "unlink + re-point": restore the previous target,
                // whatever the half-finished step left behind.
                const current = await fs.lstat(linkPath).catch(() => null);
                if (current?.isSymbolicLink() && (await this.linkIsOwned(linkPath, owned))) await fs.unlink(linkPath).catch(() => undefined);
                await fs.symlink(previousTarget, linkPath, "dir").catch(() => undefined);
              },
            );
            newLinks.push({ path: path.resolve(linkPath), projectRoot: candidate.scan.projectRoot, kind: candidate.scan.kind === "global" ? "global" : candidate.scan.projectRoot ? "project" : "extra" });
          } else {
            const linkPath = candidate.linkPath;
            let backup: string | null = null;
            await txn.step(
              async () => {
                backup = await this.moveToBackup(linkPath, name);
              },
              async () => {
                // The folder may still be in place (move failed) or in the
                // backup (move succeeded); restore the in-place case by doing
                // nothing and the backup case by moving it back.
                const current = await fs.lstat(linkPath).catch(() => null);
                if (current === null && backup) await this.restoreFromBackup(backup, linkPath);
              },
            );
            await txn.step(
              async () => {
                await fs.symlink(owned, linkPath, "dir");
              },
              async () => {
                const current = await fs.lstat(linkPath).catch(() => null);
                if (current?.isSymbolicLink() && (await this.linkIsOwned(linkPath, owned))) await fs.unlink(linkPath).catch(() => undefined);
              },
            );
            warnings.push(`Original copy of "${name}" backed up at ${backup}`);
            newLinks.push({ path: path.resolve(linkPath), projectRoot: candidate.scan.projectRoot, kind: candidate.scan.kind === "global" ? "global" : candidate.scan.projectRoot ? "project" : "extra" });
          }
          if (candidate.scan.kind === "global") globalSeen = true;
          else if (candidate.scan.projectRoot) projectRoots.add(candidate.scan.projectRoot);
        }

        const scope: SkillScope = globalSeen
          ? { kind: "global" }
          : { kind: "projects", projectRoots: [...projectRoots].sort() };
        const record: ManagedSkillRecord = {
          name,
          source: { kind: "adopted" },
          scope,
          addedAt: new Date().toISOString(),
          lastUpdatedAt: new Date().toISOString(),
          head: null,
          links: newLinks,
        };
        const next: Registry = registry;
        next.skills.push(record);
        await txn.step(
          async () => {
            await this.writeRegistry(next);
          },
          async () => {
            await this.writeRegistry(previousRegistry);
          },
        );
        return { name, warnings };
      } catch (error) {
        await txn.rollback();
        throw error;
      } finally {
        if (staged) await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  async remove(input: {
    name: string;
    /** The exact entry path from the listing; picks one copy instead of all. */
    path?: string;
    confirmExternal?: boolean;
    allProjectRoots?: string[];
    /** Extra skills directories to search, e.g. inside a worktree. */
    locationDirs?: string[];
  }): Promise<{ removed: boolean; warnings: string[] }> {
    await this.root();
    return this.serialize(async () => {
      const warnings: string[] = [];
      const registry = await this.readRegistry();
      const previousRegistry = structuredClone(registry);
      const storeRoot = await this.root();
      const record = registry.skills.find((entry) => entry.name === input.name);
      const targetsManagedCopy =
        record !== undefined && input.path !== undefined && path.resolve(input.path) === path.resolve(this.skillDirFor(record));
      if (!record || (input.path !== undefined && !targetsManagedCopy)) {
        // External (unmanaged) skill, or copies of a name that is also managed
        // elsewhere. Match the identity the listing displayed (the frontmatter
        // name); without an explicit path every copy is removed: real
        // directories are deleted, symlinks are only unlinked.
        const candidates = await this.findExternalCopies(input.name, input.allProjectRoots ?? [], input.locationDirs ?? []);
        const listedPath = input.path;
        const targets = listedPath
          ? candidates.filter((candidate) => candidate.real === path.resolve(listedPath) || candidate.linkPath === listedPath)
          : candidates;
        if (targets.length === 0) {
          throw new Error(`No visible skill named "${input.name}"${listedPath ? ` at ${listedPath}` : ""}`);
        }
        if (listedPath === undefined && targets.length > 1) {
          warnings.push(`Removing all ${targets.length} copies of "${input.name}"`);
        }
        for (const match of targets) {
          if (match.bundled) {
            warnings.push(`Skipped ${match.linkPath}: bundled Paseo skills are managed by Paseo itself`);
            continue;
          }
          if (!input.confirmExternal) {
            throw new Error(
              `"${input.name}" is not managed by this plugin. Confirm to delete ${match.isSymlink ? `the link ${match.linkPath}` : match.real}.`,
            );
          }
          if (match.isSymlink) {
            await fs.unlink(match.linkPath);
            warnings.push(`Removed link ${match.linkPath}; target ${match.real} was kept`);
          } else {
            await fs.rm(match.linkPath, { recursive: true, force: true });
          }
        }
        return { removed: true, warnings };
      }
      const txn = new Txn();
      try {
        warnings.push(...(await this.unlinkRecordTxn(record, { kind: "all", projectRoots: await this.knownProjectRoots(registry) }, txn)));
        const next: Registry = registry;
        next.skills = next.skills.filter((entry) => entry.name !== record.name);
        await txn.step(
          async () => {
            await this.writeRegistry(next);
          },
          async () => {
            await this.writeRegistry(previousRegistry);
          },
        );
      } catch (error) {
        await txn.rollback();
        throw error;
      }
      // Drop store artifacts after the commit; a failure here only warns.
      const recordUrl = record.source.kind === "git" ? record.source.url : null;
      const recordRef = record.source.kind === "git" ? record.source.ref ?? null : null;
      const stillUsed =
        recordUrl !== null &&
        registry.skills.some(
          (entry) => entry.source.kind === "git" && entry.source.url === recordUrl && (entry.source.ref ?? null) === recordRef,
        );
      if (!stillUsed) {
        const artifact =
          record.source.kind === "git" ? this.repoDirFor(record.source.url, record.source.ref ?? null) : this.skillDirFor(record);
        try {
          assertInside(storeRoot, artifact);
          await fs.rm(artifact, { recursive: true, force: true });
        } catch (error) {
          warnings.push(`Could not remove the store copy: ${error instanceof Error ? error.message : String(error)}`);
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
    locationDirs?: string[];
  }): Promise<{ ok: boolean; warnings: string[] }> {
    await this.root();
    return this.serialize(async () => {
      const warnings: string[] = [];
      const registry = await this.readRegistry();
      const previousRegistry = structuredClone(registry);
      const record = registry.skills.find((entry) => entry.name === input.name);
      if (!record) {
        const found = await this.findUnmanagedDir(input.name, input.allProjectRoots ?? [], input.locationDirs ?? []);
        if (!found) throw new Error(`No skill named "${input.name}" is visible.`);
        throw new Error(
          `"${input.name}" is not managed by this plugin. Use Adopt to manage it, or remove it and add it through the plugin.`,
        );
      }
      const next: Registry = registry;
      const txn = new Txn();
      try {
        if (input.projectRoot && record.scope.kind === "projects" && record.scope.projectRoots.length > 0) {
          // Per-project toggle: only that project's links are touched, and an
          // enable makes the scope remember the project (blocker 3). A skill
          // adopted only in extra locations (no project roots) falls through
          // to the whole-skill operations below.
          if (input.enabled) {
            warnings.push(...(await this.linkRecordTxn(record, txn, [input.projectRoot])));
            record.scope = {
              kind: "projects",
              projectRoots: [...new Set([...record.scope.projectRoots, input.projectRoot])].sort(),
            };
          } else {
            warnings.push(...(await this.unlinkRecordTxn(record, { kind: "projects", projectRoots: [input.projectRoot] }, txn)));
            const extras = (record.links ?? []).filter((link) => link.kind === "extra");
            if (extras.length > 0) {
              warnings.push(`Extra location(s) untouched: ${extras.map((link) => link.path).join(", ")}`);
            }
          }
        } else if (input.projectRoot && input.enabled && record.scope.kind === "global") {
          // Enabling a globally-scoped skill for one project converts it to
          // project scope; global visibility cannot be overridden per project.
          warnings.push(...(await this.unlinkRecordTxn(record, { kind: "all", projectRoots: await this.knownProjectRoots(next) }, txn)));
          record.scope = { kind: "projects", projectRoots: [input.projectRoot] };
          // The manifest's global, extra and other-project links are dropped:
          // the skill is now visible only in the chosen project.
          const chosenRoot = input.projectRoot;
          record.links = (record.links ?? []).filter(
            (link) => link.kind === "project" && link.projectRoot !== null && path.resolve(link.projectRoot) === path.resolve(chosenRoot),
          );
          warnings.push(...(await this.linkRecordTxn(record, txn, [input.projectRoot])));
          warnings.push(`"${record.name}" switched from global to per-project scope`);
        } else if (!input.enabled) {
          const live = await this.countOwnedLinks(record);
          warnings.push(...(await this.unlinkRecordTxn(record, { kind: "all", projectRoots: await this.knownProjectRoots(next) }, txn)));
          if (live === 0) warnings.push(`"${record.name}" is already disabled`);
        } else {
          warnings.push(...(await this.linkRecordTxn(record, txn)));
        }
        await txn.step(
          async () => {
            await this.writeRegistry(next);
          },
          async () => {
            await this.writeRegistry(previousRegistry);
          },
        );
      } catch (error) {
        await txn.rollback();
        throw error;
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

  /**
   * First registered skill of the clone whose SKILL.md is missing at the
   * current checkout, or null when every one of them is intact.
   */
  private async firstBrokenCloneSkill(registry: Registry, repoDir: string): Promise<string | null> {
    for (const record of this.recordsOfClone(registry, repoDir)) {
      const skillDir = this.skillDirFor(record);
      assertWithin(repoDir, skillDir);
      if (!(await hasSkillMd(skillDir))) return record.name;
    }
    return null;
  }

  /**
   * Every registry record whose source clone is `repoDir`, wanted or not: an
   * update that loses one of them must fail and roll the clone back.
   */
  private recordsOfClone(registry: Registry, repoDir: string): ManagedSkillRecord[] {
    return registry.skills.filter(
      (record) => record.source.kind === "git" && this.repoDirFor(record.source.url, record.source.ref ?? null) === repoDir,
    );
  }

  async update(names?: string[]): Promise<SkillUpdateResult[]> {
    await this.root();
    return this.serialize(async () => {
      const registry = await this.readRegistry();
      const next: Registry = registry;
      const wanted = new Set(names ?? registry.skills.map((record) => record.name));
      const results: SkillUpdateResult[] = [];

      // Skills can share one clone (same url + ref); update each clone once.
      const cloneGroups = new Map<string, ManagedSkillRecord[]>();
      for (const record of registry.skills) {
        if (!wanted.has(record.name)) continue;
        if (record.source.kind !== "git") continue;
        const key = this.repoDirFor(record.source.url, record.source.ref ?? null);
        cloneGroups.set(key, [...(cloneGroups.get(key) ?? []), record]);
      }

      for (const [repoDir, records] of cloneGroups) {
        const first = records[0];
        if (first.source.kind !== "git") continue;
        const gitSource = first.source;
        try {
          const previousHead = await gitExec(["rev-parse", "HEAD"], repoDir).catch(() => null);
          const head = await this.cloneOrUpdateRepo(repoDir, gitSource.url, gitSource.ref ?? null);
          // After any fetch, every registered skill of this clone must still
          // exist; a missing one rolls the clone back to the previous head,
          // which satisfied all of them before the update.
          let missing = await this.firstBrokenCloneSkill(registry, repoDir);
          const missingBefore = missing;
          if (missing !== null && previousHead) {
            await gitExec(["checkout", "--force", previousHead], repoDir).catch(() => undefined);
            missing = await this.firstBrokenCloneSkill(registry, repoDir);
          }
          if (missing !== null || missingBefore !== null) {
            throw new Error(`"${missingBefore ?? missing}" is gone from the upstream of this repository; kept the previous version`);
          }
          for (const record of records) {
            const oldHead = record.head;
            const changed = oldHead !== null ? oldHead !== head : previousHead !== head;
            if (!changed) {
              results.push({ name: record.name, status: "unchanged", message: null });
            } else {
              record.head = head;
              record.lastUpdatedAt = new Date().toISOString();
              results.push({
                name: record.name,
                status: "updated",
                message: `${oldHead?.slice(0, 7) ?? previousHead?.slice(0, 7) ?? "?"} -> ${head.slice(0, 7)}`,
              });
            }
          }
        } catch (error) {
          for (const record of records) {
            results.push({
              name: record.name,
              status: "failed",
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }

      // Local-source skills: stage, verify, swap.
      for (const record of registry.skills) {
        if (!wanted.has(record.name)) continue;
        if (record.source.kind === "adopted") {
          results.push({ name: record.name, status: "skipped", message: "Adopted skills have no external source to update from" });
          continue;
        }
        if (record.source.kind !== "local") continue;
        try {
          const stat = await fs.stat(record.source.path).catch(() => null);
          if (!stat?.isDirectory()) {
            results.push({ name: record.name, status: "failed", message: `Source directory is gone: ${record.source.path}` });
            continue;
          }
          const storeRoot = await this.root();
          const skillDir = this.skillDirFor(record);
          assertInside(storeRoot, skillDir);
          // Stage, then swap, so a failed copy never destroys the store copy.
          const staged = await this.stageCopy(record.source.path);
          let backup: string | null = null;
          try {
            if (await fs.stat(skillDir).then(() => true).catch(() => false)) {
              backup = await this.moveToBackup(skillDir, record.name);
            }
            await fs.rename(staged, skillDir);
            await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
          } catch (error) {
            if (backup) await this.restoreFromBackup(backup, skillDir);
            await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
            throw error;
          }
          record.lastUpdatedAt = new Date().toISOString();
          results.push({ name: record.name, status: "updated", message: "Re-copied from source" });
          if (backup) await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
        } catch (error) {
          results.push({
            name: record.name,
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await this.writeRegistry(next);
      return results.sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /** Stages a verified copy of `from` inside the store's staging area. */
  private async stageCopy(from: string): Promise<string> {
    const staged = path.join(this.dataDir, `.staging-${crypto.randomBytes(6).toString("hex")}`);
    try {
      await copyDir(from, staged);
      if (!(await hasSkillMd(staged))) {
        throw new Error(`The source no longer contains a SKILL.md`);
      }
      return staged;
    } catch (error) {
      await fs.rm(staged, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Moves `dir` out of a scanned skills directory into the store's backups
   * directory (outside every scanned directory), handling cross-device moves
   * with a full-fidelity copy (including .git and symlinks). Returns the
   * backup path.
   */
  private async moveToBackup(dir: string, name: string): Promise<string> {
    await fs.mkdir(this.backupsDir, { recursive: true });
    const backup = path.join(this.backupsDir, `${name}-${crypto.randomBytes(4).toString("hex")}`);
    assertInside(this.backupsDir, backup);
    try {
      await fs.rename(dir, backup);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyDirFull(dir, backup);
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch (rmError) {
        // The copy is complete. The delete failed partway, so the original on
        // this device is damaged: restore it by COPYING from the backup (a
        // rename crosses the same device boundary that just failed), and only
        // remove the backup after the copy fully succeeded. If even that
        // fails, keep the backup and say where it is (round-6 blocker).
        const restored = await copyDirTolerant(backup, dir).then(
          () => true,
          () => false,
        );
        if (restored) await fs.rm(backup, { recursive: true, force: true }).catch(() => undefined);
        throw new Error(
          `Could not move ${dir} into the backup: ${rmError instanceof Error ? rmError.message : String(rmError)}.` +
            (restored ? " The original was restored from the backup copy." : ` RESTORE FAILED: the only complete copy is ${backup}`),
        );
      }
    }
    return backup;
  }

  /** Restores a backup created by `moveToBackup` back to `dir`. */
  private async restoreFromBackup(backup: string, dir: string): Promise<void> {
    try {
      await fs.rename(backup, dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
      await copyDirFull(backup, dir);
      await fs.rm(backup, { recursive: true, force: true });
    }
  }

  /** Number of live owned links recorded for a record. */
  private async countOwnedLinks(record: ManagedSkillRecord): Promise<number> {
    const ownedTarget = await this.realSkillTarget(record);
    let count = 0;
    for (const link of record.links ?? []) {
      const existing = await fs.lstat(link.path).catch(() => null);
      if (existing?.isSymbolicLink() && (await this.linkIsOwned(link.path, ownedTarget))) count += 1;
    }
    return count;
  }

  private async knownProjectRoots(registry: Registry): Promise<string[]> {
    const roots = new Set<string>();
    for (const record of registry.skills) {
      if (record.scope.kind === "projects") for (const root of record.scope.projectRoots) roots.add(root);
    }
    return [...roots];
  }

  /**
   * All on-disk copies of an unmanaged skill across the scanned directories,
   * matched by the identity the listing displays (the frontmatter name), and
   * deduplicated when two scan paths point at the same physical directory.
   */
  private async findExternalCopies(
    name: string,
    allProjectRoots: string[],
    extraDirs: string[] = [],
  ): Promise<Array<FoundSkill & { scan: ScanDir }>> {
    if (!isSafeSkillName(name)) return [];
    const registry = await this.readRegistry();
    if (registry.skills.some((record) => record.name === name)) return [];
    const copies: Array<FoundSkill & { scan: ScanDir }> = [];
    const seen = new Set<string>();
    for (const scan of this.scanDirs(allProjectRoots, extraDirs)) {
      for (const found of await listSkillDirs(scan.dir)) {
        const skill = await identifySkill(found);
        if (!skill || skill.name !== name) continue;
        // Deduplicate only when the link's own resolved parent directory is
        // the same (a skills dir scanned twice through a symlinked path). A
        // foreign link pointing at another scanned copy is a distinct
        // location that must be taken over, not deduplicated away.
        const parent = await fs.realpath(path.dirname(skill.linkPath)).catch(() => path.dirname(skill.linkPath));
        const key = `${parent}::${path.basename(skill.linkPath)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        copies.push({ ...skill, scan });
      }
    }
    return copies;
  }

  /** Finds an unmanaged skill directory by skill name or directory name. */
  private async findUnmanagedDir(
    name: string,
    allProjectRoots: string[] = [],
    extraDirs: string[] = [],
  ): Promise<{ path: string; bundled: boolean } | null> {
    const copies = await this.findExternalCopies(name, allProjectRoots, extraDirs);
    const first = copies[0];
    return first ? { path: first.real, bundled: first.bundled } : null;
  }
}

async function hasSkillMd(dir: string): Promise<boolean> {
  return fs
    .access(path.join(dir, "SKILL.md"))
    .then(() => true)
    .catch(() => false);
}

/**
 * Finds a `<leaf>/SKILL.md` directory anywhere in a clone and returns its
 * path relative to the repo root. Inventories like skills.sh key skills by
 * slug, but repositories may nest them (e.g. `skills/engineering/<slug>`), so
 * a search hit's id is not always the real subpath. Returns the shortest
 * match when several exist, or null when there is none.
 */
async function findSkillDirByLeafName(repoDir: string, leaf: string): Promise<string | null> {
  const matches: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === leaf && (await hasSkillMd(full))) matches.push(full);
        await walk(full, depth + 1);
      }
    }
  }
  await walk(repoDir, 0);
  if (matches.length === 0) return null;
  matches.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return path.relative(repoDir, matches[0]);
}

/** Reads `name` and `description` out of a SKILL.md frontmatter block. */
export async function readSkillMeta(skillDir: string): Promise<{ name: string; description: string | null } | null> {
  const raw = await fs.readFile(path.join(skillDir, "SKILL.md"), "utf8").catch(() => null);
  if (raw === null) return null;
  const basename = path.basename(skillDir);
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!match) return { name: basename, description: null };
  const lines = match[1].split(/\r?\n/);
  const scalarValue = (rawValue: string): string | null => {
    const value = rawValue.trim().replace(/^["']|["']$/g, "");
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      // Block scalar: join the indented lines that follow.
      const collected: string[] = [];
      for (const line of lines) {
        if (/^\s/.test(line) && line.trim().length > 0) collected.push(line.trim());
        else if (collected.length > 0) break;
      }
      return collected.join(" ");
    }
    return value.length > 0 ? value : null;
  };
  let name: string | null = null;
  let description: string | null = null;
  for (const line of lines) {
    const nameMatch = /^name:\s?(.*)$/.exec(line);
    if (nameMatch && name === null) {
      const value = scalarValue(nameMatch[1]);
      name = value !== null && isSafeSkillName(value) ? value : basename;
      continue;
    }
    const descriptionMatch = /^description:\s?(.*)$/.exec(line);
    if (descriptionMatch && description === null) {
      description = scalarValue(descriptionMatch[1]);
    }
  }
  return { name: name ?? basename, description };
}

async function isDirectoryWithSkill(dir: string): Promise<boolean> {
  const stat = await fs.lstat(dir).catch(() => null);
  if (!stat) return false;
  if (stat.isDirectory()) {
    return hasSkillMd(dir);
  }
  if (!stat.isSymbolicLink()) return false;
  const real = await fs.realpath(dir).catch(() => null);
  if (!real) return false;
  const realStat = await fs.stat(real).catch(() => null);
  if (!realStat?.isDirectory()) return false;
  return hasSkillMd(real);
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
        else resolve(stdout.trim());
      },
    );
  });
}

/** An installed skill found on disk: the directory inside a skills dir, plus what it points to. */
export interface FoundSkill {
  /** The path inside the skills directory (a symlink when the skill is linked). */
  linkPath: string;
  /** The resolved real directory. */
  real: string;
  isSymlink: boolean;
  name: string;
  description: string | null;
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
    description: meta?.description ?? null,
    bundled: BUNDLED_NAMES.has(name) || BUNDLED_NAMES.has(path.basename(linkPath)),
  };
}

/** Skill-content copy: skips .git and tolerates broken symlinks (staging only). */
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

/**
 * Full-fidelity copy that tolerates existing destinations (a partly deleted
 * original is repopulated). Errors propagate.
 */
async function copyDirTolerant(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    const existing = await fs.lstat(dst).catch(() => null);
    if (existing?.isSymbolicLink()) await fs.unlink(dst).catch(() => undefined);
    if (entry.isDirectory()) await copyDirTolerant(src, dst);
    else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(src);
      await fs.symlink(target, dst);
    } else await fs.copyFile(src, dst);
  }
}

/**
 * Full-fidelity copy for backups: includes .git, reproduces symlinks, and
 * propagates every error — the original is only deleted after the copy
 * completed, so a backup is never partial.
 */
async function copyDirFull(from: string, to: string): Promise<void> {
  await fs.mkdir(to, { recursive: true });
  for (const entry of await fs.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyDirFull(src, dst);
    else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(src);
      await fs.symlink(target, dst);
    } else await fs.copyFile(src, dst);
  }
}
