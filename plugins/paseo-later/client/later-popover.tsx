import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
} from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  useAgent,
  useComposers,
  type PluginButtonContentProps,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import {
  Alert,
  Badge,
  Button,
  EmptyState,
  Icon,
  IconButton,
  Loading,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  createIdempotencyKey,
  MAX_TEXT_LENGTH,
  type LaterItem,
  type LaterMutation,
} from "../shared/contracts.ts";
import {
  DIRECT_SEND_BUSY_MESSAGE,
  createDirectSendLock,
  isAgentIdleReady,
  parkCurrentDraft,
  sendLaterItem,
  stageToComposer,
  type AgentIdleState,
  type ComposerActionNotify,
  type DirectSendLock,
} from "./composer-actions.ts";
import type { LaterClientStore } from "./later-store.ts";

type NullableString = string | null;

export type LaterPopoverClient = Pick<PluginClientContext, "composers" | "paseo">;

export type LaterPopoverProps = PluginButtonContentProps & {
  store: LaterClientStore;
  composers: PluginClientContext["composers"];
  paseo: PluginClientContext["paseo"];
  directSendLock: DirectSendLock;
};

type AgentLaterPopoverProps = Extract<PluginButtonContentProps, { context: "agent" }> & {
  store: LaterClientStore;
  composers: PluginClientContext["composers"];
  paseo: PluginClientContext["paseo"];
  directSendLock: DirectSendLock;
};

function selectAgentIdleState(agent: PluginAgentSnapshot): AgentIdleState {
  return {
    status: agent.status,
    attentionReason: agent.attentionReason,
  };
}

