import { useState, type ComponentProps, type ReactNode } from "react";
import { Text, View } from "react-native";
import {
  Alert,
  Icon,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { palette, styles, type Theme } from "./theme";

export type { Theme } from "./theme";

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
            borderRadius: theme.radius.panel,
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
}: ComponentProps<typeof TextInput> & {
  label: string;
  help?: string;
  theme: Theme;
}) {
  const c = palette(theme);
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 8 }}>
      <Text style={[styles.label, { color: c.foreground }]}>{label}</Text>
      <TextInput
        {...input}
        accessibilityLabel={label}
        placeholderTextColor={c.foregroundSubtle}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={[
          styles.body,
          {
            color: c.foreground,
            minWidth: 0,
            minHeight: 40,
            paddingHorizontal: 12,
            paddingVertical: 8,
            backgroundColor: c.inset,
            borderWidth: 1,
            borderColor: focused ? c.accent : c.border,
            borderRadius: theme.radius.control,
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

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <Alert
      tone="error"
      description={error instanceof Error ? error.message : String(error)}
    />
  );
}
