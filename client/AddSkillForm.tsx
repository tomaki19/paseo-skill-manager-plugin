import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsCard, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import {
  skillPopularRpc,
  skillSearchRpc,
  type ProjectSummary,
  type SkillEntry,
  type SkillSearchResult,
} from "../shared/contracts";
import { Actions, Button, inputStyle, SegmentedControl, Tag, type Theme } from "./controls";
import { describeInstalled, findInstalled, gitCandidate, isInstalledIn, lastSegment } from "./installed";

export interface AddSkillInput {
  source: { kind: "git"; url: string; ref?: string; subpath?: string } | { kind: "local"; path: string };
  scope: { kind: "global" } | { kind: "projects"; projectRoots: string[] };
  overwrite?: boolean;
}

type Mode = "browse" | "git" | "local";

const MODES = [
  { value: "browse", label: "Browse" },
  { value: "git", label: "Git repo" },
  { value: "local", label: "Local folder" },
] as const;

function Field({ label, theme, children }: { label: string; theme: Theme; children: ReactNode }) {
  return (
    <View style={{ flex: 1, gap: 6 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>{label}</Text>
      {children}
    </View>
  );
}

function ResultList({
  results,
  installed,
  theme,
  compact,
  onUse,
}: {
  results: SkillSearchResult[];
  installed: SkillEntry[];
  theme: Theme;
  compact: boolean;
  onUse: (result: SkillSearchResult) => void;
}) {
  const { colors } = theme;
  return results.map((result, index) => {
    const match = findInstalled(installed, result);
    return (
      <View
        key={`${result.inventory}:${result.source}:${result.subpath ?? ""}:${result.name}`}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingVertical: 10,
          borderTopWidth: index === 0 ? 0 : 1,
          borderTopColor: colors.border,
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text
              numberOfLines={1}
              style={{ color: colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600", flexShrink: 1 }}
            >
              {result.name}
            </Text>
            {match?.kind === "same" ? <Tag label="Installed" tone="success" theme={theme} /> : null}
            {match?.kind === "name" ? <Tag label="Same name installed" theme={theme} /> : null}
          </View>
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: theme.fontSize?.sm ?? 12 }}>
            {result.source}
            {result.installs !== null ? ` · ${result.installs.toLocaleString()} installs` : ""}
          </Text>
        </View>
        <Button
          title="Use"
          accessibilityLabel={`Use ${result.name} from ${result.source}`}
          theme={theme}
          compact={compact}
          onPress={() => onUse(result)}
        />
      </View>
    );
  });
}

/** Body of the Add skill modal: a scrolling form above a fixed action footer. */
export function AddSkillForm({
  theme,
  compact,
  projects,
  installed,
  onAdd,
  onCancel,
  busy,
  conflict,
  onDismissConflict,
}: {
  theme: Theme;
  compact: boolean;
  projects: ProjectSummary[];
  /** Every skill found on this host, to point out ones that are already there. */
  installed: SkillEntry[];
  onAdd: (input: AddSkillInput) => void;
  onCancel: () => void;
  busy: boolean;
  /** The rejected add when a managed skill with that name already exists. */
  conflict: AddSkillInput | null;
  onDismissConflict: () => void;
}) {
  const [mode, setMode] = useState<Mode>("browse");
  const [url, setUrl] = useState("");
  const [ref, setRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [globalScope, setGlobalScope] = useState(false);
  const [selectedRoots, setSelectedRoots] = useState<string[]>([]);
  const [query, setQuery] = useState("");

  const searchSkills = useRpc(skillSearchRpc);
  const search = useMutation({ mutationFn: (text: string) => searchSkills({ query: text }) });
  const listPopular = useRpc(skillPopularRpc);
  const popular = useQuery({
    queryKey: ["skills-popular"],
    queryFn: () => listPopular({}),
    staleTime: 10 * 60_000,
    retry: false,
  });
  const runSearch = () => {
    if (query.trim().length > 0 && !search.isPending) search.mutate(query.trim());
  };

  const { colors } = theme;
  const small = theme.fontSize?.sm ?? 12;
  const muted = { color: colors.foregroundMuted, fontSize: small };
  const field = inputStyle(theme, compact);
  const inputProps = {
    placeholderTextColor: colors.foregroundMuted,
    autoCapitalize: "none",
    autoCorrect: false,
  } as const;

  const canSubmit =
    (mode === "git" ? url.trim().length > 0 : localPath.trim().length > 0) && (globalScope || selectedRoots.length > 0);

  const candidate =
    mode === "git" ? gitCandidate(url, subpath) : mode === "local" ? { name: lastSegment(localPath.trim()) } : null;
  const match = candidate?.name ? findInstalled(installed, candidate) : null;

  const pickResult = (result: SkillSearchResult) => {
    setMode("git");
    setUrl(result.url);
    setRef("");
    setSubpath(result.subpath ?? "");
  };

  const submit = () =>
    onAdd({
      source:
        mode === "git"
          ? { kind: "git", url: url.trim(), ref: ref.trim() || undefined, subpath: subpath.trim() || undefined }
          : { kind: "local", path: localPath.trim() },
      scope: globalScope ? { kind: "global" } : { kind: "projects", projectRoots: selectedRoots },
      overwrite: false,
    });

  const padding = compact ? 16 : 24;

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View style={{ paddingHorizontal: padding, paddingVertical: 16, gap: 12 }}>
        <SegmentedControl options={MODES} value={mode} onValueChange={setMode} theme={theme} compact={compact} />
        {mode === "browse" ? (
          <View style={{ flexDirection: "row", gap: 8 }}>
            <TextInput
              {...inputProps}
              accessibilityLabel="Search online skills"
              placeholder="Search online skills"
              value={query}
              onChangeText={(text) => {
                setQuery(text);
                // Clearing the box brings the popular list back.
                if (text.trim().length === 0) search.reset();
              }}
              onSubmitEditing={runSearch}
              returnKeyType="search"
              style={{ ...field, flex: 1, minWidth: 0 }}
            />
            <Button
              title="Search"
              icon="Search"
              theme={theme}
              compact={compact}
              busy={search.isPending}
              disabled={query.trim().length === 0}
              onPress={runSearch}
            />
          </View>
        ) : null}
      </View>

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{ paddingHorizontal: padding, paddingBottom: 16, gap: 16 }}
        keyboardShouldPersistTaps="handled"
      >
        {mode === "browse" ? (
          search.isIdle ? (
            <View style={{ gap: 4 }}>
              <Text
                accessibilityRole="header"
                style={{ color: colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}
              >
                Popular
              </Text>
              {popular.isPending ? <Text style={muted}>Loading popular skills…</Text> : null}
              {popular.isError || popular.data?.results.length === 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                  <Text style={{ ...muted, flex: 1 }}>
                    The popular list is not available right now. You can still search.
                  </Text>
                  <Button
                    title="Try again"
                    theme={theme}
                    compact={compact}
                    busy={popular.isFetching}
                    onPress={() => void popular.refetch()}
                  />
                </View>
              ) : null}
              <View>
                <ResultList results={popular.data?.results ?? []} installed={installed} theme={theme} compact={compact} onUse={pickResult} />
              </View>
            </View>
          ) : (
            <View>
              {search.isPending ? <Text style={muted}>Searching…</Text> : null}
              {search.isError ? (
                <Text style={{ color: colors.statusDanger, fontSize: small }}>Search failed: {search.error.message}</Text>
              ) : null}
              {search.data?.warnings.length ? (
                <Text style={{ color: colors.statusWarning, fontSize: small }}>{search.data.warnings.join("; ")}</Text>
              ) : null}
              {search.data?.results.length === 0 ? <Text style={muted}>No skills found. Try another search.</Text> : null}
              <ResultList results={search.data?.results ?? []} installed={installed} theme={theme} compact={compact} onUse={pickResult} />
            </View>
          )
        ) : (
          <>
            {mode === "git" ? (
              <View style={{ gap: 12 }}>
                <Field label="Repository URL" theme={theme}>
                  <TextInput
                    {...inputProps}
                    accessibilityLabel="Repository URL"
                    placeholder="https://github.com/owner/repo.git"
                    value={url}
                    onChangeText={setUrl}
                    style={field}
                  />
                </Field>
                <View style={{ flexDirection: compact ? "column" : "row", gap: 12 }}>
                  <Field label="Branch or tag (optional)" theme={theme}>
                    <TextInput
                      {...inputProps}
                      accessibilityLabel="Branch or tag, optional"
                      placeholder="main"
                      value={ref}
                      onChangeText={setRef}
                      style={field}
                    />
                  </Field>
                  <Field label="Folder in the repo (optional)" theme={theme}>
                    <TextInput
                      {...inputProps}
                      accessibilityLabel="Folder in the repo, optional"
                      placeholder="skills/my-skill"
                      value={subpath}
                      onChangeText={setSubpath}
                      style={field}
                    />
                  </Field>
                </View>
              </View>
            ) : (
              <Field label="Folder that contains SKILL.md" theme={theme}>
                <TextInput
                  {...inputProps}
                  accessibilityLabel="Folder that contains SKILL.md"
                  placeholder="/absolute/path/to/skill"
                  value={localPath}
                  onChangeText={setLocalPath}
                  style={field}
                />
              </Field>
            )}
            {match ? (
              <View
                accessibilityLiveRegion="polite"
                style={{
                  flexDirection: "row",
                  gap: 8,
                  padding: 12,
                  borderRadius: 8,
                  backgroundColor: colors.surface2,
                }}
              >
                <Icon name="Info" size={16} color={colors.foregroundMuted} />
                <Text style={{ flex: 1, color: colors.foreground, fontSize: small }}>
                  {describeInstalled(match, projects)}
                </Text>
              </View>
            ) : null}
            <View style={{ gap: 8 }}>
              <Text style={{ color: colors.foreground, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600" }}>
                Install to
              </Text>
              <SettingsCard>
                <SettingsSwitch
                  label="Global"
                  hint={`Visible to every workspace.${isInstalledIn(match, null) ? " Already installed here." : ""}`}
                  value={globalScope}
                  onValueChange={setGlobalScope}
                />
                {projects.map((project) => (
                  <SettingsSwitch
                    key={project.id}
                    label={project.displayName}
                    hint={isInstalledIn(match, project.rootPath) ? "Already installed here." : undefined}
                    value={globalScope || selectedRoots.includes(project.rootPath)}
                    disabled={globalScope}
                    onValueChange={(value) =>
                      setSelectedRoots((roots) =>
                        value ? [...roots, project.rootPath] : roots.filter((root) => root !== project.rootPath),
                      )
                    }
                  />
                ))}
              </SettingsCard>
            </View>
          </>
        )}
      </ScrollView>

      {conflict || mode !== "browse" ? (
        <View
          style={{
            paddingHorizontal: padding,
            paddingVertical: 12,
            gap: 12,
            borderTopWidth: 1,
            borderTopColor: colors.border,
          }}
        >
          {conflict ? (
            <>
              <Text accessibilityRole="alert" style={{ color: colors.foreground, fontSize: small }}>
                A managed skill with that name already exists. Replace it? It stays installed everywhere it is today.
              </Text>
              <Actions>
                <Button title="Back" theme={theme} compact={compact} disabled={busy} onPress={onDismissConflict} />
                <Button
                  title="Replace"
                  variant="danger"
                  theme={theme}
                  compact={compact}
                  busy={busy}
                  onPress={() => onAdd({ ...conflict, overwrite: true })}
                />
              </Actions>
            </>
          ) : (
            <Actions>
              <Button title="Cancel" theme={theme} compact={compact} onPress={onCancel} />
              <Button
                title="Add skill"
                variant="primary"
                theme={theme}
                compact={compact}
                busy={busy}
                disabled={!canSubmit}
                onPress={submit}
              />
            </Actions>
          )}
        </View>
      ) : null}
    </View>
  );
}
