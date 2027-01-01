import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Loading, Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { SectionList, Text, View } from "react-native";
import {
  skillAddRpc,
  skillAdoptRpc,
  skillRemoveRpc,
  skillsListRpc,
  skillSetEnabledRpc,
  skillUpdateRpc,
  type SkillEntry,
} from "../shared/contracts";
import { AddSkillForm, type AddSkillInput } from "./AddSkillForm";
import { Actions, Button, ReducedMotionProvider, Switch, Tag, type Theme } from "./controls";
import { sourceLabel } from "./installed";

/** The group a row is rendered in: the Global section or one workspace's section. */
type ScopeContext = { kind: "global" } | { kind: "project"; projectRoot: string };

/** The one row action in flight, so only that row shows progress. */
type PendingAction =
  | { kind: "toggle"; rowKey: string; enabled: boolean }
  | { kind: "update" | "adopt"; rowKey: string };

const CONTENT_WIDTH = 880;

function isEnabledIn(entry: SkillEntry, scope: ScopeContext): boolean {
  if (entry.scopeKind === "projects" && scope.kind === "project") {
    return entry.locations.some(
      (location) => location.kind === "project" && location.projectRoot === scope.projectRoot,
    );
  }
  return entry.locations.some((location) => location.kind === "global");
}

function SkillRow({
  entry,
  scope,
  theme,
  compact,
  first,
  last,
  pending,
  blocked,
  onToggle,
  onUpdate,
  onRemove,
  onAdopt,
}: {
  entry: SkillEntry;
  scope: ScopeContext;
  theme: Theme;
  compact: boolean;
  first: boolean;
  last: boolean;
  /** This row's own action in flight. */
  pending: PendingAction | null;
  blocked: boolean;
  onToggle: (enabled: boolean) => void;
  onUpdate: () => void;
  onRemove: () => void;
  onAdopt: () => void;
}) {
  const { colors } = theme;
  const common = { theme, compact, blocked } as const;
  const isGlobal = entry.locations.some((location) => location.kind === "global");
  const canUpdate = entry.managed && (entry.source.kind === "git" || entry.source.kind === "local");
  const updateAvailable = entry.updateState === "available";

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: compact ? 8 : 16,
        paddingVertical: 10,
        paddingLeft: 16,
        paddingRight: 12,
        backgroundColor: colors.surface1,
        borderColor: colors.border,
        borderWidth: 1,
        borderTopWidth: first ? 1 : 0,
        borderTopLeftRadius: first ? 8 : 0,
        borderTopRightRadius: first ? 8 : 0,
        borderBottomLeftRadius: last ? 8 : 0,
        borderBottomRightRadius: last ? 8 : 0,
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 8, rowGap: 2 }}>
          <Text
            numberOfLines={1}
            style={{ color: colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600", flexShrink: 1 }}
          >
            {entry.name}
          </Text>
          {!entry.managed && !entry.bundled ? <Tag label="External" theme={theme} /> : null}
          {scope.kind === "project" && isGlobal ? <Tag label="Also global" theme={theme} /> : null}
          {updateAvailable ? <Tag label="Update available" tone="warning" theme={theme} /> : null}
        </View>
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
        >
          {sourceLabel(entry)}
        </Text>
        {entry.description ? (
          <Text
            numberOfLines={compact ? 1 : 2}
            style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}
          >
            {entry.description}
          </Text>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
        {entry.source.kind === "bundled" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: compact ? 40 : 32 }}>
            <Icon name="Lock" size={14} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
              {compact ? "Paseo" : "Managed by Paseo"}
            </Text>
          </View>
        ) : (
          <>
            {canUpdate ? (
              <Button
                {...common}
                title="Update"
                accessibilityLabel={`Update ${entry.name}`}
                icon="RefreshCw"
                iconOnly={!updateAvailable || compact}
                variant={updateAvailable ? "secondary" : "ghost"}
                busy={pending?.kind === "update"}
                onPress={onUpdate}
              />
            ) : null}
            <Button
              {...common}
              title="Remove"
              accessibilityLabel={`Remove ${entry.name}`}
              icon="Trash2"
              iconOnly
              variant="ghost"
              onPress={onRemove}
            />
            {!entry.managed && entry.source.kind === "external" ? (
              <Button
                {...common}
                title="Adopt"
                accessibilityLabel={`Adopt ${entry.name} to manage it here`}
                busy={pending?.kind === "adopt"}
                onPress={onAdopt}
              />
            ) : null}
            {entry.managed ? (
              <Switch
                {...common}
                label={scope.kind === "project" ? `${entry.name} enabled in this workspace` : `${entry.name} enabled`}
                value={pending?.kind === "toggle" ? pending.enabled : isEnabledIn(entry, scope)}
                onValueChange={onToggle}
              />
            ) : null}
          </>
        )}
      </View>
    </View>
  );
}

