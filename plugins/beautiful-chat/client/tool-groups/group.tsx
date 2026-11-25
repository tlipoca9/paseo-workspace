import React, { useLayoutEffect, useRef, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import type { ExtendedThemeTokens } from "../components/theme-tokens";
import { radius, withAlpha } from "../components/theme-tokens";
import { hostFontEscape } from "../components/host-font-escape";
import { createToolGroups } from "./controller";

let groups: ReturnType<typeof createToolGroups> | undefined;
const contentMarker = { dataSet: { "bc-tool-content": "" } } as ViewProps;

export function installToolGrouping(): () => void {
  if (typeof document === "undefined") return () => {};
  const installed = createToolGroups(document);
  groups = installed;
  return () => {
    installed.dispose();
    if (groups === installed) groups = undefined;
  };
}

export function ToolGroup({
  children,
  scope,
  kind,
  status,
  agentRunning = false,
  agentName,
  enabled,
  tokens,
}: {
  children: ReactNode;
  scope: string;
  kind: string;
  status: string;
  agentRunning?: boolean;
  agentName?: string;
  enabled: boolean;
  tokens: ExtendedThemeTokens;
}) {
  const ref = useRef<View>(null);
  useLayoutEffect(() => {
    const element = ref.current as unknown;
    if (!enabled || typeof HTMLElement === "undefined" || !(element instanceof HTMLElement)) return;
    return groups?.register(element, {
      scope,
      kind,
      status,
      agentRunning,
      agentName,
      appearance: {
        foreground: tokens.foreground,
        muted: tokens.foregroundMuted,
        surface: tokens.surface1,
        surfaceHover: tokens.surface2,
        glass: tokens.surfaceGlass,
        border: tokens.borderSubtle,
        accent: tokens.accent,
        accentBg: tokens.accentBg,
        success: tokens.success,
        danger: tokens.danger,
        dangerBg: tokens.dangerBg,
        font: tokens.fontUi,
        fontMono: tokens.fontMono,
        radius: radius.card,
        chipRadius: radius.chip,
        shadow: `${tokens.boxShadow.shadowOffset.width}px ${
          tokens.boxShadow.shadowOffset.height
        }px ${tokens.boxShadow.shadowRadius}px ${withAlpha(
          tokens.boxShadow.shadowColor,
          tokens.boxShadow.shadowOpacity,
        )}`,
        isDark: tokens.isDark,
      },
    });
  }, [scope, kind, agentName, enabled, tokens]);
  useLayoutEffect(() => {
    const element = ref.current as unknown;
    if (!enabled || typeof HTMLElement === "undefined" || !(element instanceof HTMLElement)) return;
    groups?.update(element, { status, agentRunning });
  }, [status, agentRunning, enabled]);
  return (
    <View ref={ref} {...hostFontEscape}>
      <View {...contentMarker}>{children}</View>
    </View>
  );
}
