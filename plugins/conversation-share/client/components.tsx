import { useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  Text,
  TextInput,
  View,
  type TextInputProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { palette, radius, styles, type Theme } from "./theme";

export type { Theme } from "./theme";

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
    <View
      style={[
        styles.card,
        { backgroundColor: c.card, borderColor: c.borderSubtle },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function Action({
  children,
  onPress,
  theme,
  disabled,
  primary,
  quiet,
  danger,
  icon,
  busy,
}: {
  children: ReactNode;
  onPress(): void;
  theme: Theme;
  disabled?: boolean;
  primary?: boolean;
  quiet?: boolean;
  danger?: boolean;
  icon?: string;
  busy?: boolean;
}) {
  const c = palette(theme);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const color = primary
    ? c.accentForeground
    : danger
      ? c.statusDanger
      : c.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || busy, busy }}
      disabled={disabled || busy}
      onPress={onPress}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      hitSlop={4}
      style={({ pressed }) => ({
        alignSelf: "flex-start",
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        minHeight: 36,
        paddingHorizontal: 12,
        paddingVertical: 8,
        gap: 6,
        borderWidth: 1,
        borderRadius: radius.block,
        borderColor: focused
          ? c.accent
          : primary
            ? c.accent
            : quiet
              ? "transparent"
              : c.borderSubtle,
        backgroundColor: primary
          ? c.accent
          : pressed || hovered
            ? c.hover
            : quiet
              ? "transparent"
              : c.inset,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}
    >
      {busy ? (
        <ActivityIndicator size="small" color={color} />
      ) : icon ? (
        <Icon
          name={icon}
          size={14}
          color={primary || danger ? color : c.foregroundMuted}
        />
      ) : null}
      <Text style={[styles.label, { color }]}>{children}</Text>
    </Pressable>
  );
}

export function Heading({
  theme,
  title,
  description,
  icon,
  children,
}: {
  theme: Theme;
  title: string;
  description: string;
  icon: string;
  children?: ReactNode;
}) {
  const c = palette(theme);
  return (
    <View style={{ gap: 16, marginBottom: 20 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View
          style={{
            width: 40,
            height: 40,
            borderRadius: radius.card,
            backgroundColor: c.inset,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={icon} size={20} color={c.foregroundMuted} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text
            accessibilityRole="header"
            style={[styles.title, { color: c.foreground }]}
          >
            {title}
          </Text>
          <Text style={[styles.body, { color: c.foregroundMuted }]}>
            {description}
          </Text>
        </View>
      </View>
      {children}
    </View>
  );
}

export function Field({
  label,
  help,
  theme,
  ...input
}: TextInputProps & { label: string; help?: string; theme: Theme }) {
  const c = palette(theme);
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 8 }}>
      <Text style={[styles.label, { color: c.foreground }]}>{label}</Text>
      <TextInput
        {...input}
        accessibilityLabel={label}
        placeholderTextColor={c.foregroundMuted}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={[
          styles.body,
          {
            color: c.foreground,
            minWidth: 0,
            minHeight: 44,
            paddingHorizontal: 12,
            paddingVertical: 10,
            backgroundColor: c.inset,
            borderWidth: 1,
            borderColor: focused ? c.accent : c.border,
            borderRadius: radius.block,
          },
          input.style,
        ]}
      />
      {help ? (
        <Text style={[styles.caption, { color: c.foregroundMuted }]}>
          {help}
        </Text>
      ) : null}
    </View>
  );
}

export function Notice({
  children,
  theme,
  error = false,
}: {
  children: ReactNode;
  theme: Theme;
  error?: boolean;
}) {
  const c = palette(theme);
  return (
    <View
      accessibilityRole={error ? "alert" : undefined}
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 8,
        padding: 12,
        borderRadius: radius.block,
        backgroundColor: error ? c.dangerTint : c.inset,
      }}
    >
      <Icon
        name={error ? "CircleAlert" : "CircleCheck"}
        size={16}
        color={error ? c.statusDanger : c.foregroundMuted}
      />
      <Text
        selectable
        style={[styles.body, { flex: 1, minWidth: 0, color: c.foreground }]}
      >
        {children}
      </Text>
    </View>
  );
}

export function ErrorText({ error, theme }: { error: unknown; theme: Theme }) {
  if (!error) return null;
  return (
    <Notice theme={theme} error>
      {error instanceof Error ? error.message : String(error)}
    </Notice>
  );
}
