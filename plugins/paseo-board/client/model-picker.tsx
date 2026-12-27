import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Popover, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useImeGuard } from "@paseo-ws/kit/client";
import {
  boardModelsCatalogRpc,
  type ModelCatalogProvider,
  type ModelProfile,
} from "../shared/contracts.ts";
import {
  defaultModelFilterScope,
  encodeModelValue,
  filterModelCatalog,
  parseModelValue,
  resolveModelDisplay,
  type ModelFilterScope,
  type ModelPickerKind,
} from "./model-picker-model.ts";

export * from "./model-picker-model.ts";

export function useModelCatalog() {
  const load = useRpc(boardModelsCatalogRpc);
  const [catalog, setCatalog] = useState<ModelCatalogProvider[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const reload = useCallback(() => {
    let live = true;
    setLoading(true);
    setError("");
    void load({}).then(result => {
      if (!live) return;
      if (result.ok) setCatalog(result.data);
      else setError(result.error);
    }).catch(reason => {
      if (live) setError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; };
  }, [load]);

  useEffect(() => reload(), [reload]);

  return { catalog, loading, error };
}

interface ModelPickerProps {
  catalog: readonly ModelCatalogProvider[];
  kind: ModelPickerKind;
  value: Pick<ModelProfile, "provider" | "model"> | null | undefined;
  inheritLabel: string;
  ariaLabel: string;
  loading?: boolean;
  disabled?: boolean;
  onSelect(next: { provider: string; model: string } | null): void;
}

export function ModelPicker({
  catalog,
  kind,
  value,
  inheritLabel,
  ariaLabel,
  loading = false,
  disabled = false,
  onSelect,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<ModelFilterScope>(() =>
    defaultModelFilterScope(catalog, kind, value),
  );
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const ime = useImeGuard<HTMLInputElement>();

  const selectedValue = encodeModelValue(value);
  const display = useMemo(
    () => resolveModelDisplay(catalog, kind, value, inheritLabel),
    [catalog, kind, value, inheritLabel],
  );

  const filtered = useMemo(
    () =>
      filterModelCatalog({
        catalog,
        kind,
        scope,
        query,
        inheritLabel,
        current: value,
      }),
    [catalog, kind, scope, query, inheritLabel, value],
  );

  const keyboardEntries = useMemo(() => {
    const entries: { value: string; isInherit?: boolean }[] = [];
    if (filtered.includeInherit) entries.push({ value: "", isInherit: true });
    if (filtered.staleSelection) entries.push({ value: filtered.staleSelection.value });
    for (const item of filtered.flat) entries.push({ value: item.value });
    return entries;
  }, [filtered.flat, filtered.includeInherit, filtered.staleSelection]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (disabled && next) return;
      setOpen(next);
      if (next) {
        setQuery("");
        setScope(defaultModelFilterScope(catalog, kind, value));
        setHighlightedIndex(0);
      }
    },
    [catalog, disabled, kind, value],
  );

  useEffect(() => {
    if (!open) return;
    const raf = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    setHighlightedIndex(current =>
      keyboardEntries.length === 0 ? 0 : Math.min(current, keyboardEntries.length - 1),
    );
  }, [keyboardEntries.length]);

  useEffect(() => {
    if (!open) return;
    const node = listRef.current?.querySelector<HTMLElement>('[data-highlighted="true"]');
    node?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, open]);

  const commitValue = useCallback(
    (rawValue: string) => {
      setOpen(false);
      if (!rawValue) {
        onSelect(null);
        return;
      }
      const parsed = parseModelValue(rawValue);
      if (parsed) onSelect(parsed);
    },
    [onSelect],
  );

  function handleSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (ime.isComposing() || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (keyboardEntries.length > 0) {
        setHighlightedIndex(i => (i + 1) % keyboardEntries.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (keyboardEntries.length > 0) {
        setHighlightedIndex(i => (i - 1 + keyboardEntries.length) % keyboardEntries.length);
      }
    } else if (event.key === "Enter") {
      const target = keyboardEntries[highlightedIndex];
      if (!target) return;
      event.preventDefault();
      commitValue(target.value);
    } else if (event.key === "Escape") {
      if (query) {
        event.preventDefault();
        event.stopPropagation();
        setQuery("");
        setHighlightedIndex(0);
      }
    }
  }

  const showCuratedChip = kind === "full" && filtered.shownCount > 0 && filtered.shownCount < filtered.totalCount;
  const showChips = showCuratedChip || filtered.providerChips.length >= 2;
  const highlightedValue = keyboardEntries[highlightedIndex]?.value;

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      trigger={
        <button
          type="button"
          className="pb-mp-trigger"
          disabled={disabled}
          aria-label={`${ariaLabel}：${display.label}`}
          data-empty={!value ? "true" : undefined}
          data-stale={display.stale ? "true" : undefined}
        >
          <span className="pb-mp-trigger-main">
            {display.provider ? (
              <span className="pb-mp-trigger-icon" aria-hidden>
                <ProviderIcon provider={display.provider} size={14} />
              </span>
            ) : (
              <span className="pb-mp-trigger-icon" aria-hidden>
                <Icon name={kind === "subagent" ? "GitBranch" : "Cpu"} size={13} />
              </span>
            )}
            <span className="pb-mp-trigger-label">{loading && !value ? "加载模型中…" : display.label}</span>
          </span>
          <span className="pb-mp-trigger-caret" aria-hidden>
            <Icon name="ChevronDown" size={13} />
          </span>
        </button>
      }
    >
      <div className="pb-mp-popover">
        <div className="pb-mp-head">
          <div className="pb-mp-search-box">
            <span className="pb-mp-search-icon" aria-hidden>
              <Icon name="Search" size={13} />
            </span>
            <input
              ref={searchRef}
              type="text"
              className="pb-mp-search"
              placeholder="搜索 Provider 或模型名称 / ID…"
              aria-label={`搜索${ariaLabel}`}
              value={query}
              {...ime.compositionProps}
              onChange={event => {
                setQuery(event.currentTarget.value);
                setHighlightedIndex(0);
              }}
              onKeyDown={handleSearchKeyDown}
            />
            {query && (
              <button
                type="button"
                className="pb-mp-search-clear"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setHighlightedIndex(0);
                  searchRef.current?.focus();
                }}
              >
                <Icon name="X" size={12} />
              </button>
            )}
          </div>
          {showChips && (
            <div className="pb-mp-chips" role="tablist" aria-label="按 Provider 筛选">
              {showCuratedChip && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={scope === "shown"}
                  className="pb-mp-chip"
                  onClick={() => {
                    setScope("shown");
                    setHighlightedIndex(0);
                  }}
                >
                  <span>常用</span>
                  <span className="pb-mp-chip-count">{filtered.shownCount}</span>
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={scope === "all"}
                className="pb-mp-chip"
                onClick={() => {
                  setScope("all");
                  setHighlightedIndex(0);
                }}
              >
                <span>全部</span>
                <span className="pb-mp-chip-count">{filtered.totalCount}</span>
              </button>
              {filtered.providerChips.map(chip => {
                const chipScope: ModelFilterScope = `provider:${chip.provider}`;
                return (
                  <button
                    key={chip.provider}
                    type="button"
                    role="tab"
                    aria-selected={scope === chipScope}
                    className="pb-mp-chip"
                    onClick={() => {
                      setScope(chipScope);
                      setHighlightedIndex(0);
                    }}
                  >
                    <ProviderIcon provider={chip.provider} size={12} />
                    <span>{chip.label}</span>
                    <span className="pb-mp-chip-count">{chip.count}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <div ref={listRef} className="pb-mp-body" role="listbox" aria-label={ariaLabel}>
          {loading && catalog.length === 0 ? (
            <div className="pb-mp-empty">正在加载可用模型…</div>
          ) : (
            <>
              {filtered.includeInherit && (
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedValue === ""}
                  data-highlighted={highlightedValue === "" ? "true" : undefined}
                  className="pb-mp-item pb-mp-item-inherit"
                  onMouseEnter={() => setHighlightedIndex(0)}
                  onClick={() => commitValue("")}
                >
                  <span className="pb-mp-item-main">
                    <span className="pb-mp-item-title">{inheritLabel}</span>
                  </span>
                  {selectedValue === "" && (
                    <span className="pb-mp-check" aria-hidden>
                      <Icon name="Check" size={14} />
                    </span>
                  )}
                </button>
              )}

              {filtered.staleSelection && (
                <button
                  type="button"
                  role="option"
                  aria-selected={selectedValue === filtered.staleSelection.value}
                  data-highlighted={
                    highlightedValue === filtered.staleSelection.value ? "true" : undefined
                  }
                  className="pb-mp-item"
                  onClick={() => commitValue(filtered.staleSelection!.value)}
                >
                  <span className="pb-mp-item-main">
                    <span className="pb-mp-item-title">{filtered.staleSelection.modelLabel}</span>
                  </span>
                  {selectedValue === filtered.staleSelection.value && (
                    <span className="pb-mp-check" aria-hidden>
                      <Icon name="Check" size={14} />
                    </span>
                  )}
                </button>
              )}

              {filtered.groups.map(group => (
                <div key={group.provider} className="pb-mp-group">
                  <div className="pb-mp-group-head">
                    <ProviderIcon provider={group.provider} size={12} />
                    <span>{group.providerLabel}</span>
                    <span className="pb-mp-group-count">{group.models.length}</span>
                  </div>
                  {group.models.map(item => {
                    const selected = selectedValue === item.value;
                    const entryIndex = keyboardEntries.findIndex(e => e.value === item.value);
                    const showId = item.modelId.toLowerCase() !== item.modelLabel.toLowerCase();
                    return (
                      <button
                        key={item.value}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-highlighted={highlightedValue === item.value ? "true" : undefined}
                        className="pb-mp-item"
                        onMouseEnter={() => {
                          if (entryIndex >= 0) setHighlightedIndex(entryIndex);
                        }}
                        onClick={() => commitValue(item.value)}
                      >
                        <span className="pb-mp-item-main">
                          <span className="pb-mp-item-title">{item.modelLabel}</span>
                          {showId && <span className="pb-mp-item-id">{item.modelId}</span>}
                        </span>
                        <span className="pb-mp-item-right">
                          {kind === "full" && scope !== "shown" && item.isShown && (
                            <span className="pb-mp-shown-tag">常用</span>
                          )}
                          {selected && (
                            <span className="pb-mp-check" aria-hidden>
                              <Icon name="Check" size={14} />
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}

              {filtered.flat.length === 0 && !filtered.staleSelection && (
                <div className="pb-mp-empty">
                  <span>
                    {query.trim()
                      ? `未找到匹配「${query.trim()}」的模型`
                      : kind === "subagent"
                        ? "暂无配置 shownModels 白名单的模型"
                        : "暂无可用模型"}
                  </span>
                  {(query.trim() || scope !== "all") && filtered.totalCount > 0 && (
                    <button
                      type="button"
                      className="pb-mp-reset-btn"
                      onClick={() => {
                        setQuery("");
                        setScope("all");
                        setHighlightedIndex(0);
                        searchRef.current?.focus();
                      }}
                    >
                      查看全部 {filtered.totalCount} 个模型
                    </button>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="pb-mp-foot">
          <span className="pb-mp-foot-meta">
            {query.trim()
              ? `匹配 ${filtered.flat.length} / ${filtered.totalCount}`
              : `显示 ${filtered.flat.length} / ${filtered.totalCount} 个模型`}
          </span>
          {value && (
            <button
              type="button"
              className="pb-mp-foot-clear"
              onClick={() => commitValue("")}
            >
              恢复默认
            </button>
          )}
        </div>
      </div>
    </Popover>
  );
}
