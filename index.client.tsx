import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SkillsScreen } from "./client/SkillsScreen";
import { SkillsSettingsScreen } from "./client/SkillsSettings";
import { SkillsSidebarItem } from "./client/SkillsSidebarItem";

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
  const stopSidebarItem = client.addSidebarHeaderItem({
    id: "skills",
    title: "Skills",
    Component: SkillsSidebarItem,
  });
  return () => {
    stopSettings();
    stopScreen();
    stopSidebarItem();
  };
}
