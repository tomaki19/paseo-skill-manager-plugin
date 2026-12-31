import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, SectionList, Text, View } from "react-native";
import {
  skillAddRpc,
  skillAdoptRpc,
  skillRemoveRpc,
  skillsListRpc,
  skillSearchRpc,
  skillSetEnabledRpc,
  skillUpdateRpc,
  type SkillEntry,
  type SkillSearchResult,
} from "../shared/contracts";

type ScreenProps = PluginScreenProps;

/** The group a row is rendered in: the Global section or one workspace's section. */
type ScopeContext = { kind: "global" } | { kind: "project"; projectRoot: string };

type BadgeTone = "neutral" | "accent" | "warning";

function Badge({ label, tone = "neutral", theme }: { label: string; tone?: BadgeTone; theme: ScreenProps["theme"] }) {
  const { colors } = theme;
  // accentForeground is only readable on accent; every other badge sits on a surface.
  const textColor = {
    neutral: colors.foreground,
    accent: colors.accentForeground,
    warning: colors.statusWarning,
  }[tone];
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: tone === "accent" ? colors.accent : colors.surface2,
        marginRight: 4,
      }}
    >
      <Text style={{ color: textColor, fontSize: theme.fontSize?.sm ?? 11 }}>{label}</Text>
    </View>
  );
}

function Btn({
  title,
  onPress,
  theme,
  disabled,
  destructive,
  busy,
}: {
  title: string;
  onPress: () => void;
  theme: ScreenProps["theme"];
  disabled?: boolean;
  destructive?: boolean;
  busy?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={title}
      disabled={disabled || busy}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: disabled ? theme.colors.border : destructive ? theme.colors.statusDanger : theme.colors.border,
        opacity: disabled ? 0.4 : 1,
        marginRight: 6,
        marginTop: 4,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
        {busy ? "..." : title}
      </Text>
    </Pressable>
  );
}

function SkillRow({
  entry,
  scope,
  theme,
  onToggle,
  onUpdate,
  onRemove,
  onAdopt,
  busy,
}: {
  entry: SkillEntry;
  scope: ScopeContext;
  theme: ScreenProps["theme"];
  onToggle: (entry: SkillEntry, enabled: boolean, scope: ScopeContext) => void;
  onUpdate: (name: string) => void;
  onRemove: (entry: SkillEntry) => void;
  onAdopt: (entry: SkillEntry) => void;
  busy: boolean;
}) {
  const globalLocation = entry.locations.find((location) => location.kind === "global");
  const projectLocation =
    scope.kind === "project"
      ? entry.locations.find((location) => location.kind === "project" && location.projectRoot === scope.projectRoot)
      : undefined;

  let toggleLabel = "Enable";
  let toggleTo = true;
  if (entry.managed) {
    if (entry.scopeKind === "projects" && scope.kind === "project") {
      toggleTo = !projectLocation;
      toggleLabel = projectLocation ? "Disable here" : "Enable here";
    } else {
      toggleTo = !globalLocation;
      toggleLabel = globalLocation ? "Disable" : "Enable";
    }
  }

  return (
    <View
      style={{
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
          {entry.name}
        </Text>
        <View style={{ flexDirection: "row", marginLeft: 8, alignItems: "center" }}>
          {entry.bundled ? <Badge label="bundled" theme={theme} /> : null}
          {entry.managed ? (
            <Badge label="managed" tone="accent" theme={theme} />
          ) : (
            <Badge label="external" theme={theme} />
          )}
          {globalLocation ? <Badge label="global" theme={theme} /> : null}
          {scope.kind === "global" && !globalLocation && entry.locations.length > 0 ? (
            <Badge label="project" theme={theme} />
          ) : null}
          {entry.managed && entry.locations.length === 0 ? <Badge label="disabled" theme={theme} /> : null}
          {entry.updateState === "available" ? <Badge label="update available" tone="warning" theme={theme} /> : null}
        </View>
      </View>
      {entry.description ? (
        <Text numberOfLines={2} style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginTop: 2 }}>
          {entry.description}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
        {entry.managed ? (
          <>
            <Btn title={toggleLabel} onPress={() => onToggle(entry, toggleTo, scope)} theme={theme} disabled={busy} />
            {entry.source.kind === "git" || entry.source.kind === "local" ? (
              <Btn title="Update" onPress={() => onUpdate(entry.name)} theme={theme} disabled={busy} />
            ) : null}
          </>
        ) : entry.source.kind === "external" ? (
          <Btn
            title="Adopt to manage"
            onPress={() => onAdopt(entry)}
            theme={theme}
            disabled={busy}
          />
        ) : null}
        {entry.source.kind !== "bundled" ? (
          <Btn title="Remove" onPress={() => onRemove(entry)} theme={theme} destructive disabled={busy} />
        ) : null}
      </View>
      {entry.source.kind === "bundled" ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 11, marginTop: 2 }}>
          Bundled Paseo skill: installed and updated by Paseo itself. Paseo's own skill settings control it.
        </Text>
      ) : null}
    </View>
  );
}

