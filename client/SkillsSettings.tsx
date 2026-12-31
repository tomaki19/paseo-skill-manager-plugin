import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { skillsSettingsDefinition, type SkillsSettings } from "../shared/settings";

interface Draft {
  values: SkillsSettings;
  /** The revision the draft was captured against; Save validates against it. */
  revision: string;
  rawGlobalTargets: string;
  rawProjectTargets: string;
  rawInventories: string;
}

export function SkillsSettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(skillsSettingsDefinition);
  const [draft, setDraft] = useState<Draft | null>(null);
  // SettingsInput owns its text, so a reset has to remount it.
  const [resetCount, setResetCount] = useState(0);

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
      <View>
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading settings…</Text>
      </View>
    );
  }
  if (settings.status === "error") {
    return (
      <View>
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
      <View>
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
      rawInventories: settings.values.inventories.join("\n"),
    };
  const { values } = editDraft;
  const update = (patch: Partial<SkillsSettings>) =>
    setDraft({ ...editDraft, values: { ...values, ...patch } });

  const parsedGlobalTargets = editDraft.rawGlobalTargets.split("\n").map((line) => line.trim()).filter(Boolean);
  const parsedProjectTargets = editDraft.rawProjectTargets.split("\n").map((line) => line.trim()).filter(Boolean);
  const parsedInventories = editDraft.rawInventories.split("\n").map((line) => line.trim()).filter(Boolean);
  const canSave =
    !settings.saving &&
    parsedGlobalTargets.length > 0 &&
    parsedProjectTargets.length > 0 &&
    parsedInventories.length > 0 &&
    values.autoUpdate.intervalMinutes >= 5 &&
    values.autoUpdate.intervalMinutes <= 10080;

  return (
    <View style={{ gap: 16 }}>
      <SettingsSection title="Automatic updates">
        <SettingsCard>
          <SettingsSwitch
            label="Update skills automatically"
            hint="Checks skills installed from Git and applies new versions."
            value={values.autoUpdate.enabled}
            onValueChange={(enabled) => update({ autoUpdate: { ...values.autoUpdate, enabled } })}
          />
          <SettingsInput
            key={`${editDraft.revision}:${resetCount}`}
            label="Update interval"
            hint="Minutes between checks, from 5 to 10080."
            initialValue={String(values.autoUpdate.intervalMinutes)}
            onChangeText={(text) =>
              update({
                autoUpdate: { ...values.autoUpdate, intervalMinutes: Number.parseInt(text, 10) || 0 },
              })
            }
          />
          <SettingsSwitch
            label="Notify about updates"
            hint="Sends a notification when a skill is updated."
            value={values.autoUpdate.notify}
            onValueChange={(notify) => update({ autoUpdate: { ...values.autoUpdate, notify } })}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Global skills directories">
        <SettingsCard>
          <View style={{ padding: 16, gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              Relative to the home directory, one per line.
            </Text>
            <TextInput
              accessibilityLabel="Global skills directories"
              value={editDraft.rawGlobalTargets}
              onChangeText={(text) => setDraft({ ...editDraft, rawGlobalTargets: text })}
              multiline
              style={{ ...inputStyle, minHeight: 72 }}
            />
          </View>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Project skills directories">
        <SettingsCard>
          <View style={{ padding: 16, gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              Relative to each project root, one per line.
            </Text>
            <TextInput
              accessibilityLabel="Project skills directories"
              value={editDraft.rawProjectTargets}
              onChangeText={(text) => setDraft({ ...editDraft, rawProjectTargets: text })}
              multiline
              style={{ ...inputStyle, minHeight: 72 }}
            />
          </View>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Online skill inventories">
        <SettingsCard>
          <View style={{ padding: 16, gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              Searched by the skill browser, one base URL per line. Each must expose &lt;url&gt;/api/search?q=.
            </Text>
            <TextInput
              accessibilityLabel="Online skill inventories"
              value={editDraft.rawInventories}
              onChangeText={(text) => setDraft({ ...editDraft, rawInventories: text })}
              multiline
              style={{ ...inputStyle, minHeight: 48 }}
            />
          </View>
        </SettingsCard>
      </SettingsSection>
      <View style={{ flexDirection: "row", gap: 12 }}>
        <Pressable
          accessibilityRole="button"
          disabled={!canSave}
          onPress={() => {
            void settings
              .save(
                {
                  ...values,
                  globalTargets: parsedGlobalTargets,
                  projectTargets: parsedProjectTargets,
                  inventories: parsedInventories,
                },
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
            void settings.reset().then(() => {
              setDraft(null);
              setResetCount((count) => count + 1);
            });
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
    </View>
  );
}
