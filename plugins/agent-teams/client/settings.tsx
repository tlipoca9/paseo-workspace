import { useState } from "react";
import { View } from "react-native";
import {
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import { Loading, ScrollView, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { teamSettings, type TeamSettings } from "../shared/settings";
import { messages } from "./messages";
import { Action, Badge, Card, Copy, Field, Inset, Notice, SectionHeading } from "./components";
import { palette, styles, type Theme } from "./theme";

type ReadySettings = Extract<SettingsState<typeof teamSettings.schema>, { status: "ready" }>;

function ProfilePreview({ values, theme }: { values: TeamSettings; theme: Theme }) {
  const { t } = useTranslation(messages);
  const c = palette(theme);
  if (!values.profiles.length) return null;
  return (
    <View style={styles.section}>
      <SectionHeading
        theme={theme}
        title={t("template")}
        count={values.profiles.length}
        icon="Users"
      />
      {values.profiles.map((profile) => (
        <Card key={profile.id} theme={theme}>
          <View style={[styles.row, styles.between]}>
            <Copy theme={theme} variant="heading">
              {profile.name}
            </Copy>
            <Badge
              theme={theme}
              label={t(profile.mode === "seed" ? "seedTemplate" : "captainTemplate")}
            />
          </View>
          {profile.members.map((member, index) => (
            <View
              key={member.id}
              style={[
                styles.group,
                index > 0 && styles.divider,
                { borderTopColor: c.borderSubtle },
              ]}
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
        </Card>
      ))}
    </View>
  );
}

function Editor({
  settings,
  theme,
  onClose,
}: {
  settings: ReadySettings;
  theme: Theme;
  onClose(): void;
}) {
  const { t } = useTranslation(messages);
  const [draft, setDraft] = useState(() => JSON.stringify(settings.values, null, 2));
  const [revision] = useState(settings.revision);
  const [error, setError] = useState<string | null>(null);
  const parsed = (() => {
    try {
      return teamSettings.schema.safeParse(JSON.parse(draft));
    } catch {
      return null;
    }
  })();
  const values = parsed?.success ? parsed.data : null;
  async function save() {
    try {
      const next = teamSettings.schema.parse(JSON.parse(draft));
      const result = await settings.save(next, revision);
      if (result) onClose();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }
  return (
    <>
      <Card theme={theme}>
        {values ? (
          <Inset theme={theme}>
            <SettingsSelect
              label={t("defaultTemplate")}
              value={values.defaultProfileId ?? ""}
              options={[
                { label: t("noTemplate"), value: "" },
                ...values.profiles.map((profile) => ({
                  label: profile.name,
                  value: profile.id,
                })),
              ]}
              onValueChange={(value) =>
                setDraft(
                  JSON.stringify({ ...values, defaultProfileId: value || undefined }, null, 2),
                )
              }
              disabled={settings.saving}
            />
          </Inset>
        ) : null}
        <Field
          theme={theme}
          label={t("configurationJson")}
          value={draft}
          onChangeText={setDraft}
          multiline
          code
          autoCapitalize="none"
          autoCorrect={false}
          style={{ minHeight: 320 }}
        />
        {(error ?? settings.saveError) ? (
          <Notice theme={theme} tone="danger">
            {error ?? settings.saveError}
          </Notice>
        ) : null}
        <View style={styles.row}>
          <Action
            theme={theme}
            variant="primary"
            icon="Check"
            busy={settings.saving}
            onPress={save}
          >
            {t("saveSettings")}
          </Action>
          <Action
            theme={theme}
            variant="quiet"
            icon="RefreshCw"
            disabled={settings.saving}
            onPress={async () => {
              await settings.reload();
              onClose();
            }}
          >
            {t("reloadSettings")}
          </Action>
        </View>
      </Card>
      <Notice theme={theme}>{t("nativePolicyDetail")}</Notice>
      {values ? <ProfilePreview values={values} theme={theme} /> : null}
    </>
  );
}

export function TeamSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(teamSettings);
  const { t } = useTranslation(messages);
  const [editing, setEditing] = useState(true);
  if (settings.status === "loading") return <Loading />;
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={[styles.page, { padding: layout.compact ? 16 : 24 }]}
    >
      <Card theme={theme}>
        <Copy theme={theme} variant="title" accessibilityRole="header">
          {t("templateSettings")}
        </Copy>
        <Copy theme={theme} muted>
          {t("settingsDetail")}
        </Copy>
      </Card>
      {settings.status !== "ready" ? (
        <Notice
          theme={theme}
          tone="danger"
          action={
            <Action theme={theme} icon="RefreshCw" onPress={settings.reload}>
              {t("reloadSettings")}
            </Action>
          }
        >
          {settings.error}
        </Notice>
      ) : editing ? (
        <Editor settings={settings} theme={theme} onClose={() => setEditing(false)} />
      ) : (
        <>
          <Action theme={theme} icon="Pencil" onPress={() => setEditing(true)}>
            {t("editSettings")}
          </Action>
          <ProfilePreview values={settings.values} theme={theme} />
        </>
      )}
    </ScrollView>
  );
}
