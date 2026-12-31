import { z } from "zod";
import type { SkillSearchResult } from "../shared/contracts";

const SEARCH_TIMEOUT_MS = 10_000;

/** Loose schema for a skills.sh-compatible `/api/search` response. */
const searchResponseSchema = z.object({
  skills: z.array(
    z
      .object({
        id: z.string(),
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

/**
 * Queries every inventory's `<base>/api/search?q=` endpoint and maps the hits
 * to Git sources. One failing inventory only produces a warning.
 */
export async function searchInventories(
  query: string,
  inventories: string[],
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
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
        let response: Response;
        try {
          response = await fetch(`${base}/api/search?q=${encodeURIComponent(query)}`, {
            signal: controller.signal,
            headers: { accept: "application/json" },
          });
        } finally {
          clearTimeout(timer);
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const parsed = searchResponseSchema.safeParse(await response.json());
        if (!parsed.success) throw new Error("unexpected response shape");
        for (const hit of parsed.data.skills) {
          if (!SOURCE_RE.test(hit.source)) continue;
          const subpath = hit.id.startsWith(`${hit.source}/`) ? hit.id.slice(hit.source.length + 1) : undefined;
          results.push({
            inventory: base,
            name: hit.skillId ?? hit.name ?? subpath ?? hit.source,
            source: hit.source,
            url: `https://github.com/${hit.source}.git`,
            subpath: subpath || undefined,
            installs: typeof hit.installs === "number" ? hit.installs : null,
          });
        }
      } catch (error) {
        warnings.push(`${base}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );
  results.sort((a, b) => (b.installs ?? 0) - (a.installs ?? 0) || a.name.localeCompare(b.name));
  return { results, warnings };
}
