import { z } from "zod";
import { defineSettings } from "@getpaseo/plugin";

export const skillsSettingsSchema = z.object({
  autoUpdate: z.object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().min(5).max(10080),
    notify: z.boolean(),
  }),
  /** Skills directories relative to the home directory (or absolute). */
  globalTargets: z.array(z.string()).min(1),
  /** Skills directories relative to each project root (or absolute). */
  projectTargets: z.array(z.string()).min(1),
});

export type SkillsSettings = z.infer<typeof skillsSettingsSchema>;

export const skillsSettingsDefinition = defineSettings({
  id: "skills",
  scope: "host",
  version: 1,
  schema: skillsSettingsSchema,
});

export const DEFAULT_SETTINGS: SkillsSettings = {
  autoUpdate: { enabled: false, intervalMinutes: 1440, notify: true },
  globalTargets: [".agents/skills", ".claude/skills", ".codex/skills"],
  projectTargets: [".agents/skills", ".claude/skills"],
};
