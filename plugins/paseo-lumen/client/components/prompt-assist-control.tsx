import { useCallback } from "react";
import { useComposer } from "@getpaseo/plugin/client";
import { Action } from "@getpaseo/plugin/client/ui";
import { requestPromptAssist } from "../prompt-assist-controller";

/**
 * Composer toolbar action for Lumen Prompt Assist:
 * - Empty composer -> suggests 2-3 context-grounded next prompts.
 * - Draft in composer -> rewrites/optimizes the draft with 1-click apply + undo.
 */
export function LumenPromptAssistControl() {
  const composer = useComposer();
  const hasDraft = composer.prompt.trim().length > 0;

  const handlePress = useCallback(() => {
    requestPromptAssist({ composer });
  }, [composer]);

  if (composer.context !== "agent") return null;

  return (
    <Action
      title={hasDraft ? "Optimize prompt (⌘⇧E)" : "Suggest next prompt (⌘⇧E)"}
      icon="WandSparkles"
      onPress={handlePress}
    />
  );
}
