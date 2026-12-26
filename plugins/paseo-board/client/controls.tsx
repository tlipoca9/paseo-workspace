// Topic titles lead, status and dates follow, and project metadata uses the muted host color.
// Keep a single primary action per form, with 8px row gaps and 16px between sections.
import React, { useRef, useState } from "react";
import { Select, SegmentedControl, StatusDot, useToast } from "@getpaseo/plugin/client/ui";
import { useImeGuard } from "@paseo-ws/kit/client";
import type { BoardColumn } from "../shared/contracts.ts";
import { indicatorStatusLabel, type BoardFilterMode, type CardIndicator } from "./board-model.ts";

export function useTask() {
  const toast = useToast();
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<unknown>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try { await action(); }
    catch (error) { toast.error(error instanceof Error ? error.message : String(error)); }
    finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { busy, run };
}

export function TitleInput({ value, onChange, onEnter, onCancel, onBlur, label, maxLength = 160, autoFocus }: {
  value: string; label: string; onChange(value: string): void; onEnter?(): void;
  onCancel?(): void; onBlur?(): void; maxLength?: number; autoFocus?: boolean;
}) {
  const ime = useImeGuard<HTMLInputElement>();
  return <input className="paseo-input" value={value} aria-label={label} placeholder={label}
    autoFocus={autoFocus} maxLength={maxLength} onChange={e => onChange(e.currentTarget.value)}
    {...ime.compositionProps} onBlur={() => { ime.reset(); onBlur?.(); }} onKeyDown={event => {
      if (ime.isImeEvent(event)) return;
      const action = event.key === "Enter" ? onEnter : event.key === "Escape" ? onCancel : undefined;
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        action();
      }
    }} />;
}

export function StageSelect({ columns, value, onChange }: {
  columns: BoardColumn[]; value: string; onChange(id: string): void;
}) {
  return <Select icon="Kanban" title="所在列" value={value}
    options={columns.map(c => ({ value: c.id, label: c.title }))}
    onValueChange={({ value }) => onChange(value)} />;
}

export function StatusFilter({ value, onChange, attention, running, total }: {
  value: BoardFilterMode; onChange(value: BoardFilterMode): void;
  attention?: number; running?: number; total?: number;
}) {
  const label = (name: string, count?: number) => count === undefined ? name : `${name} ${count}`;
  return <SegmentedControl<BoardFilterMode> size="sm" wrap value={value} onValueChange={onChange} options={[
    { value: "all", label: label("全部", total) },
    { value: "needs_attention", label: label("待处理", attention) },
    { value: "running", label: label("运行中", running) },
  ]} />;
}

const status = {
  failed: "danger", needs_input: "warning", attention: "warning", running: "running", done: "success",
} as const;

export function SessionStatus({ indicator }: { indicator: CardIndicator }) {
  if (indicator === "empty") return null;
  const label = indicatorStatusLabel(indicator);
  return <span className="pb-row">
    <StatusDot status={status[indicator]} accessibilityLabel={label} />
    <span className="pb-meta">{label}</span>
  </span>;
}
