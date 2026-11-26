const CHAT_SCROLLER_SELECTOR = '[data-testid="agent-chat-scroll"]';
const HISTORY_ROW_SELECTOR = "[data-history-row-id]";

/**
 * Pins the expanding card's history row in Paseo's web scroll strategy before
 * layout expands so switching sessions and expanding a card never flings the
 * viewport. Falls back to upward wheel + scrollTop nudge on hosts without the
 * `paseo:hold-row` listener.
 */
export function holdRowBeforeExpand(element: HTMLElement | null): void {
  if (!element) return;
  const scroller = element.closest<HTMLElement>(CHAT_SCROLLER_SELECTOR);
  if (!scroller) return;
  const view = scroller.ownerDocument?.defaultView;
  if (!view) return;
  const rowId = element.closest<HTMLElement>(HISTORY_ROW_SELECTOR)?.dataset.historyRowId;
  if (rowId && typeof view.CustomEvent === "function") {
    const holdEvent = new view.CustomEvent("paseo:hold-row", {
      bubbles: true,
      cancelable: true,
      detail: { rowId, triggerEdge: "top" as const },
    });
    scroller.dispatchEvent(holdEvent);
    if (holdEvent.defaultPrevented) {
      return;
    }
  }
  if (typeof view.WheelEvent === "function") {
    scroller.dispatchEvent(
      new view.WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true }),
    );
    if (scroller.scrollTop > 0) {
      const nudge = Math.min(scroller.scrollTop, 12);
      scroller.scrollTop = scroller.scrollTop - nudge;
      scroller.dispatchEvent(new view.Event("scroll"));
    }
  }
}