function AddSkillForm({
  theme,
  projects,
  onAdd,
  busy,
}: {
  theme: ScreenProps["theme"];
  projects: Array<{ id: string; displayName: string; rootPath: string }>;
  onAdd: (input: {
    source: { kind: "git"; url: string; ref?: string; subpath?: string } | { kind: "local"; path: string };
    scope: { kind: "global" } | { kind: "projects"; projectRoots: string[] };
    overwrite: boolean;
  }) => void;
  busy: boolean;
}) {
  const [mode, setMode] = useState<"browse" | "git" | "local">("browse");
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [globalScope, setGlobalScope] = useState(false);
  const [selectedRoots, setSelectedRoots] = useState<string[]>([]);
  const [query, setQuery] = useState("");

  const searchSkills = useRpc(skillSearchRpc);
  const searchMutation = useMutation({
    mutationFn: (text: string) => searchSkills({ query: text }),
  });

  const canSubmit =
    !busy &&
    mode !== "browse" &&
    (mode === "git" ? url.trim().length > 0 : localPath.trim().length > 0) &&
    (globalScope || selectedRoots.length > 0);

  const inputStyle = {
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    fontSize: theme.fontSize?.sm ?? 12,
  } as const;

  const useResult = (result: SkillSearchResult) => {
    setMode("git");
    setUrl(result.url);
    setRef("");
    setSubpath(result.subpath ?? "");
  };

  return (
    <View style={{ padding: 12, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, marginBottom: 8 }}>
        Add a skill
      </Text>
      <View style={{ flexDirection: "row", marginBottom: 8 }}>
        {(["browse", "git", "local"] as const).map((value) => (
          <Pressable
            key={value}
            accessibilityRole="button"
            onPress={() => setMode(value)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 6,
              marginRight: 8,
              backgroundColor: mode === value ? theme.colors.accent ?? theme.colors.foreground : theme.colors.surface1,
            }}
          >
            <Text
              style={{
                color: mode === value ? theme.colors.accentForeground : theme.colors.foreground,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            >
              {value === "browse" ? "Browse" : value === "git" ? "Git repo" : "Local folder"}
            </Text>
          </Pressable>
        ))}
      </View>
      {mode === "browse" ? (
        <View>
          <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
            <TextInput
              placeholder="Search online skill inventories"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={query}
              onChangeText={setQuery}
              autoCapitalize="none"
              autoCorrect={false}
              onSubmitEditing={() => {
                if (query.trim().length > 0) searchMutation.mutate(query.trim());
              }}
              style={{ flex: 1, ...inputStyle, marginRight: 6 }}
            />
            <Btn
              title="Search"
              theme={theme}
              busy={searchMutation.isPending}
              disabled={query.trim().length === 0}
              onPress={() => searchMutation.mutate(query.trim())}
            />
          </View>
          {searchMutation.isPending ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, marginBottom: 6 }}>
              Searching…
            </Text>
          ) : null}
          {searchMutation.isError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: theme.fontSize?.sm ?? 12, marginBottom: 6 }}>
              Search failed: {(searchMutation.error as Error).message}
            </Text>
          ) : null}
          {searchMutation.data?.warnings?.length ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: theme.fontSize?.sm ?? 12, marginBottom: 6 }}>
              {searchMutation.data.warnings.join("; ")}
            </Text>
          ) : null}
          <ScrollView style={{ maxHeight: 220, flexGrow: 0 }}>
            {(searchMutation.data?.results ?? []).map((result) => (
              <View
                key={`${result.inventory}:${result.source}:${result.name}`}
                style={{
                  paddingVertical: 6,
                  borderBottomWidth: 1,
                  borderBottomColor: theme.colors.border,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
                    {result.name}
                  </Text>
                  <Btn title="Use" theme={theme} onPress={() => useResult(result)} />
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
                  {result.source}
                  {result.installs !== null ? ` · ${result.installs.toLocaleString()} installs` : ""}
                </Text>
              </View>
            ))}
            {searchMutation.isSuccess && (searchMutation.data?.results.length ?? 0) === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12, paddingVertical: 6 }}>
                No skills found. Try another query.
              </Text>
            ) : null}
          </ScrollView>
        </View>
      ) : mode === "git" ? (
        <View>
          <TextInput
            placeholder="https://github.com/owner/repo.git"
            placeholderTextColor={theme.colors.foregroundMuted}
            value={url}
            onChangeText={setUrl}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              color: theme.colors.foreground,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 6,
              paddingHorizontal: 8,
              paddingVertical: 6,
              marginBottom: 6,
              fontSize: theme.fontSize?.sm ?? 12,
            }}
          />
          <View style={{ flexDirection: "row" }}>
            <TextInput
              placeholder="Branch or tag (optional)"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={ref}
              onChangeText={setRef}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                flex: 1,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 6,
                marginRight: 6,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            />
            <TextInput
              placeholder="Subpath (optional)"
              placeholderTextColor={theme.colors.foregroundMuted}
              value={subpath}
              onChangeText={setSubpath}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                flex: 1,
                color: theme.colors.foreground,
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 6,
                fontSize: theme.fontSize?.sm ?? 12,
              }}
            />
          </View>
        </View>
      ) : (
        <TextInput
          placeholder="/absolute/path/to/skill-folder (contains SKILL.md)"
          placeholderTextColor={theme.colors.foregroundMuted}
          value={localPath}
          onChangeText={setLocalPath}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            color: theme.colors.foreground,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 6,
            paddingHorizontal: 8,
            paddingVertical: 6,
            fontSize: theme.fontSize?.sm ?? 12,
          }}
        />
      )}
      <Text
        style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, marginTop: 12, marginBottom: 6 }}
      >
        Install to
      </Text>
      <ScrollView style={{ maxHeight: 260, flexGrow: 0 }}>
        <SettingsCard>
          <SettingsSwitch
            label="Global"
            hint="Visible to every project."
            value={globalScope}
            onValueChange={setGlobalScope}
          />
          {projects.map((project) => (
            <SettingsSwitch
              key={project.id}
              label={project.displayName}
              value={selectedRoots.includes(project.rootPath)}
              onValueChange={(value) =>
                setSelectedRoots((roots) =>
                  value ? [...roots, project.rootPath] : roots.filter((root) => root !== project.rootPath),
                )
              }
            />
          ))}
        </SettingsCard>
      </ScrollView>
      {mode !== "browse" ? (
        <View style={{ flexDirection: "row", marginTop: 8 }}>
          <Btn
            title="Add skill"
            theme={theme}
            busy={busy}
            disabled={!canSubmit}
            onPress={() =>
              onAdd({
                source:
                  mode === "git"
                    ? { kind: "git", url: url.trim(), ref: ref.trim() || undefined, subpath: subpath.trim() || undefined }
                    : { kind: "local", path: localPath.trim() },
                scope: globalScope
                  ? { kind: "global" }
                  : { kind: "projects", projectRoots: selectedRoots },
                overwrite: false,
              })
            }
          />
        </View>
      ) : null}
    </View>
  );
}

