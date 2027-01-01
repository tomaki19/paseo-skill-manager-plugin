import { z } from "zod";
import type { SkillSearchResult } from "../shared/contracts";

const SEARCH_TIMEOUT_MS = 10_000;
const POPULAR_TIMEOUT_MS = 25_000;
const POPULAR_TTL_MS = 60 * 60_000;
const POPULAR_LIMIT = 50;

/** Loose schema for a skills.sh-compatible `/api/search` or leaderboard response. */
const searchResponseSchema = z.object({
  skills: z.array(
    z
      .object({
        id: z.string().optional(),
        source: z.string(),
        skillId: z.string().optional(),
        name: z.string().optional(),
        installs: z.number().optional(),
      })
      .passthrough(),
  ),
});

/** owner/repo — the only sources we turn into a GitHub clone URL. */
const SOURCE_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function normalizeInventoryUrl(inventory: string): string | null {
  try {
    const url = new URL(inventory);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

type InventoryHit = z.infer<typeof searchResponseSchema>["skills"][number];

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

/** Fetches one inventory endpoint. The timeout covers the body as well as the headers. */
async function fetchHits(url: string, timeoutMs: number): Promise<InventoryHit[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new HttpError(response.status);
    const parsed = searchResponseSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error("unexpected response shape");
    return parsed.data.skills;
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`no answer within ${timeoutMs / 1000}s`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Maps inventory hits to Git sources, dropping the ones that are not GitHub repositories. */
function toResults(base: string, hits: InventoryHit[]): SkillSearchResult[] {
  return hits
    .filter((hit) => SOURCE_RE.test(hit.source))
    .map((hit) => {
      // Leaderboard hits carry no id; the slug stands in, as it does in search ids.
      const subpath = hit.id?.startsWith(`${hit.source}/`) ? hit.id.slice(hit.source.length + 1) : hit.skillId;
      return {
        inventory: base,
        name: hit.skillId ?? hit.name ?? (subpath || hit.source),
        source: hit.source,
        url: `https://github.com/${hit.source}.git`,
        subpath: subpath || undefined,
        installs: hit.installs ?? null,
      };
    });
}

/** Runs `load` for every inventory. One failing inventory only produces a warning. */
async function collect(
  inventories: string[],
  load: (base: string) => Promise<SkillSearchResult[]>,
): Promise<{ results: SkillSearchResult[]; warnings: string[] }> {
  const warnings: string[] = [];
  const results: SkillSearchResult[] = [];
  await Promise.all(
    inventories.map(async (inventory) => {
      const base = normalizeInventoryUrl(inventory);
      if (!base) {
        warnings.push(`Skipped invalid inventory URL: ${inventory}`);
        return;
      }
      try {
        results.push(...(await load(base)));
      } catch (error) {
        warnings.push(`${base}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
  results.sort((a, b) => (b.installs ?? 0) - (a.installs ?? 0) || a.name.localeCompare(b.name));
  return { results, warnings };
}

/** Queries every inventory's `<base>/api/search?q=` endpoint. */
export function searchInventories(query: string, inventories: string[]) {
  return collect(inventories, async (base) =>
    toResults(base, await fetchHits(`${base}/api/search?q=${encodeURIComponent(query)}`, SEARCH_TIMEOUT_MS)),
  );
}

const popularCache = new Map<string, { expiresAt: number; results: Promise<SkillSearchResult[]> }>();

async function loadPopular(base: string): Promise<SkillSearchResult[]> {
  try {
    return toResults(base, await fetchHits(`${base}/api/skills/all-time/0`, POPULAR_TIMEOUT_MS));
  } catch (error) {
    // Inventories only have to support search; one without a leaderboard is not a problem.
    if (error instanceof HttpError && error.status === 404) return [];
    throw error;
  }
}

/**
 * The most installed skills from every inventory's leaderboard. skills.sh takes
 * several seconds to answer, so each list is shared and kept for an hour;
 * failures are not kept.
 */
export async function popularSkills(inventories: string[]) {
  const { results, warnings } = await collect(inventories, (base) => {
    const cached = popularCache.get(base);
    if (cached && cached.expiresAt > Date.now()) return cached.results;
    const entry = { expiresAt: Date.now() + POPULAR_TTL_MS, results: loadPopular(base) };
    popularCache.set(base, entry);
    entry.results.catch(() => {
      if (popularCache.get(base) === entry) popularCache.delete(base);
    });
    return entry.results;
  });
  return { results: results.slice(0, POPULAR_LIMIT), warnings };
}
