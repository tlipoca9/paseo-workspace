import type { PointerEvent } from "react";

export function trackPointerGlow(event: PointerEvent<HTMLElement>): void {
  if (event.pointerType !== "mouse") return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--lumen-mx", `${Math.round(event.clientX - rect.left)}px`);
  event.currentTarget.style.setProperty("--lumen-my", `${Math.round(event.clientY - rect.top)}px`);
}