function AgentLaterPopover(props: AgentLaterPopoverProps): ReactElement {
  const { agentId, close, composers, directSendLock, paseo, store, theme } = props;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const inFlightAgents = useSyncExternalStore(
    directSendLock.subscribe,
    directSendLock.getSnapshot,
    directSendLock.getSnapshot,
  );
  const liveComposers = useComposers({ agentId });
  const agentState = useAgent(agentId, selectAgentIdleState);
  const idleReady = isAgentIdleReady(agentState);
  const toast = useToast();

  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [parkingDraft, setParkingDraft] = useState(false);
  const [actionError, setActionError] = useState<NullableString>(null);
  const [busyItemIds, setBusyItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [editingItemId, setEditingItemId] = useState<NullableString>(null);
  const [editingText, setEditingText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [doneExpanded, setDoneExpanded] = useState(false);
  const [clearingDone, setClearingDone] = useState(false);

  const mountedRef = useRef(true);
  const pendingKeyRef = useRef<NullableString>(null);
  const parkPendingKeyRef = useRef<NullableString>(null);
  const parkPendingDraftRef = useRef<NullableString>(null);
  const busyItemIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { storeSnapshot, subscriptionError } = snapshot;
  const isReady = storeSnapshot.status === "ready";
  const openItems = isReady ? store.getOpenItems(agentId) : [];
  const doneItems = isReady ? store.getDoneItems(agentId) : [];
  const composerPrompt = liveComposers[0]?.prompt ?? "";
  const trimmedComposerPrompt = composerPrompt.trim();

  const editingItemExists =
    editingItemId !== null && openItems.some((item) => item.id === editingItemId);

  useEffect(() => {
    if (editingItemId !== null && !editingItemExists) {
      setEditingItemId(null);
      setEditingText("");
      setSavingEdit(false);
    }
  }, [editingItemId, editingItemExists]);

  useEffect(() => {
    if (parkPendingDraftRef.current !== null && parkPendingDraftRef.current !== composerPrompt) {
      parkPendingKeyRef.current = null;
      parkPendingDraftRef.current = null;
    }
  }, [composerPrompt]);

  const notify: ComposerActionNotify = (message, variant) => {
    if (variant === "error") {
      toast.error(message);
      return;
    }
    toast.show(message, variant ? { variant } : undefined);
  };

  const handleDraftChange = (nextText: string) => {
    setDraft(nextText);
    setActionError(null);
    pendingKeyRef.current = null;
  };

  const handleParkCurrentDraft = async () => {
    if (parkingDraft || !isReady) return;
    const currentPrompt = composers({ agentId })[0]?.prompt ?? "";
    if (!currentPrompt.trim()) return;

    if (parkPendingDraftRef.current !== currentPrompt) {
      parkPendingKeyRef.current = null;
      parkPendingDraftRef.current = currentPrompt;
    }
    const idempotencyKey = parkPendingKeyRef.current ?? createIdempotencyKey();
    parkPendingKeyRef.current = idempotencyKey;
    setParkingDraft(true);
    setActionError(null);

    try {
      const result = await parkCurrentDraft({
        agentId,
        getComposer: () => composers({ agentId })[0],
        mutate: (mutation) => store.mutate(mutation),
        idempotencyKey,
      });
      parkPendingKeyRef.current = null;
      parkPendingDraftRef.current = null;
      if (result.status === "parked" && !result.cleared) {
        toast.show("已暂存草稿，保留了当前修改", { variant: "info" });
      }
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current) {
        setParkingDraft(false);
      }
    }
  };

  const handleSubmit = async () => {
    if (submitting || !isReady) return;
    const trimmed = draft.trim();
    if (!trimmed) return;

    const idempotencyKey = pendingKeyRef.current ?? createIdempotencyKey();
    pendingKeyRef.current = idempotencyKey;
    setSubmitting(true);
    setActionError(null);

    try {
      await store.mutate({
        type: "add",
        agentId,
        text: trimmed,
        idempotencyKey,
      });
      if (mountedRef.current) {
        setDraft("");
        setActionError(null);
      }
      pendingKeyRef.current = null;
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const runItemMutation = async (itemId: string, mutation: LaterMutation) => {
    if (!isReady || busyItemIdsRef.current.has(itemId)) return;

    busyItemIdsRef.current.add(itemId);
    setBusyItemIds(new Set(busyItemIdsRef.current));
    setActionError(null);

    try {
      await store.mutate(mutation);
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      busyItemIdsRef.current.delete(itemId);
      if (mountedRef.current) {
        setBusyItemIds(new Set(busyItemIdsRef.current));
      }
    }
  };

  const handleDirectSend = async (item: LaterItem) => {
    if (
      !isReady ||
      !idleReady ||
      directSendLock.has(agentId) ||
      busyItemIdsRef.current.has(item.id)
    ) {
      return;
    }

    setActionError(null);

    try {
      await sendLaterItem({
        agentId,
        item,
        agent: agentState,
        inFlightLock: directSendLock,
        send: (text, opts) => paseo.agents.ref(agentId).send(text, opts),
        mutate: (mutation) => store.mutate(mutation),
        close,
        notify,
      });
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const handleStartEdit = (item: LaterItem) => {
    if (savingEdit || busyItemIdsRef.current.has(item.id)) return;
    setEditingItemId(item.id);
    setEditingText(item.text);
    setActionError(null);
  };

  const handleCancelEdit = () => {
    if (savingEdit) return;
    setEditingItemId(null);
    setEditingText("");
    setActionError(null);
  };

  const handleSaveEdit = async (item: LaterItem) => {
    if (savingEdit || !isReady) return;
    const trimmed = editingText.trim();
    if (!trimmed) return;

    if (trimmed === item.text) {
      setEditingItemId(null);
      setEditingText("");
      setActionError(null);
      return;
    }

    setSavingEdit(true);
    setActionError(null);

    try {
      await store.mutate({
        type: "update",
        agentId,
        itemId: item.id,
        text: trimmed,
      });
      if (mountedRef.current) {
        setEditingItemId(null);
        setEditingText("");
      }
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current) {
        setSavingEdit(false);
      }
    }
  };

  const handleClearDone = async () => {
    if (clearingDone || !isReady || doneItems.length === 0) return;

    setClearingDone(true);
    setActionError(null);

    try {
      await store.mutate({
        type: "clearDone",
        agentId,
      });
    } catch (error) {
      if (mountedRef.current) {
        setActionError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (mountedRef.current) {
        setClearingDone(false);
      }
    }
  };

  const directSendBusy = inFlightAgents.has(agentId);
  const isInitialLoading =
    !snapshot.initialized && !subscriptionError && storeSnapshot.status === "ready";

  return (
    <View style={{ gap: theme.spacing[3] }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: theme.spacing[2],
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing[2] }}>
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: theme.fontSize.base,
              fontWeight: "600",
            }}
          >
            待议
          </Text>
          {isReady && openItems.length > 0 ? (
            <Badge label={String(openItems.length)} tone="accent" size="xs" />
          ) : null}
        </View>
      </View>

      {subscriptionError ? (
        <Alert
          tone="warning"
          size="sm"
          title="同步连接异常"
          description={subscriptionError}
        />
      ) : null}

      {storeSnapshot.status === "corrupted" ? (
        <Alert
          tone="error"
          title="待议数据文件已损坏"
          description={[
            `文件路径：${storeSnapshot.filePath}`,
            `失败原因：${storeSnapshot.error}`,
            "恢复方式：请先备份或修复该文件，然后执行 paseo plugin reload paseo-later。",
          ].join("\n")}
        />
      ) : (
        <View style={{ gap: theme.spacing[3] }}>
          {actionError ? (
            <Alert tone="error" size="sm" description={actionError} />
          ) : null}

          {isReady && trimmedComposerPrompt.length > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: theme.spacing[2],
                paddingHorizontal: theme.spacing[3],
                paddingVertical: theme.spacing[2],
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: theme.radius.control,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: theme.spacing[1] }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: theme.fontSize.xs,
                    fontWeight: "500",
                  }}
                >
                  当前草稿
                </Text>
                <Text
                  numberOfLines={2}
                  ellipsizeMode="tail"
                  style={{
                    color: theme.colors.foreground,
                    fontSize: theme.fontSize.sm,
                    lineHeight: Math.round(theme.fontSize.sm * 1.4),
                  }}
                >
                  {trimmedComposerPrompt}
                </Text>
              </View>
              <Button
                variant="secondary"
                size="sm"
                disabled={parkingDraft}
                loading={parkingDraft}
                onPress={() => {
                  void handleParkCurrentDraft();
                }}
              >
                暂存当前草稿
              </Button>
            </View>
          ) : null}

          <View style={{ flexDirection: "row", alignItems: "center", gap: theme.spacing[2] }}>
            <TextInput
              value={draft}
              onChangeText={handleDraftChange}
              placeholder="记下稍后想讨论的想法..."
              placeholderTextColor={theme.colors.foregroundSubtle}
              editable={!submitting}
              returnKeyType="done"
              onSubmitEditing={() => {
                void handleSubmit();
              }}
              maxLength={MAX_TEXT_LENGTH}
              accessibilityLabel="待议事项内容"
              style={{
                flex: 1,
                minWidth: 0,
                backgroundColor: submitting
                  ? theme.colors.surfaceDisabled
                  : theme.colors.surface1,
                borderColor: submitting
                  ? theme.colors.borderDisabled
                  : theme.colors.border,
                borderWidth: 1,
                borderRadius: theme.radius.control,
                color: submitting
                  ? theme.colors.foregroundDisabled
                  : theme.colors.foreground,
                fontSize: theme.fontSize.ui,
                paddingHorizontal: theme.spacing[3],
                paddingVertical: theme.spacing[2],
              }}
            />
            <Button
              variant="primary"
              size="sm"
              disabled={!draft.trim() || submitting}
              loading={submitting}
              onPress={() => {
                void handleSubmit();
              }}
            >
              记一笔
            </Button>
          </View>

          {isInitialLoading ? (
            <View style={{ minHeight: 80, justifyContent: "center" }}>
              <Loading />
            </View>
          ) : openItems.length === 0 ? (
            <EmptyState
              icon="Clock"
              title="暂无待议事项"
              description="记下稍后想讨论的想法，绝不会自动打断当前对话。"
            />
          ) : (
            <View style={{ gap: theme.spacing[2] }}>
              {!idleReady ? (
                <Text
                  style={{
                    color: theme.colors.foregroundSubtle,
                    fontSize: theme.fontSize.xs,
                    lineHeight: Math.round(theme.fontSize.xs * 1.4),
                  }}
                >
                  {DIRECT_SEND_BUSY_MESSAGE}
                </Text>
              ) : null}

              {openItems.map((item, index) => {
                const itemBusy = busyItemIds.has(item.id);
                const isEditing = editingItemId === item.id;
                const directSendDisabled = !idleReady || directSendBusy || itemBusy;
                const directSendLabel = directSendBusy
                  ? "正在发送..."
                  : !idleReady
                    ? DIRECT_SEND_BUSY_MESSAGE
                    : "直接发送";

                if (isEditing) {
                  return (
                    <View
                      key={item.id}
                      style={{
                        gap: theme.spacing[2],
                        paddingHorizontal: theme.spacing[3],
                        paddingVertical: theme.spacing[2],
                        borderRadius: theme.radius.control,
                        backgroundColor: theme.colors.surface1,
                        borderWidth: 1,
                        borderColor: theme.colors.borderStrong,
                      }}
                    >
                      <TextInput
                        value={editingText}
                        onChangeText={(nextText) => {
                          setEditingText(nextText);
                          setActionError(null);
                        }}
                        multiline
                        maxLength={MAX_TEXT_LENGTH}
                        editable={!savingEdit}
                        accessibilityLabel="编辑待议事项"
                        style={{
                          minHeight: 64,
                          textAlignVertical: "top",
                          backgroundColor: savingEdit
                            ? theme.colors.surfaceDisabled
                            : theme.colors.surface0,
                          borderColor: savingEdit
                            ? theme.colors.borderDisabled
                            : theme.colors.border,
                          borderWidth: 1,
                          borderRadius: theme.radius.control,
                          color: savingEdit
                            ? theme.colors.foregroundDisabled
                            : theme.colors.foreground,
                          fontSize: theme.fontSize.ui,
                          lineHeight: Math.round(theme.fontSize.ui * 1.45),
                          paddingHorizontal: theme.spacing[2],
                          paddingVertical: theme.spacing[2],
                        }}
                      />
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "flex-end",
                          gap: theme.spacing[2],
                        }}
                      >
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={savingEdit}
                          onPress={handleCancelEdit}
                        >
                          取消
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={!editingText.trim() || savingEdit}
                          loading={savingEdit}
                          onPress={() => {
                            void handleSaveEdit(item);
                          }}
                        >
                          保存
                        </Button>
                      </View>
                    </View>
                  );
                }

                return (
                  <View
                    key={item.id}
                    style={{
                      gap: theme.spacing[2],
                      paddingHorizontal: theme.spacing[3],
                      paddingVertical: theme.spacing[2],
                      borderRadius: theme.radius.control,
                      backgroundColor: theme.colors.surface1,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: theme.spacing[2],
                      }}
                    >
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: false, disabled: itemBusy }}
                        accessibilityLabel={`标记完成：${item.text}`}
                        disabled={itemBusy}
                        onPress={() => {
                          void runItemMutation(item.id, {
                            type: "setStatus",
                            agentId,
                            itemId: item.id,
                            status: "done",
                          });
                        }}
                        style={({ pressed }) => ({
                          width: 18,
                          height: 18,
                          marginTop: 2,
                          borderRadius: theme.radius.sm,
                          borderWidth: 1.5,
                          alignItems: "center",
                          justifyContent: "center",
                          borderColor: itemBusy
                            ? theme.colors.borderDisabled
                            : theme.colors.borderStrong,
                          backgroundColor: itemBusy
                            ? theme.colors.surfaceDisabled
                            : pressed
                              ? theme.colors.surfaceActive
                              : theme.colors.surface0,
                        })}
                      />

                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`填入输入框：${item.text}`}
                        disabled={itemBusy}
                        onPress={() => {
                          void stageToComposer({
                            item,
                            getComposer: () => composers({ agentId })[0],
                            close,
                            copyText,
                            notify,
                          });
                        }}
                        style={({ pressed }) => ({
                          flex: 1,
                          minWidth: 0,
                          borderRadius: theme.radius.sm,
                          backgroundColor: pressed
                            ? theme.colors.surfaceActive
                            : "transparent",
                        })}
                      >
                        <Text
                          style={{
                            color: itemBusy
                              ? theme.colors.foregroundDisabled
                              : theme.colors.foreground,
                            fontSize: theme.fontSize.ui,
                            lineHeight: Math.round(theme.fontSize.ui * 1.45),
                          }}
                        >
                          {item.text}
                        </Text>
                      </Pressable>
                    </View>

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: theme.spacing[2],
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: theme.spacing[1],
                          minWidth: 0,
                        }}
                      >
                        {item.lastSentAt ? (
                          <Badge label="已发送" tone="neutral" size="xs" />
                        ) : null}
                      </View>

                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: theme.spacing[1],
                        }}
                      >
                        <IconButton
                          icon="Send"
                          label={directSendLabel}
                          size="sm"
                          disabled={directSendDisabled}
                          onPress={() => {
                            void handleDirectSend(item);
                          }}
                        />
                        {index > 0 ? (
                          <IconButton
                            icon="ArrowUp"
                            label="置顶"
                            size="sm"
                            disabled={itemBusy}
                            onPress={() => {
                              void runItemMutation(item.id, {
                                type: "moveToTop",
                                agentId,
                                itemId: item.id,
                              });
                            }}
                          />
                        ) : null}
                        <IconButton
                          icon="Pencil"
                          label="编辑"
                          size="sm"
                          disabled={itemBusy || savingEdit}
                          onPress={() => {
                            handleStartEdit(item);
                          }}
                        />
                        <IconButton
                          icon="Trash2"
                          label="删除"
                          size="sm"
                          disabled={itemBusy}
                          onPress={() => {
                            void runItemMutation(item.id, {
                              type: "remove",
                              agentId,
                              itemId: item.id,
                            });
                          }}
                        />
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>
          )}

          {isReady && doneItems.length > 0 ? (
            <View
              style={{
                gap: theme.spacing[2],
                paddingTop: theme.spacing[2],
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: theme.spacing[2],
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: doneExpanded }}
                  accessibilityLabel={`${doneExpanded ? "收起" : "展开"}已完成事项，共 ${doneItems.length} 条`}
                  onPress={() => {
                    setDoneExpanded((prev) => !prev);
                  }}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: theme.spacing[1],
                    paddingVertical: theme.spacing[1],
                    paddingHorizontal: theme.spacing[1],
                    borderRadius: theme.radius.sm,
                    backgroundColor: pressed
                      ? theme.colors.surfaceActive
                      : "transparent",
                  })}
                >
                  <Icon
                    name={doneExpanded ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text
                    style={{
                      color: theme.colors.foregroundMuted,
                      fontSize: theme.fontSize.sm,
                      fontWeight: "500",
                    }}
                  >
                    {`已完成 (${doneItems.length})`}
                  </Text>
                </Pressable>

                <Button
                  variant="ghost"
                  size="sm"
                  disabled={clearingDone}
                  loading={clearingDone}
                  onPress={() => {
                    void handleClearDone();
                  }}
                >
                  清空已完成
                </Button>
              </View>

              {doneExpanded ? (
                <View style={{ gap: theme.spacing[2] }}>
                  {doneItems.map((item) => {
                    const itemDisabled = busyItemIds.has(item.id) || clearingDone;

                    return (
                      <View
                        key={item.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: theme.spacing[2],
                          paddingHorizontal: theme.spacing[3],
                          paddingVertical: theme.spacing[2],
                          borderRadius: theme.radius.control,
                          backgroundColor: theme.colors.surface0,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                        }}
                      >
                        <Pressable
                          accessibilityRole="checkbox"
                          accessibilityState={{ checked: true, disabled: itemDisabled }}
                          accessibilityLabel={`重开待议事项：${item.text}`}
                          disabled={itemDisabled}
                          onPress={() => {
                            void runItemMutation(item.id, {
                              type: "setStatus",
                              agentId,
                              itemId: item.id,
                              status: "open",
                            });
                          }}
                          style={{
                            width: 18,
                            height: 18,
                            borderRadius: theme.radius.sm,
                            borderWidth: 1.5,
                            alignItems: "center",
                            justifyContent: "center",
                            borderColor: itemDisabled
                              ? theme.colors.borderDisabled
                              : theme.colors.accent,
                            backgroundColor: itemDisabled
                              ? theme.colors.surfaceDisabled
                              : theme.colors.accent,
                          }}
                        >
                          <Icon
                            name="Check"
                            size={12}
                            color={
                              itemDisabled
                                ? theme.colors.foregroundDisabled
                                : theme.colors.accentForeground
                            }
                          />
                        </Pressable>

                        <Text
                          style={{
                            flex: 1,
                            minWidth: 0,
                            color: theme.colors.foregroundMuted,
                            fontSize: theme.fontSize.sm,
                            lineHeight: Math.round(theme.fontSize.sm * 1.45),
                            textDecorationLine: "line-through",
                          }}
                        >
                          {item.text}
                        </Text>

                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: theme.spacing[1],
                          }}
                        >
                          <IconButton
                            icon="RotateCcw"
                            label="重开"
                            size="sm"
                            disabled={itemDisabled}
                            onPress={() => {
                              void runItemMutation(item.id, {
                                type: "setStatus",
                                agentId,
                                itemId: item.id,
                                status: "open",
                              });
                            }}
                          />
                          <IconButton
                            icon="Trash2"
                            label="删除"
                            size="sm"
                            disabled={itemDisabled}
                            onPress={() => {
                              void runItemMutation(item.id, {
                                type: "remove",
                                agentId,
                                itemId: item.id,
                              });
                            }}
                          />
                        </View>
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}

export function LaterPopover(props: LaterPopoverProps): ReactElement | null {
  if (props.context !== "agent") {
    return null;
  }
  return <AgentLaterPopover {...props} />;
}

export function createLaterPopover(
  store: LaterClientStore,
  client: LaterPopoverClient,
): ComponentType<PluginButtonContentProps> {
  const directSendLock = createDirectSendLock();
  function LaterPopoverContent(props: PluginButtonContentProps) {
    return (
      <LaterPopover
        {...props}
        store={store}
        composers={client.composers}
        paseo={client.paseo}
        directSendLock={directSendLock}
      />
    );
  }
  return LaterPopoverContent;
}
