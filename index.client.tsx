import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SkillsPanel } from "./client/SkillsPanel";
import { SkillsSettingsScreen } from "./client/SkillsSettings";

export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "skills-settings",
    title: "Skills manager",
    icon: "Sparkles",
    Component: SkillsSettingsScreen,
  });
  const stopPanel = client.addWorkspacePanel({
    id: "skills",
    title: "Skills",
    icon: "Sparkles",
    Component: SkillsPanel,
  });
  const stopCommand = client.addCommandCenterItem({
    id: "open-skills",
    title: "Open skills manager",
    icon: "Sparkles",
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "skills" });
    },
  });
  return () => {
    stopSettings();
    stopPanel();
    stopCommand();
  };
}
