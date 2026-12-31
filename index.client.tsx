import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SkillsScreen } from "./client/SkillsScreen";
import { SkillsSettingsScreen } from "./client/SkillsSettings";

export default function contribute(client: PluginClientContext) {
  const stopSettings = client.addSettingsScreen({
    id: "skills-settings",
    title: "Skills manager",
    icon: "Sparkles",
    Component: SkillsSettingsScreen,
  });
  const stopScreen = client.addScreen({
    id: "skills",
    title: "Skills",
    Component: SkillsScreen,
  });
  const stopCommand = client.addCommandCenterItem({
    id: "open-skills",
    title: "Open skills manager",
    icon: "Sparkles",
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "skills" });
    },
  });
  return () => {
    stopSettings();
    stopScreen();
    stopCommand();
  };
}
