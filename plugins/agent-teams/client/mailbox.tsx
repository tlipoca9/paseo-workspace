import { useState } from "react";
import { View } from "react-native";
import { useMutation } from "@tanstack/react-query";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import {
  sendTeamMessage,
  retryTeamMessage,
  type Team,
  type TeamMessageInput,
} from "../shared/contracts";
import { mailboxMessages } from "./mailbox-messages";
import { Action, Card, Copy, Field, Notice, SectionHeading, StatusBadge } from "./components";
import { styles, type Theme } from "./theme";

export function Mailbox({
  team,
  agentId,
  theme,
  refresh,
}: {
  team: Team;
  agentId: string;
  theme: Theme;
  refresh(): void;
}) {
  const { t } = useTranslation(mailboxMessages);
  const send = useRpc(sendTeamMessage);
  const retry = useRpc(retryTeamMessage);
  const captain = team.captainAgentId === agentId;
  const [recipient, setRecipient] = useState(captain ? "broadcast" : "captain");
  const [text, setText] = useState("");
  const [messageId, setMessageId] = useState<string>();
  const operation = useMutation({
    mutationFn: (input: TeamMessageInput | { retryMessageId: string }) =>
      "retryMessageId" in input
        ? retry({ agentId, messageId: input.retryMessageId })
        : send({ agentId, ...input }),
    onSuccess: () => {
      setText("");
      setMessageId(undefined);
      refresh();
    },
  });
  const choices = [
    ...(captain
      ? [{ id: "broadcast", name: t("broadcast") }]
      : [{ id: "captain", name: t("captain") }]),
    ...team.members
      .filter((member) => member.agentId !== agentId && !member.removalHandoffId && !member.removedAt)
      .map((member) => ({ id: member.id, name: member.name })),
  ];
  function name(id: string) {
    return id === team.captainAgentId
      ? t("captain")
      : (team.members.find((member) => member.agentId === id)?.name ?? id);
  }
  return (
    <View style={styles.section}>
      <SectionHeading
        theme={theme}
        title={t("title")}
        count={team.messages.length}
        icon="MessagesSquare"
      />
      {["running", "completed"].includes(team.status) ? (
        <Card theme={theme}>
          <View style={styles.group}>
            <Copy theme={theme} variant="label">
              {t("recipient")}
            </Copy>
            <View style={styles.row}>
              {choices.map((choice) => (
                <Action
                  key={choice.id}
                  theme={theme}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: recipient === choice.id }}
                  disabled={operation.isPending}
                  icon={recipient === choice.id ? "CircleDot" : "Circle"}
                  onPress={() => {
                    setRecipient(choice.id);
                    setMessageId(undefined);
                  }}
                >
                  {choice.name}
                </Action>
              ))}
            </View>
            <Copy theme={theme} variant="caption" muted>
              {t("hint")}
            </Copy>
          </View>
          <Field
            theme={theme}
            label={t("text")}
            value={text}
            editable={!operation.isPending}
            multiline
            onChangeText={(value) => {
              setText(value);
              setMessageId(undefined);
            }}
          />
          <Action
            theme={theme}
            icon="Send"
            busy={operation.isPending}
            disabled={!text.trim()}
            onPress={() => {
              const id = messageId ?? `panel-${Date.now()}-${Math.random().toString(36).slice(2)}`;
              setMessageId(id);
              const task = team.tasks.find(
                (task) =>
                  task.attempt?.agentId === agentId &&
                  ["claimed", "in_progress"].includes(task.status),
              );
              operation.mutate({
                recipient,
                text: text.trim(),
                messageId: id,
                sourceAttemptId: task?.attempt?.id,
              });
            }}
          >
            {operation.isPending ? t("sending") : t("send")}
          </Action>
          {operation.error ? (
            <Notice theme={theme} tone="danger">
              {operation.error.message}
            </Notice>
          ) : null}
        </Card>
      ) : null}
      {!team.messages.length ? (
        <Notice theme={theme}>{t("empty")}</Notice>
      ) : (
        team.messages.map((message) => (
          <Card key={message.id} theme={theme}>
            <View style={[styles.row, styles.between]}>
              <Copy theme={theme} variant="heading">
                {message.senderKind === "system" ? t("system") : name(message.senderAgentId)} →{" "}
                {name(message.recipientAgentId)}
              </Copy>
              <StatusBadge theme={theme} status={message.status} label={t(message.status)} />
            </View>
            <Copy theme={theme} selectable>
              {message.text}
            </Copy>
            {message.targetTaskId || message.sourceAttemptId ? (
              <View style={styles.field}>
                {message.targetTaskId ? (
                  <Copy theme={theme} variant="caption" muted selectable>
                    {t("binding", { task: message.targetTaskId })}
                  </Copy>
                ) : null}
                {message.sourceAttemptId ? (
                  <Copy theme={theme} variant="caption" muted selectable>
                    {t("attempt", { attempt: message.sourceAttemptId })}
                  </Copy>
                ) : null}
              </View>
            ) : null}
            {message.reason ? (
              <Notice theme={theme} tone="danger">
                {message.reason}
              </Notice>
            ) : null}
            {team.status !== "archived" && (captain || message.senderAgentId === agentId) &&
            (message.status === "unknown" || (message.status === "failed" && message.retryable)) ? (
              <Action
                theme={theme}
                icon="RotateCcw"
                busy={operation.isPending}
                onPress={() => operation.mutate({ retryMessageId: message.id })}
              >
                {operation.isPending ? t("retrying") : t("retry")}
              </Action>
            ) : null}
          </Card>
        ))
      )}
    </View>
  );
}
