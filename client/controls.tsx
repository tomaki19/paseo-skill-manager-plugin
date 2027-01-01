import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Platform,
  Pressable,
  Text,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";

export type Theme = PluginScreenProps["theme"];

const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";

/** Transitions exist only on web; native applies the same states instantly. */
function transition(properties: string, duration: string, easing: string): ViewStyle {
  if (Platform.OS !== "web") return {};
  return {
    transitionProperty: properties,
    transitionDuration: duration,
    transitionTimingFunction: easing,
  } as unknown as ViewStyle;
}

const ReducedMotionContext = createContext(false);

export function ReducedMotionProvider({ children }: { children: ReactNode }) {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((value) => {
        if (active) setReduced(value);
      })
      .catch(() => {});
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduced);
    return () => {
      active = false;
      subscription?.remove();
    };
  }, []);
  return <ReducedMotionContext.Provider value={reduced}>{children}</ReducedMotionContext.Provider>;
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

interface ButtonProps {
  title: string;
  onPress: () => void;
  theme: Theme;
  variant?: ButtonVariant;
  icon?: string;
  /** Shows only the icon; `title` stays the accessible name. */
  iconOnly?: boolean;
  /** Spoken name when `title` alone is ambiguous, e.g. in a list of rows. */
  accessibilityLabel?: string;
  compact?: boolean;
  /** Unavailable: dimmed. */
  disabled?: boolean;
  /** Ignores presses while other work runs, without dimming the whole list. */
  blocked?: boolean;
  /** This button's own work is running. */
  busy?: boolean;
}

export function Button({
  title,
  onPress,
  theme,
  variant = "secondary",
  icon,
  iconOnly = false,
  accessibilityLabel,
  compact = false,
  disabled = false,
  blocked = false,
  busy = false,
}: ButtonProps) {
  const reduced = useContext(ReducedMotionContext);
  const [hovered, setHovered] = useState(false);
  const { colors } = theme;
  const inactive = disabled || blocked || busy;
  const highlighted = hovered && !inactive;
  const size = compact ? 40 : 32;

  const foreground = {
    primary: colors.accentForeground,
    secondary: colors.foreground,
    ghost: highlighted ? colors.foreground : colors.foregroundMuted,
    danger: colors.statusDanger,
  }[variant];
  const background = {
    primary: colors.accent,
    secondary: highlighted ? colors.surface2 : "transparent",
    ghost: highlighted ? colors.surface2 : "transparent",
    danger: highlighted ? colors.surface2 : "transparent",
  }[variant];
  const borderColor = {
    primary: colors.accent,
    secondary: colors.border,
    ghost: "transparent",
    danger: colors.statusDanger,
  }[variant];

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityState={{ disabled: inactive, busy }}
      disabled={inactive}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        flexShrink: 0,
        height: size,
        width: iconOnly ? size : undefined,
        paddingHorizontal: iconOnly ? 0 : 12,
        borderRadius: 6,
        borderWidth: 1,
        borderColor,
        backgroundColor: background,
        opacity: disabled ? 0.4 : variant === "primary" && highlighted ? 0.9 : 1,
        transform: [{ scale: pressed && !reduced ? 0.97 : 1 }],
        ...transition("transform, background-color, opacity", "160ms, 120ms, 120ms", `${EASE_OUT}, ease, ease`),
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={foreground} />
      ) : icon ? (
        <Icon name={icon} size={16} color={foreground} />
      ) : null}
      {iconOnly ? null : (
        <Text numberOfLines={1} style={{ color: foreground, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "500" }}>
          {title}
        </Text>
      )}
    </Pressable>
  );
}

export function Switch({
  label,
  value,
  onValueChange,
  theme,
  compact = false,
  blocked = false,
}: {
  label: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  theme: Theme;
  compact?: boolean;
  blocked?: boolean;
}) {
  const reduced = useContext(ReducedMotionContext);
  const { colors } = theme;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled: blocked }}
      aria-checked={value}
      disabled={blocked}
      onPress={() => onValueChange(!value)}
      style={{ height: compact ? 40 : 32, justifyContent: "center", paddingLeft: 8, flexShrink: 0 }}
    >
      <View
        style={{
          width: 36,
          height: 20,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: value ? colors.accent : colors.foregroundMuted,
          backgroundColor: value ? colors.accent : "transparent",
          justifyContent: "center",
          ...transition("background-color, border-color", "160ms", "ease"),
        }}
      >
        <View
          style={{
            width: 14,
            height: 14,
            borderRadius: 7,
            backgroundColor: value ? colors.accentForeground : colors.foregroundMuted,
            transform: [{ translateX: value ? 18 : 2 }],
            ...transition(
              reduced ? "background-color" : "transform, background-color",
              "160ms",
              reduced ? "ease" : `${EASE_OUT}, ease`,
            ),
          }}
        />
      </View>
    </Pressable>
  );
}

export function Tag({ label, tone = "neutral", theme }: { label: string; tone?: "neutral" | "success" | "warning"; theme: Theme }) {
  const color = {
    neutral: theme.colors.foregroundMuted,
    success: theme.colors.statusSuccess,
    warning: theme.colors.statusWarning,
  }[tone];
  return (
    <View
      style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, backgroundColor: theme.colors.surface2, flexShrink: 0 }}
    >
      <Text
        style={{
          color,
          fontSize: theme.fontSize?.sm ?? 12,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

export function SegmentedControl<Value extends string>({
  options,
  value,
  onValueChange,
  theme,
  compact = false,
}: {
  options: readonly { value: Value; label: string }[];
  value: Value;
  onValueChange: (value: Value) => void;
  theme: Theme;
  compact?: boolean;
}) {
  const { colors } = theme;
  return (
    <View
      accessibilityRole="tablist"
      style={{ flexDirection: "row", padding: 2, gap: 2, borderRadius: 8, backgroundColor: colors.surface2 }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            aria-selected={selected}
            onPress={() => onValueChange(option.value)}
            style={{
              flex: 1,
              height: compact ? 36 : 28,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 6,
              backgroundColor: selected ? colors.surface0 : "transparent",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: selected ? colors.foreground : colors.foregroundMuted,
                fontSize: theme.fontSize?.sm ?? 12,
                fontWeight: "500",
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/** Trailing action row: the main action sits last, at the right edge. */
export function Actions({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>{children}</View>;
}

export function inputStyle(theme: Theme, compact = false): TextStyle {
  return {
    color: theme.colors.foreground,
    backgroundColor: theme.colors.surface0,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: 6,
    minHeight: compact ? 40 : 32,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: theme.fontSize?.sm ?? 12,
  };
}
