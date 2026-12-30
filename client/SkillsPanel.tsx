import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { FlatList, Pressable, Text, View } from "react-native";
import {
  skillAddRpc,
  skillAdoptRpc,
  skillRemoveRpc,
  skillsListRpc,
  skillSetEnabledRpc,
  skillUpdateRpc,
  type SkillEntry,
} from "../shared/contracts";

type PanelProps = PluginWorkspacePanelProps;

function Badge({ label, color, theme }: { label: string; color: string; theme: PanelProps["theme"] }) {
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 4,
        backgroundColor: color,
        opacity: 0.85,
        marginRight: 4,
      }}
    >
      <Text style={{ color: theme.colors.accentForeground, fontSize: theme.fontSize?.sm ?? 11 }}>{label}</Text>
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
  theme: PanelProps["theme"];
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
  theme,
  currentProjectRoot,
  onToggle,
  onUpdate,
  onRemove,
  onAdopt,
  busy,
}: {
  entry: SkillEntry;
  theme: PanelProps["theme"];
  currentProjectRoot: string | null;
  onToggle: (entry: SkillEntry, enabled: boolean) => void;
  onUpdate: (name: string) => void;
  onRemove: (entry: SkillEntry) => void;
  onAdopt: (entry: SkillEntry) => void;
  busy: boolean;
}) {
  const globalLocation = entry.locations.find((location) => location.kind === "global");
  const projectLocation = currentProjectRoot
    ? entry.locations.find((location) => location.kind === "project" && location.projectRoot === currentProjectRoot)
    : undefined;
  const visibleInCurrent = currentProjectRoot ? Boolean(globalLocation || projectLocation) : entry.locations.length > 0;

  let toggleLabel = "Enable";
  let toggleTo = true;
  if (entry.managed) {
    if (entry.scopeKind === "projects" && currentProjectRoot) {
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
          {entry.bundled ? <Badge label="bundled" color={theme.colors.surface2 ?? theme.colors.surface1} theme={theme} /> : null}
          {entry.managed ? (
            <Badge label="managed" color={theme.colors.accent ?? theme.colors.foreground} theme={theme} />
          ) : (
            <Badge label="external" color={theme.colors.surface2 ?? theme.colors.surface1} theme={theme} />
          )}
          {globalLocation ? <Badge label="global" color={theme.colors.foreground} theme={theme} /> : null}
          {projectLocation ? <Badge label="project" color={theme.colors.foreground} theme={theme} /> : null}
          {entry.managed && !visibleInCurrent ? <Badge label="disabled" color={theme.colors.surface2 ?? theme.colors.surface1} theme={theme} /> : null}
          {entry.updateState === "available" ? <Badge label="update available" color={theme.colors.statusWarning} theme={theme} /> : null}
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
            <Btn title={toggleLabel} onPress={() => onToggle(entry, toggleTo)} theme={theme} disabled={busy} />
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
  currentProjectRoot,
  onAdd,
  busy,
}: {
  theme: PanelProps["theme"];
  projects: Array<{ id: string; displayName: string; rootPath: string }>;
  currentProjectRoot: string | null;
  onAdd: (input: {
    source: { kind: "git"; url: string; ref?: string; subpath?: string } | { kind: "local"; path: string };
    scope: { kind: "global" } | { kind: "projects"; projectRoots: string[] };
    overwrite: boolean;
  }) => void;
  busy: boolean;
}) {
  const [mode, setMode] = useState<"git" | "local">("git");
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [globalScope, setGlobalScope] = useState(false);
  const [selectedRoots, setSelectedRoots] = useState<string[]>(currentProjectRoot ? [currentProjectRoot] : []);

  const canSubmit =
    !busy &&
    (mode === "git" ? url.trim().length > 0 : localPath.trim().length > 0) &&
    (globalScope || selectedRoots.length > 0);

  return (
    <View style={{ padding: 12, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.lg ?? 16, marginBottom: 8 }}>
        Add a skill
      </Text>
      <View style={{ flexDirection: "row", marginBottom: 8 }}>
        {(["git", "local"] as const).map((value) => (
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
              {value === "git" ? "Git repo" : "Local folder"}
            </Text>
          </Pressable>
        ))}
      </View>
      {mode === "git" ? (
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
      <View style={{ flexDirection: "row", alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12, marginRight: 8 }}>
          Install to:
        </Text>
        <Pressable
          accessibilityRole="checkbox"
          accessibilityState={{ checked: globalScope }}
          onPress={() => setGlobalScope((value) => !value)}
          style={{ flexDirection: "row", alignItems: "center", marginRight: 12 }}
        >
          <Text style={{ color: globalScope ? theme.colors.accent ?? theme.colors.foreground : theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
            {globalScope ? "[x]" : "[ ]"} Global
          </Text>
        </Pressable>
        {projects.map((project) => {
          const checked = selectedRoots.includes(project.rootPath);
          return (
            <Pressable
              key={project.id}
              accessibilityRole="checkbox"
              accessibilityState={{ checked }}
              onPress={() =>
                setSelectedRoots((roots) =>
                  checked ? roots.filter((root) => root !== project.rootPath) : [...roots, project.rootPath],
                )
              }
              style={{ marginRight: 12 }}
            >
              <Text style={{ color: checked ? theme.colors.accent ?? theme.colors.foreground : theme.colors.foreground, fontSize: theme.fontSize?.sm ?? 12 }}>
                {checked ? "[x]" : "[ ]"} {project.displayName}
              </Text>
            </Pressable>
          );
        })}
      </View>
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
    </View>
  );
}

export function SkillsPanel({ theme, layout, workspaceId, tab }: PanelProps) {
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
    queryKey: ["skills", workspaceId],
    queryFn: () => listSkills({ workspaceId }),
  });

  const projectLabel = useMemo(() => {
    const root = query.data?.currentProjectRoot ?? null;
    const project = query.data?.projects.find((entry) => entry.rootPath === root);
    return project?.displayName ?? null;
  }, [query.data]);

  void tab;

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

  const currentRoot = query.data?.currentProjectRoot ?? null;

  const sections = useMemo(() => {
    const entries = query.data?.entries ?? [];
    const here = entries.filter(
      (entry) =>
        entry.locations.some((location) => location.kind === "global") ||
        (currentRoot !== null &&
          entry.locations.some((location) => location.kind === "project" && location.projectRoot === currentRoot)) ||
        (!entry.managed && entry.locations.length === 0),
    );
    const elsewhere = entries.filter((entry) => !here.includes(entry));
    return { here, elsewhere };
  }, [query.data, currentRoot]);

  const onToggle = (entry: SkillEntry, enabled: boolean) => {
    toggleMutation.mutate({
      name: entry.name,
      enabled,
      projectRoot: entry.scopeKind === "projects" ? (currentRoot ?? undefined) : undefined,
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
          Skills{projectLabel ? ` · ${projectLabel}` : ""}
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
          currentProjectRoot={currentRoot}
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
        <FlatList
          style={{ flex: 1 }}
          contentContainerStyle={{ paddingBottom: 24 }}
          data={[...(sections.here ?? []), ...(sections.elsewhere ?? [])]}
          keyExtractor={(entry) => entry.path}
          renderItem={({ item }) => (
            <SkillRow
              entry={item}
              theme={theme}
              currentProjectRoot={currentRoot}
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
              Global skills are visible to every project. A skill installed per project appears only in the projects
              you selected. External skills must be adopted once (copy into the plugin's store) before they can be
              toggled or updated; removing an external skill deletes its directory. Bundled Paseo skills are managed
              by Paseo itself. Auto-update runs from Settings {"->"} Plugins {"->"} Skills manager.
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
