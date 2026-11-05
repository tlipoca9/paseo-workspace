import { useState, type ComponentProps, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  Text,
  View,
  type AccessibilityRole,
  type AccessibilityState,
  type StyleProp,
  type TextProps,
  type ViewStyle,
} from "react-native";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { monoText, palette, radius, styles, type Theme, type Tone } from "./theme";

export function Copy({
  theme,
  variant = "body",
  muted = false,
  style,
  ...props
}: TextProps & {
  theme: Theme;
  variant?: "title" | "heading" | "body" | "caption" | "label" | "code";
  muted?: boolean;
}) {
  return (
    <Text
      {...(variant === "code" ? monoText : {})}
      {...props}
      style={[
        styles.text,
        styles[variant],
        {
          color: muted ? theme.colors.foregroundMuted : theme.colors.foreground,
        },
        style,
      ]}
    />
  );
}

export function Card({
  children,
  theme,
  style,
}: {
  children: ReactNode;
  theme: Theme;
  style?: StyleProp<ViewStyle>;
}) {
  const c = palette(theme);
  return (
    <View style={[styles.card, { backgroundColor: c.card, borderColor: c.borderSubtle }, style]}>
      {children}
    </View>
  );
}

export function Inset({
  children,
  theme,
  tone = "neutral",
  style,
}: {
  children: ReactNode;
  theme: Theme;
  tone?: Tone;
  style?: StyleProp<ViewStyle>;
}) {
  const c = palette(theme);
  return (
    <View
      style={[
        styles.inset,
        {
          backgroundColor: tone === "neutral" ? c.inset : c.tones[tone].background,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function SectionHeading({
  title,
  count,
  icon,
  theme,
  children,
}: {
  title: string;
  count?: number;
  icon?: string;
  theme: Theme;
  children?: ReactNode;
}) {
  return (
    <View style={[styles.row, styles.between]}>
      <View style={[styles.row, styles.grow]}>
        {icon ? <Icon name={icon} size={16} color={theme.colors.foregroundMuted} /> : null}
        <Copy theme={theme} variant="heading" accessibilityRole="header">
          {title}
        </Copy>
        {count !== undefined ? (
          <Copy theme={theme} variant="caption" muted>
            {count}
          </Copy>
        ) : null}
      </View>
      {children}
    </View>
  );
}

export function Badge({
  label,
  theme,
  tone = "neutral",
  icon,
}: {
  label: string;
  theme: Theme;
  tone?: Tone;
  icon?: string;
}) {
  const c = palette(theme);
  return (
    <View style={[styles.badge, { backgroundColor: c.tones[tone].background }]}>
      {icon ? <Icon name={icon} size={12} color={c.tones[tone].icon} /> : null}
      <Copy theme={theme} variant="label">
        {label}
      </Copy>
    </View>
  );
}

export function StatusBadge({
  status,
  label,
  theme,
}: {
  status: string;
  label: string;
  theme: Theme;
}) {
  const [tone, icon]: [Tone, string] = [
    "completed",
    "passed",
    "pass",
    "resolved",
    "delivered",
  ].includes(status)
    ? ["success", "CircleCheck"]
    : ["failed", "error", "unavailable", "reject"].includes(status)
      ? ["danger", "CircleAlert"]
      : [
            "staged",
            "revision_requested",
            "needs_revision",
            "permission",
            "queued",
            "unknown",
          ].includes(status)
        ? ["warning", "Clock3"]
        : ["running", "in_progress", "claimed", "initializing"].includes(status)
          ? ["accent", "CircleDot"]
          : ["cancelled", "discarded", "closed"].includes(status)
            ? ["neutral", "CircleMinus"]
            : ["neutral", "Circle"];
  return <Badge theme={theme} label={label} tone={tone} icon={icon} />;
}

export function Action({
  children,
  onPress,
  theme,
  variant = "secondary",
  disabled = false,
  busy = false,
  icon,
  accessibilityRole = "button",
  accessibilityState,
}: {
  children: string;
  onPress(): void;
  theme: Theme;
  variant?: "primary" | "secondary" | "quiet" | "danger";
  disabled?: boolean;
  busy?: boolean;
  icon?: string;
  accessibilityRole?: AccessibilityRole;
  accessibilityState?: AccessibilityState;
}) {
  const c = palette(theme);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const primary = variant === "primary";
  const quiet = variant === "quiet" || variant === "danger";
  const checked = accessibilityRole === "radio" && accessibilityState?.checked === true;
  const color = primary ? c.accentForeground : c.foreground;
  return (
    <Pressable
      accessibilityRole={accessibilityRole}
      accessibilityLabel={children}
      aria-checked={accessibilityRole === "radio" ? accessibilityState?.checked : undefined}
      accessibilityState={{
        ...accessibilityState,
        disabled: disabled || busy,
        busy,
      }}
      disabled={disabled || busy}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={({ pressed }) => [
        styles.action,
        {
          borderColor: focused || primary || checked ? c.accent : quiet ? "transparent" : c.border,
          backgroundColor: primary
            ? c.accent
            : checked
              ? c.tones.accent.background
              : pressed || hovered
                ? c.hover
                : quiet
                  ? "transparent"
                  : c.inset,
          opacity: disabled || busy ? 0.5 : pressed ? 0.75 : 1,
        },
      ]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={color} />
      ) : icon ? (
        <Icon
          name={icon}
          size={14}
          color={primary ? color : variant === "danger" ? c.statusDanger : c.foregroundMuted}
        />
      ) : null}
      <Copy theme={theme} variant="label" style={{ color }}>
        {children}
      </Copy>
    </Pressable>
  );
}

export function Field({
  label,
  help,
  theme,
  code = false,
  style,
  onFocus,
  onBlur,
  ...input
}: ComponentProps<typeof TextInput> & {
  label: string;
  help?: string;
  theme: Theme;
  code?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const c = palette(theme);
  return (
    <View style={styles.group}>
      <Copy theme={theme} variant="label">
        {label}
      </Copy>
      <TextInput
        {...input}
        {...(code ? monoText : {})}
        accessibilityLabel={label}
        placeholderTextColor={c.foregroundMuted}
        onFocus={(event) => {
          setFocused(true);
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          onBlur?.(event);
        }}
        style={[
          styles.input,
          input.multiline && styles.multiline,
          code && styles.code,
          {
            color: c.foreground,
            backgroundColor: c.surface0,
            borderColor: focused ? c.accent : c.border,
          },
          style,
        ]}
      />
      {help ? (
        <Copy theme={theme} variant="caption" muted>
          {help}
        </Copy>
      ) : null}
    </View>
  );
}

export function Notice({
  children,
  theme,
  tone = "neutral",
  title,
  action,
}: {
  children?: ReactNode;
  theme: Theme;
  tone?: Tone;
  title?: string;
  action?: ReactNode;
}) {
  const c = palette(theme);
  const icon =
    tone === "danger"
      ? "CircleAlert"
      : tone === "warning"
        ? "Clock3"
        : tone === "success"
          ? "CircleCheck"
          : "Info";
  return (
    <Inset theme={theme} tone={tone}>
      <View
        accessibilityRole={tone === "danger" || tone === "warning" ? "alert" : undefined}
        style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}
      >
        <Icon name={icon} size={16} color={c.tones[tone].icon} />
        <View style={[styles.group, styles.grow]}>
          {title ? (
            <Copy theme={theme} variant="label">
              {title}
            </Copy>
          ) : null}
          {children ? (
            <Copy theme={theme} selectable>
              {children}
            </Copy>
          ) : null}
        </View>
      </View>
      {action}
    </Inset>
  );
}

export function Progress({
  completed,
  total,
  label,
  theme,
}: {
  completed: number;
  total: number;
  label: string;
  theme: Theme;
}) {
  const c = palette(theme);
  return (
    <View style={styles.group}>
      <Copy theme={theme} variant="caption" muted>
        {label}
      </Copy>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel={label}
        accessibilityValue={{ min: 0, max: total, now: completed }}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={completed}
        style={{
          height: 6,
          borderRadius: radius.block,
          backgroundColor: c.inset,
          overflow: "hidden",
        }}
      >
        <View
          style={{
            height: "100%",
            width: `${total ? (completed / total) * 100 : 0}%`,
            backgroundColor: c.statusSuccess,
            borderRadius: radius.block,
          }}
        />
      </View>
    </View>
  );
}
