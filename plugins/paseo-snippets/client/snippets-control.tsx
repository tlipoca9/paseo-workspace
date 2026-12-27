import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import type { PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Action } from "@getpaseo/plugin/client/ui";
import { SnippetsModal } from "./snippets-modal.tsx";
import { subscribeOpenShortcut } from "./web.ts";

export function SnippetsControl(props: PluginComposerItemProps) {
  const [open, setOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const anchorRef = useRef<View>(null);
  const getAnchor = useCallback(() => anchorRef.current, []);

  useEffect(() => {
    return subscribeOpenShortcut(
      props.layout.platform,
      () => {
        setOpen(true);
      },
      {
        hostId: props.host.id,
        getAnchor,
        isPreferred: () => openRef.current,
      },
    );
  }, [getAnchor, props.host.id, props.layout.platform]);

  return (
    <>
      <View ref={anchorRef}>
        <Action
          title="Snippets"
          icon="FileText"
          onPress={() => {
            setOpen(true);
          }}
        />
      </View>
      <SnippetsModal
        open={open}
        onOpenChange={setOpen}
        getAnchor={getAnchor}
        host={props.host}
        layout={props.layout}
        theme={props.theme}
      />
    </>
  );
}