interface SkillSection {
  key: string;
  title: string;
  scope: ScopeContext;
  data: SkillEntry[];
}

export function SkillsScreen({ theme }: ScreenProps) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<SkillEntry | null>(null);
  const [conflict, setConflict] = useState<{
    source: { kind: "git"; url: string; ref?: string; subpath?: string } | { kind: "local"; path: string };
    scope: { kind: "global" } | { kind: "projects"; projectRoots: string[] };
  } | null>(null);

  const listSkills = useRpc(skillsListRpc);
  const addSkill = useRpc(skillAddRpc);
  const adoptSkill = useRpc(skillAdoptRpc);
  const removeSkill = useRpc(skillRemoveRpc);
  const setEnabled = useRpc(skillSetEnabledRpc);
  const updateSkills = useRpc(skillUpdateRpc);

  const query = useQuery({
    queryKey: ["skills"],
    queryFn: () => listSkills({}),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["skills"] });

  const addMutation = useMutation({
    mutationFn: addSkill,
    onSuccess: (result) => {
      toast.show(
        result.warnings.length > 0 ? `Added ${result.name}: ${result.warnings.join("; ")}` : `Added ${result.name}`,
      );
      setShowAdd(false);
      setConflict(null);
      void invalidate();
    },
    onError: (error: Error, variables) => {
      if (error.message.includes("already exists")) setConflict(variables);
      else toast.error(error.message);
    },
  });

  const removeMutation = useMutation({
    mutationFn: removeSkill,
    onSuccess: (result) => {
      toast.show(result.warnings.length > 0 ? `Removed: ${result.warnings.join("; ")}` : "Removed");
      setConfirmRemove(null);
      void invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const toggleMutation = useMutation({
    mutationFn: setEnabled,
    onSuccess: (result) => {
      if (result.warnings.length > 0) toast.show(result.warnings.join("; "));
      void invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const updateMutation = useMutation({
    mutationFn: updateSkills,
    onSuccess: (result) => {
      const updated = result.results.filter((entry) => entry.status === "updated").length;
      const failed = result.results.filter((entry) => entry.status === "failed").length;
      if (failed > 0) toast.error(`${updated} updated, ${failed} failed`);
      else toast.show(updated > 0 ? `${updated} skill(s) updated` : "Everything up to date");
      void invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const adoptMutation = useMutation({
    mutationFn: adoptSkill,
    onSuccess: (result) => {
      toast.show(
        result.warnings.length > 0
          ? `Adopted ${result.name}: ${result.warnings.join("; ")}`
          : `Adopted ${result.name}`,
      );
      void invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const busy =
    addMutation.isPending ||
    adoptMutation.isPending ||
    removeMutation.isPending ||
    toggleMutation.isPending ||
    updateMutation.isPending;

  // Group every skill by scope: one Global section, then one section per
  // workspace. A skill linked in several places appears in each of them.
  const sections = useMemo<SkillSection[]>(() => {
    const entries = query.data?.entries ?? [];
    const projects = query.data?.projects ?? [];
    const unlocated = (entry: SkillEntry) => entry.locations.length === 0;
    const result: SkillSection[] = [
      {
        key: "global",
        title: "Global",
        scope: { kind: "global" },
        data: entries.filter(
          (entry) =>
            entry.locations.some((location) => location.kind === "global") ||
            (unlocated(entry) && (entry.scopeKind !== "projects" || !entry.managed)),
        ),
      },
    ];
    for (const project of projects) {
      result.push({
        key: project.rootPath,
        title: project.displayName,
        scope: { kind: "project", projectRoot: project.rootPath },
        data: entries.filter(
          (entry) =>
            entry.locations.some(
              (location) => location.kind === "project" && location.projectRoot === project.rootPath,
            ) || (unlocated(entry) && entry.scopeKind === "projects"),
        ),
      });
    }
    return result;
  }, [query.data]);

  const onToggle = (entry: SkillEntry, enabled: boolean, scope: ScopeContext) => {
    toggleMutation.mutate({
      name: entry.name,
      enabled,
      projectRoot: entry.scopeKind === "projects" && scope.kind === "project" ? scope.projectRoot : undefined,
      locationDirs: entry.locations.map((location) => location.dir),
    });
  };

  const onAdopt = (entry: SkillEntry) => {
    adoptMutation.mutate({ name: entry.name, path: entry.path, locationDirs: entry.locations.map((location) => location.dir) });
  };

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.xl ?? 20 }} numberOfLines={1}>
          Skills
        </Text>
        <View style={{ flexDirection: "row" }}>
          <Btn
            title="Update all"
            theme={theme}
            disabled={busy}
            onPress={() => updateMutation.mutate({})}
          />
          <Btn
            title={showAdd ? "Close" : "Add skill"}
            theme={theme}
            onPress={() => setShowAdd((value) => !value)}
          />
        </View>
      </View>
      {showAdd ? (
        <AddSkillForm
          theme={theme}
          projects={query.data?.projects ?? []}
          onAdd={(input) => addMutation.mutate(input)}
          busy={addMutation.isPending}
        />
      ) : null}
      {query.data?.warnings?.length ? (
        <Text
          style={{
            color: theme.colors.statusWarning,
            fontSize: theme.fontSize?.sm ?? 12,
            paddingHorizontal: 12,
            paddingVertical: 4,
          }}
        >
          {query.data.warnings.join("; ")}
        </Text>
      ) : null}
      {query.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>Loading skills…</Text>
      ) : query.isError ? (
        <Text style={{ color: theme.colors.statusDanger, padding: 12 }}>
          Failed to list skills: {(query.error as Error).message}
        </Text>
      ) : (
        <SectionList
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingBottom: 24 }}
          sections={sections}
          keyExtractor={(entry) => entry.path}
          renderSectionHeader={({ section }) => (
            <View
              style={{
                flexDirection: "row",
                alignItems: "baseline",
                paddingHorizontal: 12,
                paddingTop: 14,
                paddingBottom: 4,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, fontWeight: "600" }}>
                {section.title}
              </Text>
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: theme.fontSize?.sm ?? 12,
                  marginLeft: 8,
                }}
              >
                {section.data.length} skill{section.data.length === 1 ? "" : "s"}
              </Text>
            </View>
          )}
          renderItem={({ item, section }) => (
            <SkillRow
              entry={item}
              scope={section.scope}
              theme={theme}
              onToggle={onToggle}
              onUpdate={(name) => updateMutation.mutate({ names: [name] })}
              onRemove={(entry) => setConfirmRemove(entry)}
              onAdopt={onAdopt}
              busy={busy}
            />
          )}
          ListEmptyComponent={
            <Text style={{ color: theme.colors.foregroundMuted, padding: 12 }}>
              No skills found. Add one with a SKILL.md file.
            </Text>
          }
          ListFooterComponent={
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 11,
                padding: 12,
              }}
            >
              Global skills are visible to every workspace. A skill installed per workspace appears only in the
              workspaces you selected. External skills must be adopted once (copy into the plugin's store) before they
              can be toggled or updated; removing an external skill deletes its directory. Bundled Paseo skills are
              managed by Paseo itself. Auto-update runs from Settings {"->"} Plugins {"->"} Skills manager.
            </Text>
          }
        />
      )}
      {conflict ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: confirmRemove ? 96 : 0,
            padding: 12,
            backgroundColor: theme.colors.surface1,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            A managed skill with that name already exists. Replace it? Project install locations are merged so the
            skill stays visible where it is today.
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Btn
              title="Replace"
              theme={theme}
              destructive
              busy={addMutation.isPending}
              onPress={() => addMutation.mutate({ ...conflict, overwrite: true })}
            />
            <Btn title="Cancel" theme={theme} onPress={() => setConflict(null)} />
          </View>
        </View>
      ) : null}
      {confirmRemove ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            padding: 12,
            backgroundColor: theme.colors.surface1,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            Remove {confirmRemove.name}
            {confirmRemove.managed ? "" : " (external)"}?
          </Text>
          <Text
            numberOfLines={2}
            style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 11, marginTop: 2 }}
          >
            {confirmRemove.managed
              ? confirmRemove.path
              : `Deletes every copy of this skill: real folders are removed, symlinks are only unlinked. One copy is ${confirmRemove.path}.`}
          </Text>
          <View style={{ flexDirection: "row" }}>
            <Btn
              title={confirmRemove.managed ? "Remove" : "Delete permanently"}
              theme={theme}
              destructive
              busy={removeMutation.isPending}
              onPress={() =>
                removeMutation.mutate({
                  name: confirmRemove.name,
                  path: confirmRemove.managed ? confirmRemove.path : undefined,
                  locationDirs: confirmRemove.locations.map((location) => location.dir),
                  confirmExternal: !confirmRemove.managed,
                })
              }
            />
            <Btn title="Cancel" theme={theme} onPress={() => setConfirmRemove(null)} />
          </View>
        </View>
      ) : null}
    </View>
  );
}
