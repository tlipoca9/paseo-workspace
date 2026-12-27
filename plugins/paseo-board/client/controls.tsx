// Topic titles lead, status and dates follow, and project metadata uses the muted host color.
// Keep a single primary action per form, with 8px row gaps and 16px between sections.
import React, { useEffect, useRef, useState, type PointerEvent } from "react";
import { Icon, Popover, SegmentedControl, useToast } from "@getpaseo/plugin/client/ui";
import { useImeGuard } from "@paseo-ws/kit/client";
import type { BoardColumn } from "../shared/contracts.ts";
import { indicatorStatusLabel, type BoardFilterMode, type CardIndicator } from "./board-model.ts";

const MODAL_EXIT_MS = 220;

export function trackPointerGlow(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--pb-mx", `${Math.round(event.clientX - rect.left)}px`);
  event.currentTarget.style.setProperty("--pb-my", `${Math.round(event.clientY - rect.top)}px`);
}

export function useRetainedOpen(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const timer = setTimeout(() => setMounted(false), MODAL_EXIT_MS);
    return () => clearTimeout(timer);
  }, [open, mounted]);
  return open || mounted;
}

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

export function TitleInput({ value, onChange, onEnter, onCancel, onBlur, label, maxLength = 160, autoFocus, heading }: {
  value: string; label: string; onChange(value: string): void; onEnter?(): void;
  onCancel?(): void; onBlur?(): void; maxLength?: number; autoFocus?: boolean; heading?: boolean;
}) {
  const ime = useImeGuard<HTMLInputElement>();
  return <input className={heading ? "pb-title-input" : "paseo-input"} value={value} aria-label={label} placeholder={label}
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
  const [open, setOpen] = useState(false);
  const current = columns.find(c => c.id === value) ?? columns[0];
  return <Popover open={open} onOpenChange={setOpen}
    trigger={
      <button type="button" className="pb-prop-pill" onClick={() => setOpen(true)}>
        <span className="pb-dot" data-color={current?.color ?? "neutral"} />
        <span>{current?.title ?? "选择列"}</span>
        <span className="pb-prop-chevron" aria-hidden>
          <Icon name="ChevronDown" size={12} />
        </span>
      </button>
    }>
    <div className="pb-menu-list" role="listbox" aria-label="所在列">
      {columns.map(col => {
        const selected = col.id === value;
        return <button key={col.id} type="button" role="option" aria-selected={selected}
          className="pb-menu-opt" onClick={() => { onChange(col.id); setOpen(false); }}>
          <span className="pb-dot" data-color={col.color} />
          <span className="pb-grow">{col.title}</span>
          {selected && <Icon name="Check" size={13} />}
        </button>;
      })}
    </div>
  </Popover>;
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

export function SessionStatus({ indicator }: { indicator: CardIndicator }) {
  if (indicator === "empty") return null;
  const label = indicatorStatusLabel(indicator);
  return <span className="pb-status-inline" data-status={indicator}>
    <span className="pb-mini-slot" aria-hidden>
      <span className="pb-mini-dot" data-status={indicator} />
    </span>
    <span className="pb-status-label">{label}</span>
  </span>;
}
