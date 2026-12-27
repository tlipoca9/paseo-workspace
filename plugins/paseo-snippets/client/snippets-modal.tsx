import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useComposer,
  useRpc,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  Loading,
  Modal,
  SearchField,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  snippetsDeleteRpc,
  snippetsPromoteRpc,
  snippetsRecordUseRpc,
  snippetsSaveRpc,
  snippetsSearchRpc,
  type SnippetListItem,
} from "../shared/contracts.ts";
import {
  insertAndRewriteSnippet,
  insertSnippet,
  searchSnippetsWithContext,
} from "./composer-actions.ts";
import {
  readWebLocationContext,
  resolveWebComposerAgentId,
  triggerRewrite,
  useRewriteAvailable,
} from "./web.ts";

const SEARCH_DEBOUNCE_MS = 150;
const MAX_TITLE_LENGTH = 120;
const MAX_BODY_LENGTH = 60_000;
const MAX_KEYWORDS = 20;
const MAX_KEYWORD_LENGTH = 60;

type ModalMode = "list" | "edit";
type ItemBusyAction = "delete" | "promote";

export interface SnippetsModalProps extends PluginHostProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  getAnchor?: () => unknown;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseKeywordsInput(raw: string): { keywords: string[]; error: string | null } {
  const seen = new Set<string>();
  const keywords: string[] = [];
  for (const part of raw.split(/[,，]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.length > MAX_KEYWORD_LENGTH) {
      return {
        keywords: [],
        error: `单个关键词不能超过 ${MAX_KEYWORD_LENGTH} 个字符`,
      };
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    keywords.push(trimmed);
  }
  if (keywords.length > MAX_KEYWORDS) {
    return {
      keywords: [],
      error: `最多支持 ${MAX_KEYWORDS} 个关键词`,
    };
  }
  return { keywords, error: null };
}

export function SnippetsModal(props: SnippetsModalProps) {
  const { open, onOpenChange, getAnchor, host, layout, theme } = props;
  const composer = useComposer();
  const toast = useToast();
  const rewriteAvailable = useRewriteAvailable(layout.platform);

  const searchSnippets = useRpc(snippetsSearchRpc);
  const recordUse = useRpc(snippetsRecordUseRpc);
  const saveSnippet = useRpc(snippetsSaveRpc);
  const deleteSnippet = useRpc(snippetsDeleteRpc);
  const promoteSnippet = useRpc(snippetsPromoteRpc);

  const [mode, setMode] = useState<ModalMode>("list");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<SnippetListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyByKey, setBusyByKey] = useState<Readonly<Record<string, ItemBusyAction>>>({});

