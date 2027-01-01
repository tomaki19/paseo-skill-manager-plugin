import type { ProjectSummary, SkillEntry } from "../shared/contracts";

/** What is known about a skill before it is added: its folder name and, for Git, where it comes from. */
export interface SkillCandidate {
  name: string;
  url?: string;
}

export interface InstalledMatch {
  /** "same": same repository and skill. "name": another or unknown origin uses the name. */
  kind: "same" | "name";
  name: string;
  entries: SkillEntry[];
}

export function lastSegment(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
}

/** Reduces https, ssh and scp-style URLs of one repository to the same "host/owner/repo". */
function repoPath(url: string): string {
  return url
    .trim()
    .replace(/^[a-z+]+:\/\//i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/^([^/:]+):(?!\d+\/)/, "$1/")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
}

/** `repoPath` for comparing: GitHub treats upper and lower case alike. */
export function repoKey(url: string): string {
  return repoPath(url).toLowerCase();
}

/** Where an installed skill comes from: "owner/repo" as in the Add skill list, or what is known instead. */
export function sourceLabel(entry: SkillEntry): string {
  switch (entry.source.kind) {
    case "git":
      return repoPath(entry.source.url).replace(/^github\.com\//i, "");
    case "local":
      return entry.source.path;
    case "external":
      return entry.path;
    case "adopted":
      return "Adopted, original source unknown";
    case "bundled":
      return "Included with Paseo";
  }
}

export function gitCandidate(url: string, subpath: string): SkillCandidate | null {
  const name = lastSegment(subpath.trim()) || lastSegment(repoKey(url));
  return name && url.trim() ? { name, url } : null;
}

export function findInstalled(entries: SkillEntry[], candidate: SkillCandidate): InstalledMatch | null {
  const name = candidate.name.toLowerCase();
  const repo = candidate.url ? repoKey(candidate.url) : null;
  const same = entries.filter((entry) => {
    if (repo === null || entry.source.kind !== "git" || repoKey(entry.source.url) !== repo) return false;
    // SKILL.md may name the skill differently from its folder, so either one counts.
    const folder = lastSegment(entry.source.subpath ?? "") || lastSegment(repo);
    return folder.toLowerCase() === name || entry.name.toLowerCase() === name;
  });
  if (same.length > 0) return { kind: "same", name: same[0].name, entries: same };
  const named = entries.filter((entry) => entry.name.toLowerCase() === name);
  return named.length > 0 ? { kind: "name", name: named[0].name, entries: named } : null;
}

export function isInstalledIn(match: InstalledMatch | null, projectRoot: string | null): boolean {
  return (
    match?.entries.some((entry) =>
      entry.locations.some((location) =>
        projectRoot === null ? location.kind === "global" : location.projectRoot === projectRoot,
      ),
    ) ?? false
  );
}

/** Explains an existing install, and what adding the skill again will do. */
export function describeInstalled(match: InstalledMatch, projects: ProjectSummary[]): string {
  const places = [
    ...(isInstalledIn(match, null) ? ["Global"] : []),
    ...projects.filter((project) => isInstalledIn(match, project.rootPath)).map((project) => project.displayName),
  ];
  const where = places.length > 0 ? ` in ${places.join(", ")}` : match.entries.some((entry) => entry.locations.length > 0) ? "" : " but switched off";
  const origin = match.entries.find((entry) => entry.source.kind === "git");
  const from = origin ? ` from ${sourceLabel(origin)}` : "";
  const what =
    match.kind === "same"
      ? `${match.name} is already installed${where}.`
      : `A skill named ${match.name}${from} is already installed${where}. It may be a different skill.`;

  if (match.entries.some((entry) => entry.bundled)) return `${what} It comes with Paseo, so this name cannot be added.`;
  if (match.entries.some((entry) => entry.managed)) return `${what} You will be asked before it is replaced.`;
  return `${what} It was not installed by this plugin, so places that already have it are left as they are.`;
}
