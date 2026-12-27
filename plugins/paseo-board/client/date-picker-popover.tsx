import React, { useState } from "react";
import { Button, Icon, Popover } from "@getpaseo/plugin/client/ui";

export function DatePickerPopover({
  value,
  label,
  tone,
  onChange,
}: {
  value: string | null;
  label?: string;
  tone?: string;
  onChange(date: string | null): void;
}) {
  const [open, setOpen] = useState(false);
  function choose(date: string | null) {
    onChange(date);
    setOpen(false);
  }
  const today = new Date();
  const presets = { 今天: 0, 明天: 1, 下周一: (8 - today.getDay()) % 7 || 7 };
  function dateAfter(days: number) {
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() + days);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button
          type="button"
          className="pb-prop-pill"
          data-empty={!value ? "true" : undefined}
          data-tone={tone && tone !== "normal" ? tone : undefined}
          onClick={() => setOpen(true)}
        >
          <Icon name="Calendar" size={13} />
          <span>{label || value || "添加截止日期"}</span>
        </button>
      }
    >
      <div className="pb-stack">
        <input
          className="paseo-input"
          type="date"
          aria-label="截止日期"
          defaultValue={value ?? ""}
          onChange={event => choose(event.currentTarget.value || null)}
        />
        <div className="pb-row">
          {Object.entries(presets).map(([name, days]) => (
            <Button key={name} size="sm" variant="secondary" onPress={() => choose(dateAfter(days))}>
              {name}
            </Button>
          ))}
          {value && (
            <Button size="sm" variant="ghost" onPress={() => choose(null)}>
              清除
            </Button>
          )}
        </div>
      </div>
    </Popover>
  );
}
