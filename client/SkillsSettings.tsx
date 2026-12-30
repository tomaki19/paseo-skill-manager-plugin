import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { skillsSettingsDefinition, type SkillsSettings } from "../shared/settings";

export function SkillsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(skillsSettingsDefinition);
  const [draft, setDraft] = useState<SkillsSettings | null>(null);

  if (settings.status === "loading") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading settings…</Text>
      </View>
    );
  }
  if (settings.status !== "ready") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger }}>Settings error: {settings.error}</Text>
      </View>
    );
  }

  const values = draft ?? settings.values;
  const update = (patch: Partial<SkillsSettings>) => setDraft({ ...values, ...patch });

  const inputStyle = {
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: theme.fontSize?.sm ?? 12,
  } as const;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: 24, gap: 16 }}>
      <View>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16 }}>Automatic updates</Text>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: values.autoUpdate.enabled }}
          onPress={() =>
            update({ autoUpdate: { ...values.autoUpdate, enabled: !values.autoUpdate.enabled } })
          }
          style={{ flexDirection: "row", marginTop: 8 }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            {values.autoUpdate.enabled ? "[x]" : "[ ]"} Update git-sourced skills automatically
          </Text>
        </Pressable>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 8 }}>
          Interval (minutes, 5 - 10080)
        </Text>
        <TextInput
          value={String(values.autoUpdate.intervalMinutes)}
          onChangeText={(text) =>
            update({
              autoUpdate: { ...values.autoUpdate, intervalMinutes: Number.parseInt(text, 10) || 0 },
            })
          }
          keyboardType="number-pad"
          style={{ ...inputStyle, marginTop: 4, maxWidth: 160 }}
        />
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: values.autoUpdate.notify }}
          onPress={() => update({ autoUpdate: { ...values.autoUpdate, notify: !values.autoUpdate.notify } })}
          style={{ flexDirection: "row", marginTop: 8 }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            {values.autoUpdate.notify ? "[x]" : "[ ]"} Notify when a skill is updated
          </Text>
        </Pressable>
      </View>
      <View>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16 }}>
          Global skills directories
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          Relative to the home directory, one per line.
        </Text>
        <TextInput
          value={values.globalTargets.join("\n")}
          onChangeText={(text) => update({ globalTargets: text.split("\n").map((line) => line.trim()).filter(Boolean) })}
          multiline
          style={{ ...inputStyle, marginTop: 4, minHeight: 60 }}
        />
      </View>
      <View>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16 }}>
          Project skills directories
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          Relative to each project root, one per line.
        </Text>
        <TextInput
          value={values.projectTargets.join("\n")}
          onChangeText={(text) => update({ projectTargets: text.split("\n").map((line) => line.trim()).filter(Boolean) })}
          multiline
          style={{ ...inputStyle, marginTop: 4, minHeight: 60 }}
        />
      </View>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            void settings.save(values, settings.revision).then((saved) => {
              if (saved) setDraft(null);
            });
          }}
          style={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: 6,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: theme.fontSize?.sm ?? 12 }}>
            {settings.saving ? "Saving…" : "Save"}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            void settings.reset().then(() => setDraft(null));
          }}
          style={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>Reset</Text>
        </Pressable>
      </View>
      {settings.saveError ? <Text style={{ color: theme.colors.statusDanger }}>{settings.saveError}</Text> : null}
    </ScrollView>
  );
}
