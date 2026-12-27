import { useSyncExternalStore, type ComponentType, type ReactElement } from "react";
import { useAgent, type PluginButtonIconProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { LaterClientStore } from "./later-store.ts";
import {
  isAgentIdleReady,
  resolveLaterPillIconColor,
} from "./pill-reconciler.ts";

export type LaterPillIconProps = PluginButtonIconProps & {
  store: LaterClientStore;
};

export function LaterPillIcon(props: LaterPillIconProps): ReactElement {
  const agentId = props.context === "agent" ? props.agentId : "";
  const openCount = useSyncExternalStore(
    props.store.subscribe,
    () => (agentId ? props.store.getOpenCount(agentId) : 0),
    () => (agentId ? props.store.getOpenCount(agentId) : 0),
  );
  const idleReady = useAgent(agentId, isAgentIdleReady);
  const iconColor = resolveLaterPillIconColor({
    openCount,
    isIdleReady: agentId ? idleReady : false,
    accentColor: props.theme.colors.accent,
    defaultColor: props.color,
  });

  return <Icon name="Clock" size={props.size} color={iconColor} />;
}

export function createLaterPillIcon(
  store: LaterClientStore,
): ComponentType<PluginButtonIconProps> {
  function BoundLaterPillIcon(props: PluginButtonIconProps): ReactElement {
    return <LaterPillIcon {...props} store={store} />;
  }
  return BoundLaterPillIcon;
}
