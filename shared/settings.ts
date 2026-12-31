import { z } from "zod";
import { defineSettings } from "@getpaseo/plugin";

export const DEFAULT_SETTINGS = {
  autoUpdate: { enabled: false, intervalMinutes: 1440, notify: true },
  globalTargets: [".agents/skills", ".claude/skills", ".codex/skills"],
  projectTargets: [".agents/skills", ".claude/skills"],
  inventories: ["https://skills.sh"],
};

const autoUpdateSchema = z.object({
  enabled: z.boolean().default(DEFAULT_SETTINGS.autoUpdate.enabled),
  intervalMinutes: z.number().int().min(5).max(10080).default(DEFAULT_SETTINGS.autoUpdate.intervalMinutes),
  notify: z.boolean().default(DEFAULT_SETTINGS.autoUpdate.notify),
});

/**
 * Every field carries a default so an empty or partially written settings
 * document still validates; a fresh daemon has no stored values at all.
 */
export const skillsSettingsSchema = z.object({
  autoUpdate: autoUpdateSchema.default(DEFAULT_SETTINGS.autoUpdate),
  /** Skills directories relative to the home directory (or absolute). */
  globalTargets: z.array(z.string()).min(1).default(DEFAULT_SETTINGS.globalTargets),
  /** Skills directories relative to each project root (or absolute). */
  projectTargets: z.array(z.string()).min(1).default(DEFAULT_SETTINGS.projectTargets),
  /** Online skill inventories searched by the skill browser; each must expose `<base>/api/search?q=`. */
  inventories: z.array(z.string()).min(1).default(DEFAULT_SETTINGS.inventories),
});

export type SkillsSettings = z.infer<typeof skillsSettingsSchema>;

export const skillsSettingsDefinition = defineSettings({
  id: "skills",
  scope: "host",
  version: 1,
  schema: skillsSettingsSchema,
});
