import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Switch, Text, View } from "react-native";
import { skillsSettingsDefinition, type SkillsSettings } from "../shared/settings";

interface Draft {
  values: SkillsSettings;
  /** The revision the draft was captured against; Save validates against it. */
  revision: string;
  rawGlobalTargets: string;
  rawProjectTargets: string;
}

export function SkillsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(skillsSettingsDefinition);
  const [draft, setDraft] = useState<Draft | null>(null);

  // When the saved document changes underneath (another client saved), drop a
  // draft that was captured against an older revision so Save cannot clobber it.
  useEffect(() => {
    if (draft && settings.status === "ready" && settings.revision !== draft.revision) {
      setDraft(null);
    }
  }, [draft, settings]);

  const inputStyle = {
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: theme.fontSize?.sm ?? 12,
  } as const;

  if (settings.status === "loading") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading settings…</Text>
      </View>
    );
  }
  if (settings.status === "error") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger }}>Settings error: {settings.error}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void settings.reload()}
          style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, marginTop: 12, alignSelf: "flex-start" }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>Retry</Text>
        </Pressable>
      </View>
    );
  }
  if (settings.status === "invalid") {
    return (
      <View style={{ flex: 1, padding: 24, backgroundColor: theme.colors.surface0 }}>
        <Text style={{ color: theme.colors.statusDanger }}>Invalid stored settings: {settings.error}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            void settings.reset().then(() => setDraft(null));
          }}
          style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: theme.colors.border, marginTop: 12, alignSelf: "flex-start" }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>Reset to defaults</Text>
        </Pressable>
      </View>
    );
  }

  const editDraft: Draft =
    draft ?? {
      values: settings.values,
      revision: settings.revision,
      rawGlobalTargets: settings.values.globalTargets.join("\n"),
      rawProjectTargets: settings.values.projectTargets.join("\n"),
    };
  const { values } = editDraft;
  const update = (patch: Partial<SkillsSettings>) =>
    setDraft({ ...editDraft, values: { ...values, ...patch } });

  const parsedGlobalTargets = editDraft.rawGlobalTargets.split("\n").map((line) => line.trim()).filter(Boolean);
  const parsedProjectTargets = editDraft.rawProjectTargets.split("\n").map((line) => line.trim()).filter(Boolean);
  const canSave =
    !settings.saving &&
    parsedGlobalTargets.length > 0 &&
    parsedProjectTargets.length > 0 &&
    values.autoUpdate.intervalMinutes >= 5 &&
    values.autoUpdate.intervalMinutes <= 10080;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ padding: 24, gap: 16 }}>
      <View>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16 }}>Automatic updates</Text>
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 8, gap: 8 }}>
          <Switch
            value={values.autoUpdate.enabled}
            onValueChange={(enabled) => update({ autoUpdate: { ...values.autoUpdate, enabled } })}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
            thumbColor={theme.colors.foreground}
            ios_backgroundColor={theme.colors.border}
          />
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            Update git-sourced skills automatically
          </Text>
        </View>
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
        <View style={{ flexDirection: "row", alignItems: "center", marginTop: 8, gap: 8 }}>
          <Switch
            value={values.autoUpdate.notify}
            onValueChange={(notify) => update({ autoUpdate: { ...values.autoUpdate, notify } })}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
            thumbColor={theme.colors.foreground}
            ios_backgroundColor={theme.colors.border}
          />
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            Notify when a skill is updated
          </Text>
        </View>
      </View>
      <View>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16 }}>
          Global skills directories
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
          Relative to the home directory, one per line.
        </Text>
        <TextInput
          value={editDraft.rawGlobalTargets}
          onChangeText={(text) => setDraft({ ...editDraft, rawGlobalTargets: text })}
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
          value={editDraft.rawProjectTargets}
          onChangeText={(text) => setDraft({ ...editDraft, rawProjectTargets: text })}
          multiline
          style={{ ...inputStyle, marginTop: 4, minHeight: 60 }}
        />
      </View>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Pressable
          accessibilityRole="button"
          disabled={!canSave}
          onPress={() => {
            void settings
              .save(
                { ...values, globalTargets: parsedGlobalTargets, projectTargets: parsedProjectTargets },
                editDraft.revision,
              )
              .then((saved) => {
                if (saved) setDraft(null);
              });
          }}
          style={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: 6,
            backgroundColor: theme.colors.accent,
            opacity: canSave ? 1 : 0.4,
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
