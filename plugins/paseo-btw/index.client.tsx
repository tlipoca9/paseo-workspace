import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ComposerControl } from "./client/btw-sheet.tsx";
import { createController, slashArgs } from "./client/controller.ts";
import { SettingsScreen } from "./client/settings.tsx";
import css from "./client/btw.css";

export default function contribute(client: PluginClientContext) {
  client.addStylesheet("btw", css);
  const controller = createController(client);
  const remove = [
    client.addSlashCommand({
      name: "btw", context: "agent", description: "Ask a side question", argumentHint: "[-f|-r|-x] <question>",
      onSubmit({ args, agent }) {
        const { mode, question } = slashArgs(args);
        controller.ask(agent.id, undefined, mode, question);
      },
    }),
    client.addSlashCommand({
      name: "prompt", context: "agent", description: "Suggest next steps or rewrite a draft", argumentHint: "[draft]",
      onSubmit({ args, agent }) { controller.assist(agent.id, args); },
    }),
    client.addCommandCenterItem({
      id: "prompt-assist", context: "agent", title: "Prompt Assist", icon: "WandSparkles",
      onSelect({ agent }) { controller.assist(agent.id); },
    }),
    client.addComposerItem({ id: "prompt-assist", Component: () => <ComposerControl controller={controller} /> }),
    client.addSettingsScreen({ id: "btw", title: "BTW & Assist", icon: "Sparkles", Component: SettingsScreen }),
  ];
  return () => {
    controller.dispose();
    remove.forEach(cleanup => cleanup());
  };
}