  const [editingId, setEditingId] = useState<string | null>(null);
  const [formTitle, setFormTitle] = useState("");
  const [formKeywords, setFormKeywords] = useState("");
  const [formBody, setFormBody] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const prevQueryRef = useRef(query);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      requestIdRef.current += 1;
      setMode("list");
      setQuery("");
      setLoadError(null);
      setEditingId(null);
      setFormTitle("");
      setFormKeywords("");
      setFormBody("");
      setFormError(null);
      setSaving(false);
      setLoading(false);
      setHasLoaded(false);
    }
  }, [open]);

  const runSearch = useCallback(
    async (nextQuery: string) => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setLoadError(null);
      try {
        const results = await searchSnippetsWithContext({
          query: nextQuery,
          composerContext: composer.context,
          hostId: host.id,
          platform: layout.platform,
          searchRpc: searchSnippets,
        });
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        setItems(results);
        setHasLoaded(true);
      } catch (error) {
        if (!mountedRef.current || requestId !== requestIdRef.current) return;
        setLoadError(formatError(error));
        setHasLoaded(true);
      } finally {
        if (mountedRef.current && requestId === requestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [composer.context, host.id, layout.platform, searchSnippets],
  );

  useEffect(() => {
    if (!open || mode !== "list") return;
    const queryChanged = prevQueryRef.current !== query;
    prevQueryRef.current = query;
    if (!queryChanged || query.length === 0) {
      void runSearch(query);
      return;
    }
    const timer = setTimeout(() => {
      void runSearch(query);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [open, mode, query, runSearch]);

  const mySnippets = useMemo(
    () => items.filter((item) => item.scope === "project" || item.scope === "global"),
    [items],
  );
  const autoSnippets = useMemo(
    () => items.filter((item) => item.scope === "auto"),
    [items],
  );

  const canRewrite = rewriteAvailable && composer.context === "agent";

  const startCreate = () => {
    setEditingId(null);
    setFormTitle("");
    setFormKeywords("");
    setFormBody("");
    setFormError(null);
    setMode("edit");
  };

  const startEdit = (snippet: SnippetListItem) => {
    setEditingId(snippet.id);
    setFormTitle(snippet.title);
    setFormKeywords(snippet.keywords.join(", "));
    setFormBody(snippet.body);
    setFormError(null);
    setMode("edit");
  };

  const returnToList = () => {
    if (saving) return;
    setMode("list");
    setFormError(null);
  };

  const itemKey = (snippet: Pick<SnippetListItem, "scope" | "id">) =>
    `${snippet.scope}:${snippet.id}`;

  const setItemBusy = (key: string, action: ItemBusyAction | null) => {
    setBusyByKey((prev) => {
      if (action === null) {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return { ...prev, [key]: action };
    });
  };

  const handleInsert = async (snippet: SnippetListItem) => {
    try {
      await insertSnippet({
        snippet,
        composer,
        recordUse,
      });
      onOpenChange(false);
    } catch (error) {
      toast.error(formatError(error));
    }
  };

  const handleInsertAndRewrite = (snippet: SnippetListItem) => {
    const location = readWebLocationContext(host.id, layout.platform);
    const agentId =
      resolveWebComposerAgentId(layout.platform, getAnchor?.(), host.id) ??
      location.agentId;
    try {
      insertAndRewriteSnippet({
        snippet,
        composer,
        recordUse,
        onClose: () => onOpenChange(false),
        onRewrite: (draft) => {
          triggerRewrite(layout.platform, draft, agentId);
        },
      });
    } catch (error) {
      toast.error(formatError(error));
    }
  };

  const handleDelete = async (snippet: SnippetListItem) => {
    const key = itemKey(snippet);
    if (snippet.scope === "project" || busyByKey[key]) return;
    setItemBusy(key, "delete");
    try {
      const res = await deleteSnippet({ id: snippet.id, scope: snippet.scope });
      if (!mountedRef.current) return;
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      if (!res.data) {
        toast.error("未找到要删除的片段");
        return;
      }
      toast.show("已删除片段", { variant: "success" });
      if (mountedRef.current && openRef.current) {
        await runSearch(query);
      }
    } catch (error) {
      if (mountedRef.current) {
        toast.error(formatError(error));
      }
    } finally {
      if (mountedRef.current) {
        setItemBusy(key, null);
      }
    }
  };

  const handlePromote = async (snippet: SnippetListItem) => {
    const key = itemKey(snippet);
    if (snippet.scope !== "auto" || busyByKey[key]) return;
    setItemBusy(key, "promote");
    try {
      const res = await promoteSnippet({ id: snippet.id });
      if (!mountedRef.current) return;
      if (!res.ok) {
        toast.error(res.error);
        return;
      }
      toast.show("已转正为我的片段", { variant: "success" });
      if (mountedRef.current && openRef.current) {
        await runSearch(query);
      }
    } catch (error) {
      if (mountedRef.current) {
        toast.error(formatError(error));
      }
    } finally {
      if (mountedRef.current) {
        setItemBusy(key, null);
      }
    }
  };

  const handleSave = async () => {
    if (saving) return;
    const trimmedTitle = formTitle.trim();
    const trimmedBody = formBody.trim();
    if (!trimmedTitle) {
      setFormError("请填写片段标题");
      return;
    }
    if (!trimmedBody) {
      setFormError("请填写提示词正文");
      return;
    }

    const parsedKeywords = parseKeywordsInput(formKeywords);
    if (parsedKeywords.error) {
      setFormError(parsedKeywords.error);
      return;
    }

    setSaving(true);
    setFormError(null);
    try {
      const res = await saveSnippet({
        ...(editingId ? { id: editingId } : {}),
        title: trimmedTitle,
        keywords: parsedKeywords.keywords,
        body: trimmedBody,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setFormError(res.error);
        toast.error(res.error);
        return;
      }
      toast.show(editingId ? "已更新片段" : "已新建片段", { variant: "success" });
      setMode("list");
      setEditingId(null);
      setFormTitle("");
      setFormKeywords("");
      setFormBody("");
      setFormError(null);
    } catch (error) {
      if (mountedRef.current) {
        const message = formatError(error);
        setFormError(message);
        toast.error(message);
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  };

  const renderCard = (snippet: SnippetListItem) => {
    const key = itemKey(snippet);
    const busyAction = busyByKey[key];
    const itemBusy = busyAction !== undefined;
    const isPromoting = busyAction === "promote";

    return (
      <Card key={key}>
        <View style={{ gap: theme.spacing[2] }}>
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
                flex: 1,
                minWidth: 0,
                flexDirection: "row",
                alignItems: "center",
                gap: theme.spacing[2],
              }}
            >
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize.ui,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {snippet.title}
              </Text>
              {snippet.scope === "project" ? (
                <Badge label="项目" tone="info" size="xs" />
              ) : null}
              {snippet.scope === "auto" ? (
                <Badge label="近期" tone="accent" size="xs" />
              ) : null}
            </View>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: theme.spacing[1],
              }}
            >
              {snippet.scope === "global" ? (
                <>
                  <IconButton
                    size="sm"
                    icon="Pencil"
                    label="编辑"
                    disabled={itemBusy}
                    onPress={() => startEdit(snippet)}
                  />
                  <IconButton
                    size="sm"
                    icon="Trash2"
                    label="删除"
                    disabled={itemBusy}
                    onPress={() => {
                      void handleDelete(snippet);
                    }}
                  />
                </>
              ) : null}

              {snippet.scope === "auto" ? (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="ArrowUpRight"
                    loading={isPromoting}
                    disabled={itemBusy}
                    onPress={() => {
                      void handlePromote(snippet);
                    }}
                  >
                    转正
                  </Button>
                  <IconButton
                    size="sm"
                    icon="Trash2"
                    label="删除"
                    disabled={itemBusy}
                    onPress={() => {
                      void handleDelete(snippet);
                    }}
                  />
                </>
              ) : null}

              {snippet.scope === "project" ? (
                <Badge label="只读" tone="neutral" size="xs" />
              ) : null}
            </View>
          </View>

          {snippet.keywords.length > 0 ? (
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foregroundSubtle,
                fontSize: theme.fontSize.xs,
              }}
            >
              {snippet.keywords.join(" · ")}
            </Text>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`插入片段：${snippet.title}`}
            disabled={itemBusy}
            onPress={() => {
              void handleInsert(snippet);
            }}
            style={({ pressed }) => ({
              paddingHorizontal: theme.spacing[3],
              paddingVertical: theme.spacing[2],
              borderRadius: theme.radius.control,
              backgroundColor: itemBusy
                ? theme.colors.surfaceDisabled
                : pressed
                  ? theme.colors.surfaceActive
                  : theme.colors.surface0,
              borderWidth: 1,
              borderColor: itemBusy ? theme.colors.borderDisabled : theme.colors.border,
            })}
          >
            <Text
              numberOfLines={4}
              style={{
                color: itemBusy
                  ? theme.colors.foregroundDisabled
                  : theme.colors.foregroundMuted,
                fontSize: theme.fontSize.sm,
                lineHeight: 20,
              }}
            >
              {snippet.body}
            </Text>
          </Pressable>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-start",
              gap: theme.spacing[2],
            }}
          >
            <Button
              size="sm"
              variant="secondary"
              icon="CornerDownLeft"
              disabled={itemBusy}
              onPress={() => {
                void handleInsert(snippet);
              }}
            >
              插入
            </Button>
            {canRewrite ? (
              <Button
                size="sm"
                variant="ghost"
                icon="WandSparkles"
                disabled={itemBusy}
                onPress={() => handleInsertAndRewrite(snippet)}
              >
                插入并改写
              </Button>
            ) : null}
          </View>
        </View>
      </Card>
    );
  };

  const renderSection = (title: string, sectionItems: readonly SnippetListItem[]) => {
    if (sectionItems.length === 0) return null;
    return (
      <View style={{ gap: theme.spacing[2] }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: theme.fontSize.xs,
              fontWeight: "600",
            }}
          >
            {title}
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundSubtle,
              fontSize: theme.fontSize.xs,
            }}
          >
            {sectionItems.length}
          </Text>
        </View>
        <View style={{ gap: theme.spacing[2] }}>
          {sectionItems.map(renderCard)}
        </View>
      </View>
    );
  };

  const inputBaseStyle = {
    backgroundColor: saving ? theme.colors.surfaceDisabled : theme.colors.surface1,
    borderColor: saving ? theme.colors.borderDisabled : theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radius.control,
    color: saving ? theme.colors.foregroundDisabled : theme.colors.foreground,
    fontSize: theme.fontSize.ui,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
  };

  const showInitialLoading = loading && !hasLoaded;
  const trimmedQuery = query.trim();

  return (
    <Modal
      title="Snippets"
      icon={<Icon name="FileText" size={18} color={theme.colors.foreground} />}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        {mode === "list" ? (
          <View style={{ gap: theme.spacing[3] }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: theme.spacing[2],
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <SearchField
                  value={query}
                  onChangeText={setQuery}
                  placeholder="搜索片段标题、关键词或正文…"
                  fullWidth
                />
              </View>
              <Button
                size="sm"
                variant="primary"
                icon="Plus"
                onPress={startCreate}
              >
                新建
              </Button>
            </View>

            {loadError ? (
              <Alert
                tone="error"
                size="sm"
                title="加载片段失败"
                description={loadError}
              />
            ) : null}

            {showInitialLoading ? (
              <View style={{ minHeight: 120, justifyContent: "center" }}>
                <Loading />
              </View>
            ) : !loadError && items.length === 0 ? (
              <EmptyState
                icon="FileText"
                title={trimmedQuery ? "未找到匹配的片段" : "暂无提示词片段"}
                description={
                  trimmedQuery
                    ? "尝试更换关键词，或直接新建一个常用提示词片段。"
                    : "将高频提示词沉淀为片段，按 ⌘⇧S 一键插入。"
                }
                action={
                  <Button
                    size="sm"
                    variant="primary"
                    icon="Plus"
                    onPress={startCreate}
                  >
                    新建片段
                  </Button>
                }
              />
            ) : (
              <View style={{ gap: theme.spacing[4] }}>
                {renderSection("我的片段", mySnippets)}
                {renderSection("近期自动提炼", autoSnippets)}
              </View>
            )}
          </View>
        ) : (
          <View style={{ gap: theme.spacing[3] }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: theme.spacing[2],
              }}
            >
              <Button
                size="sm"
                variant="ghost"
                icon="ArrowLeft"
                disabled={saving}
                onPress={returnToList}
              >
                返回
              </Button>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize.base,
                  fontWeight: "600",
                }}
              >
                {editingId ? "编辑片段" : "新建片段"}
              </Text>
            </View>

            {formError ? (
              <Alert tone="error" size="sm" description={formError} />
            ) : null}

            <View style={{ gap: theme.spacing[1] }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize.sm,
                  fontWeight: "500",
                }}
              >
                标题
              </Text>
              <TextInput
                value={formTitle}
                onChangeText={(next) => {
                  setFormTitle(next);
                  setFormError(null);
                }}
                placeholder="例如：代码审查清单"
                placeholderTextColor={theme.colors.foregroundSubtle}
                editable={!saving}
                maxLength={MAX_TITLE_LENGTH}
                accessibilityLabel="片段标题"
                style={inputBaseStyle}
              />
            </View>

            <View style={{ gap: theme.spacing[1] }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize.sm,
                  fontWeight: "500",
                }}
              >
                关键词（逗号分隔，可选）
              </Text>
              <TextInput
                value={formKeywords}
                onChangeText={(next) => {
                  setFormKeywords(next);
                  setFormError(null);
                }}
                placeholder="例如：review, pr, 安全"
                placeholderTextColor={theme.colors.foregroundSubtle}
                editable={!saving}
                accessibilityLabel="片段关键词"
                style={inputBaseStyle}
              />
            </View>

            <View style={{ gap: theme.spacing[1] }}>
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: theme.fontSize.sm,
                  fontWeight: "500",
                }}
              >
                提示词正文
              </Text>
              <TextInput
                value={formBody}
                onChangeText={(next) => {
                  setFormBody(next);
                  setFormError(null);
                }}
                placeholder="输入可复用的提示词正文…"
                placeholderTextColor={theme.colors.foregroundSubtle}
                multiline
                numberOfLines={6}
                editable={!saving}
                maxLength={MAX_BODY_LENGTH}
                accessibilityLabel="提示词正文"
                style={{
                  ...inputBaseStyle,
                  minHeight: 132,
                  lineHeight: 20,
                  textAlignVertical: "top",
                }}
              />
              <Text
                style={{
                  color: theme.colors.foregroundSubtle,
                  fontSize: theme.fontSize.xs,
                }}
              >
                {"支持 ${0:默认值}，插入空框时自动高亮选中"}
              </Text>
            </View>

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
                disabled={saving}
                onPress={returnToList}
              >
                取消
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={saving}
                disabled={saving || !formTitle.trim() || !formBody.trim()}
                onPress={() => {
                  void handleSave();
                }}
              >
                保存
              </Button>
            </View>
          </View>
        )}
      </Modal.Content>
    </Modal>
  );
}
