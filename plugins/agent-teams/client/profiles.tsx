import { View } from "react-native";
import { useTranslation } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import type { Team } from "../shared/contracts";
import type { TeamSettings } from "../shared/settings";
import { messages } from "./messages";
import { Copy, Inset } from "./components";
import { palette, styles, type Theme } from "./theme";

export function TemplatePicker({
  configuration,
  selectedId,
  onSelect,
  disabled,
  theme,
}: {
  configuration?: TeamSettings;
  selectedId: string;
  onSelect(id: string): void;
  disabled: boolean;
  theme: Theme;
}) {
  const { t } = useTranslation(messages);
  const c = palette(theme);
  if (!configuration?.profiles.length) return null;
  const selected = configuration.profiles.find((profile) => profile.id === selectedId);
  return (
    <Inset theme={theme}>
      <SettingsSelect
        label={t("template")}
        value={selectedId}
        options={[
          { label: t("noTemplate"), value: "" },
          ...configuration.profiles.map((profile) => ({
            label: profile.name,
            value: profile.id,
          })),
        ]}
        onValueChange={onSelect}
        disabled={disabled}
      />
      {selected?.members.map((member) => (
        <View
          key={member.id}
          style={[styles.group, styles.divider, { borderTopColor: c.borderSubtle }]}
        >
          <Copy theme={theme} variant="label">
            {member.name}
          </Copy>
          <Copy theme={theme}>{member.role}</Copy>
          <Copy theme={theme} variant="caption" muted>
            {member.config
              ? `${member.config.provider ?? t("inheritCaptain")}/${
                  member.config.model ?? t("providerDefault")
                }`
              : t("inheritCaptain")}
          </Copy>
        </View>
      ))}
    </Inset>
  );
}

export function MemberConfiguration({
  member,
  captain,
  config,
  native,
  theme,
}: {
  member: Team["members"][number];
  captain: Team["model"];
  config?: Team["model"];
  native?: { provider?: string | null; model?: string | null };
  theme: Theme;
}) {
  const { t } = useTranslation(messages);
  const model =
    config?.provider ??
    (member.config
      ? `${member.config.provider ?? captain.provider.split("/")[0]}/${
          member.config.model ?? t("providerDefault")
        }`
      : captain.provider);
  return (
    <Inset theme={theme} style={styles.field}>
      <Copy theme={theme} variant="caption" muted>
        {t("model", { model })}
      </Copy>
      {config?.modeId || config?.thinkingOptionId ? (
        <Copy theme={theme} variant="caption" muted>
          {t("memberSettings", {
            mode: config.modeId ?? "—",
            thinking: config.thinkingOptionId ?? "—",
          })}
        </Copy>
      ) : null}
      {member.toolPolicyId ? (
        <Copy theme={theme} variant="caption" muted>
          {t("toolPolicy", { policy: member.toolPolicyId })}
        </Copy>
      ) : null}
      {native?.model && `${native.provider}/${native.model}` !== model ? (
        <Copy theme={theme} variant="caption" muted>
          {t("actualModel", { model: `${native.provider}/${native.model}` })}
        </Copy>
      ) : null}
    </Inset>
  );
}
