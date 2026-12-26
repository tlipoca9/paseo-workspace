import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useImeGuard } from "./ime.ts";

type Anchor = Pick<DOMRect, "top" | "left" | "width">;
interface Props {
  anchorRect?: Anchor | null;
  className?: string;
  children: ReactNode;
  onDismiss(reason: "escape" | "outside"): void;
}

const selector = '[data-testid="message-input-root"]';

function visibleComposer() {
  let best: { element: Element; rect: DOMRect } | undefined;
  for (const element of document.querySelectorAll(selector)) {
    const rect = element.getBoundingClientRect();
    if (rect.width < 180 || rect.height < 24 || rect.bottom <= (best?.rect.bottom ?? 0)) continue;
    if (rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) continue;
    const style = window.getComputedStyle(element);
    if (style.visibility !== "hidden" && style.opacity !== "0") best = { element, rect };
  }
  return best;
}

function place(panel: HTMLElement, anchor?: Anchor) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const width = anchor
    ? Math.min(Math.max(anchor.width, 360), 820, vw - 24)
    : Math.min(720, vw - 32);
  const left = anchor ? Math.max(12, Math.min(anchor.left, vw - width - 12)) : (vw - width) / 2;
  const bottom = anchor
    ? Math.min(Math.max(16, vh - anchor.top + 10), Math.max(16, vh - 220))
    : 92;
  const height = Math.min(520, vh * 0.56, Math.max(0, vh - bottom - 16));
  const layout = { left, bottom, width, "max-height": Math.floor(height) };
  for (const [name, pixels] of Object.entries(layout)) {
    const value = `${Math.round(pixels)}px`;
    if (panel.style.getPropertyValue(name) !== value) panel.style.setProperty(name, value);
  }
}

export function FloatingComposerPopover({ anchorRect, className, children, onDismiss }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const ime = useImeGuard();

  useLayoutEffect(() => {
    const panel = ref.current!;
    let frame: number | undefined;
    let observed: Element | undefined;

    function position() {
      frame = undefined;
      const composer = anchorRect ? undefined : visibleComposer();
      if (observed !== composer?.element) {
        resize?.disconnect();
        observed = composer?.element;
        if (observed) resize?.observe(observed);
      }
      place(panel, anchorRect ?? composer?.rect);
    }
    function schedule() {
      frame ??= window.requestAnimationFrame(position);
    }
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    // A banner or sibling can move the composer without changing its size.
    const mutations = !anchorRect && typeof MutationObserver !== "undefined"
      ? new MutationObserver(records => {
          if (records.some(record => !panel.contains(record.target))) schedule();
        })
      : undefined;
    mutations?.observe(document.body, {
      childList: true, subtree: true, attributeFilter: ["class", "style", "hidden"],
    });
    position();
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("transitionend", schedule, true);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      resize?.disconnect();
      mutations?.disconnect();
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("transitionend", schedule, true);
    };
  }, [anchorRect]);

  useLayoutEffect(() => {
    const panel = ref.current!;
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || ime.isImeEvent(event)) return;
      if (document.activeElement !== document.body && !panel.contains(document.activeElement)) return;
      event.preventDefault();
      onDismiss("escape");
    }
    function outside(event: PointerEvent) {
      if (!event.composedPath().includes(panel)) onDismiss("outside");
    }
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside, true);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside, true);
    };
  }, [ime, onDismiss]);

  if (typeof document === "undefined") return null;
  return <div ref={ref} className={className} {...ime.compositionProps}
    style={{ position: "fixed", zIndex: 1000, overflow: "auto", boxSizing: "border-box" }}>
    {children}
  </div>;
}
