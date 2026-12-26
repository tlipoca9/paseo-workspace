import React, { useState } from "react";
import { Button, Popover } from "@getpaseo/plugin/client/ui";

export function DatePickerPopover({ value, onChange }: {
  value: string | null; onChange(date: string | null): void;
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
  return <Popover open={open} onOpenChange={setOpen}
    trigger={<Button icon="Calendar" variant="outline" onPress={() => setOpen(true)}>{value || "截止日期"}</Button>}>
    <div className="pb-stack">
      <input className="paseo-input" type="date" aria-label="截止日期" defaultValue={value ?? ""}
        onChange={event => choose(event.currentTarget.value || null)} />
      <div className="pb-row">
        {Object.entries(presets).map(([label, days]) =>
          <Button key={label} size="sm" variant="secondary" onPress={() => choose(dateAfter(days))}>{label}</Button>)}
        {value && <Button size="sm" variant="ghost" onPress={() => choose(null)}>清除</Button>}
      </div>
    </div>
  </Popover>;
}