interface SkillSection {
  key: string;
  title: string;
  scope: ScopeContext;
  data: SkillEntry[];
}

export function SkillsScreen(props: PluginScreenProps) {
  return (
    <ReducedMotionProvider>
      <SkillsManager {...props} />
    </ReducedMotionProvider>
  );
}

function SkillsManager({ theme, layout }: PluginScreenProps) {
  const { compact } = layout;
  const toast = useToast();
  const queryClient = useQueryClient();
  const [showAdd, setShowAdd] = useState(false);
  // The entry outlives `removeOpen` so the dialog keeps its text while it closes.
  const [removeTarget, setRemoveTarget] = useState<SkillEntry | null>(null);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [conflict, setConflict] = useState<AddSkillInput | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  // Rows switched off in this visit stay listed, so the switch can be flipped back.
  const [keptRows, setKeptRows] = useState<ReadonlySet<string>>(new Set());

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
      setRemoveOpen(false);
      void invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
  });

  const toggleMutation = useMutation({
    mutationFn: setEnabled,
    onSuccess: (result) => {
      if (result.warnings.length > 0) toast.show(result.warnings.join("; "));
      return invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
    onSettled: () => setPending(null),
  });

  const updateMutation = useMutation({
    mutationFn: updateSkills,
    onSuccess: (result) => {
      const updated = result.results.filter((entry) => entry.status === "updated").length;
      const failed = result.results.filter((entry) => entry.status === "failed").length;
      if (failed > 0) toast.error(`${updated} updated, ${failed} failed`);
      else toast.show(updated > 0 ? `${updated} skill(s) updated` : "Everything up to date");
      return invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
    onSettled: () => setPending(null),
  });

  const adoptMutation = useMutation({
    mutationFn: adoptSkill,
    onSuccess: (result) => {
      toast.show(
        result.warnings.length > 0
          ? `Adopted ${result.name}: ${result.warnings.join("; ")}`
          : `Adopted ${result.name}`,
      );
      return invalidate();
    },
    onError: (error: Error) => toast.error(error.message),
    onSettled: () => setPending(null),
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
            ) ||
            (entry.scopeKind === "projects" &&
              (unlocated(entry) || keptRows.has(`${project.rootPath}:${entry.path}`))),
        ),
      });
    }
    return result;
  }, [query.data, keptRows]);

  const entries = query.data?.entries ?? [];
  const updateCount = entries.filter((entry) => entry.updateState === "available").length;
  const hasManaged = entries.some((entry) => entry.managed);

  const onToggle = (entry: SkillEntry, enabled: boolean, scope: ScopeContext, rowKey: string) => {
    setPending({ kind: "toggle", rowKey, enabled });
    if (!enabled) setKeptRows((rows) => new Set(rows).add(rowKey));
    toggleMutation.mutate({
      name: entry.name,
      enabled,
      projectRoot: entry.scopeKind === "projects" && scope.kind === "project" ? scope.projectRoot : undefined,
      locationDirs: entry.locations.map((location) => location.dir),
    });
  };

  const onAdopt = (entry: SkillEntry, rowKey: string) => {
    setPending({ kind: "adopt", rowKey });
    adoptMutation.mutate({
      name: entry.name,
      path: entry.path,
      locationDirs: entry.locations.map((location) => location.dir),
    });
  };

  const closeAdd = () => {
    setShowAdd(false);
    setConflict(null);
  };

  const small = theme.fontSize?.sm ?? 12;
  const gutter = compact ? 12 : 24;
  const column = { width: "100%", maxWidth: CONTENT_WIDTH, alignSelf: "center", paddingHorizontal: gutter } as const;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View style={{ borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
        <View style={{ ...column, flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10 }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: theme.colors.foregroundMuted, fontSize: small }}>
            {query.data
              ? `${entries.length} skill${entries.length === 1 ? "" : "s"}${
                  updateCount > 0 ? ` · ${updateCount} update${updateCount === 1 ? "" : "s"} available` : ""
                }`
              : ""}
          </Text>
          <Actions>
            <Button
              title="Update all"
              icon="RefreshCw"
              iconOnly={compact}
              theme={theme}
              compact={compact}
              busy={updateMutation.isPending && pending === null}
              blocked={busy}
              disabled={!hasManaged}
              onPress={() => updateMutation.mutate({})}
            />
            <Button
              title="Add skill"
              icon="Plus"
              variant="primary"
              theme={theme}
              compact={compact}
              onPress={() => setShowAdd(true)}
            />
          </Actions>
        </View>
      </View>

      {query.data?.warnings.length ? (
        <Text style={{ ...column, color: theme.colors.statusWarning, fontSize: small, paddingTop: 12 }}>
          {query.data.warnings.join("; ")}
        </Text>
      ) : null}

      {query.isLoading ? (
        <Loading />
      ) : query.isError ? (
        <View style={{ ...column, paddingTop: 24, gap: 12, alignItems: "flex-start" }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: small }}>
            Could not list skills: {query.error.message}
          </Text>
          <Button
            title="Try again"
            theme={theme}
            compact={compact}
            busy={query.isFetching}
            onPress={() => void query.refetch()}
          />
        </View>
      ) : (
        <SectionList
          style={{ flex: 1 }}
          contentContainerStyle={{ ...column, paddingBottom: 32 }}
          sections={sections}
          stickySectionHeadersEnabled={false}
          keyExtractor={(entry) => entry.path}
          renderSectionHeader={({ section }) => (
            <View
              style={{ flexDirection: "row", alignItems: "baseline", gap: 8, paddingTop: 24, paddingBottom: 8 }}
            >
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize?.base ?? 14,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {section.title}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: small }}>
                {section.data.length === 0 ? "No skills" : section.data.length}
              </Text>
            </View>
          )}
          renderItem={({ item, index, section }) => {
            const rowKey = `${section.key}:${item.path}`;
            return (
              <SkillRow
                entry={item}
                scope={section.scope}
                theme={theme}
                compact={compact}
                first={index === 0}
                last={index === section.data.length - 1}
                pending={pending?.rowKey === rowKey ? pending : null}
                blocked={busy}
                onToggle={(enabled) => onToggle(item, enabled, section.scope, rowKey)}
                onUpdate={() => {
                  setPending({ kind: "update", rowKey });
                  updateMutation.mutate({ names: [item.name] });
                }}
                onRemove={() => {
                  setRemoveTarget(item);
                  setRemoveOpen(true);
                }}
                onAdopt={() => onAdopt(item, rowKey)}
              />
            );
          }}
          ListFooterComponent={
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: small, paddingTop: 24 }}>
              Adopt an external skill to switch it on or off and update it here. Automatic updates are in Settings
              {" → "}Plugins{" → "}Skills manager.
            </Text>
          }
        />
      )}

      <Modal title="Add skill" open={showAdd} onOpenChange={(open) => (open ? setShowAdd(true) : closeAdd())}>
        <Modal.Content scrollable={false} contentContainerStyle={{ flex: 1, minHeight: 0, padding: 0, gap: 0 }}>
          <AddSkillForm
            theme={theme}
            compact={compact}
            projects={query.data?.projects ?? []}
            installed={entries}
            onAdd={(input) => addMutation.mutate(input)}
            onCancel={closeAdd}
            busy={addMutation.isPending}
            conflict={conflict}
            onDismissConflict={() => setConflict(null)}
          />
        </Modal.Content>
      </Modal>

      <Modal title={`Remove ${removeTarget?.name ?? "skill"}?`} open={removeOpen} onOpenChange={setRemoveOpen}>
        <Modal.Content>
          {removeTarget ? (
            <>
              <Text style={{ color: theme.colors.foreground, fontSize: theme.fontSize?.base ?? 14 }}>
                {removeTarget.managed
                  ? "This removes the skill from every place it is installed."
                  : "This permanently deletes every copy of this skill. Real folders are deleted; symlinks are only unlinked."}
              </Text>
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: small }}>
                {removeTarget.path}
              </Text>
              <Actions>
                <Button title="Cancel" theme={theme} compact={compact} onPress={() => setRemoveOpen(false)} />
                <Button
                  title={removeTarget.managed ? "Remove" : "Delete permanently"}
                  variant="danger"
                  theme={theme}
                  compact={compact}
                  busy={removeMutation.isPending}
                  onPress={() =>
                    removeMutation.mutate({
                      name: removeTarget.name,
                      path: removeTarget.managed ? removeTarget.path : undefined,
                      locationDirs: removeTarget.locations.map((location) => location.dir),
                      confirmExternal: !removeTarget.managed,
                    })
                  }
                />
              </Actions>
            </>
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
