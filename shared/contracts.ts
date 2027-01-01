import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** A git ref: plain branch or tag name, never a git option. */
const safeRef = z
  .string()
  .refine((value) => value.length > 0 && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) && !value.includes(".."));

/** A subpath inside a clone: relative, no "..", no backslashes. */
const safeSubpath = z
  .string()
  .refine(
    (value) =>
      value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.split("/").includes("..") && !value.includes("\0"),
  );

export const skillSourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("git"),
    url: z.string(),
    ref: z.string().optional(),
    subpath: z.string().optional(),
  }),
  z.object({
    kind: z.literal("local"),
    path: z.string(),
  }),
  z.object({
    kind: z.literal("adopted"),
  }),
  z.object({
    kind: z.literal("external"),
  }),
  z.object({
    kind: z.literal("bundled"),
  }),
]);

export type SkillSource = z.infer<typeof skillSourceSchema>;

/** One skill directory found on disk, with every scope it is currently visible in. */
export const skillEntrySchema = z.object({
  name: z.string(),
  description: z.string().nullable(),
  /** Real path of the skill directory (symlinks resolved). */
  path: z.string(),
  /** Every skills directory that currently links to or contains this skill. */
  locations: z.array(
    z.object({
      kind: z.enum(["global", "project"]),
      dir: z.string(),
      /** Project root when kind is "project". */
      projectRoot: z.string().nullable(),
    }),
  ),
  managed: z.boolean(),
  bundled: z.boolean(),
  /** Registry scope of a managed skill; null for external skills. */
  scopeKind: z.enum(["global", "projects"]).nullable(),
  source: skillSourceSchema,
  /** Only meaningful for managed skills; "unknown" until an update check ran. */
  updateState: z.enum(["up-to-date", "available", "unknown"]),
  lastUpdatedAt: z.string().nullable(),
});

export type SkillEntry = z.infer<typeof skillEntrySchema>;

export const projectSummarySchema = z.object({
  id: z.string(),
  displayName: z.string(),
  rootPath: z.string(),
});

export type ProjectSummary = z.infer<typeof projectSummarySchema>;

export const skillsListRpc = defineRpc({
  name: "skills.list",
  permissions: ["workspace.read"],
  input: z.object({
    /** Limits per-project scanning and marks the project the panel is open in. */
    workspaceId: z.string().optional(),
  }),
  output: z.object({
    entries: z.array(skillEntrySchema),
    projects: z.array(projectSummarySchema),
    currentProjectRoot: z.string().nullable(),
    globalTargets: z.array(z.string()),
    projectTargets: z.array(z.string()),
    /** Non-fatal problems, e.g. the project list could not be read. */
    warnings: z.array(z.string()),
  }),
});

export const skillScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("global") }),
  z.object({ kind: z.literal("projects"), projectRoots: z.array(z.string()).min(1) }),
]);

export const skillAddRpc = defineRpc({
  name: "skills.add",
  permissions: ["daemon.manage"],
  input: z.object({
    source: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("git"),
        url: z.string().min(1),
        ref: safeRef.optional(),
        subpath: safeSubpath.optional(),
      }),
      z.object({
        kind: z.literal("local"),
        path: z.string().min(1),
      }),
    ]),
    scope: skillScopeSchema,
    /** Replace an existing managed skill with the same name. */
    overwrite: z.boolean().optional(),
  }),
  output: z.object({
    name: z.string(),
    warnings: z.array(z.string()),
  }),
});

export const skillAdoptRpc = defineRpc({
  name: "skills.adopt",
  permissions: ["daemon.manage"],
  input: z.object({
    name: z.string(),
    /** The exact entry path from the listing; picks one copy as the source. */
    path: z.string().optional(),
    /** Skills directories the entry was found in (e.g. inside a worktree). */
    locationDirs: z.array(z.string()).optional(),
  }),
  output: z.object({
    name: z.string(),
    warnings: z.array(z.string()),
  }),
});

export const skillRemoveRpc = defineRpc({
  name: "skills.remove",
  permissions: ["daemon.manage"],
  input: z.object({
    name: z.string(),
    /** The exact entry path from the listing; picks one copy when several exist. */
    path: z.string().optional(),
    /** Skills directories the entry was found in (e.g. inside a worktree). */
    locationDirs: z.array(z.string()).optional(),
    /** Required to delete an unmanaged (external) skill directory. */
    confirmExternal: z.boolean().optional(),
  }),
  output: z.object({
    removed: z.boolean(),
    warnings: z.array(z.string()),
  }),
});

export const skillSetEnabledRpc = defineRpc({
  name: "skills.set-enabled",
  permissions: ["daemon.manage"],
  input: z.object({
    name: z.string(),
    enabled: z.boolean(),
    /** Toggles one project instead of the whole skill. Only for project-scoped managed skills. */
    projectRoot: z.string().optional(),
    /** Skills directories the entry was found in (e.g. inside a worktree). */
    locationDirs: z.array(z.string()).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    warnings: z.array(z.string()),
  }),
});

export const skillUpdateResultSchema = z.object({
  name: z.string(),
  status: z.enum(["updated", "unchanged", "failed", "skipped"]),
  message: z.string().nullable(),
});

export const skillUpdateRpc = defineRpc({
  name: "skills.update",
  permissions: ["daemon.manage"],
  input: z.object({
    /** Empty means every managed skill. */
    names: z.array(z.string()).optional(),
  }),
  output: z.object({
    results: z.array(skillUpdateResultSchema),
  }),
});

export type SkillUpdateResult = z.infer<typeof skillUpdateResultSchema>;

/** One hit from an online skill inventory, mapped to a Git source the plugin can install. */
export const skillSearchResultSchema = z.object({
  /** Base URL of the inventory the hit came from. */
  inventory: z.string(),
  /** Skill name (slug). */
  name: z.string(),
  /** Repository the skill lives in, e.g. "owner/repo". */
  source: z.string(),
  /** Git clone URL derived from the source. */
  url: z.string(),
  /** Subpath of the skill inside the repository, when it is not at the root. */
  subpath: z.string().optional(),
  installs: z.number().nullable(),
});

export type SkillSearchResult = z.infer<typeof skillSearchResultSchema>;

export const skillSearchRpc = defineRpc({
  name: "skills.search",
  permissions: ["workspace.read"],
  input: z.object({
    query: z.string().min(1).max(200),
    /** Overrides the configured inventories. */
    inventories: z.array(z.string()).optional(),
  }),
  output: z.object({
    results: z.array(skillSearchResultSchema),
    /** Non-fatal problems, e.g. one inventory could not be reached. */
    warnings: z.array(z.string()),
  }),
});

/** The most installed skills across the configured inventories. */
export const skillPopularRpc = defineRpc({
  name: "skills.popular",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: z.object({
    results: z.array(skillSearchResultSchema),
    warnings: z.array(z.string()),
  }),
});
