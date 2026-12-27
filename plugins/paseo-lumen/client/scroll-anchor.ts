const CHAT_SCROLLER_SELECTOR = '[data-testid="agent-chat-scroll"]';
const HISTORY_ROW_SELECTOR = "[data-history-row-id]";

export type DisclosureEdge = "top" | "bottom";

export function findChatScroller(element: HTMLElement | null): HTMLElement | null {
  return element ? element.closest<HTMLElement>(CHAT_SCROLLER_SELECTOR) : null;
}

export function isScrollerNearBottom(scroller: HTMLElement | null, thresholdPx = 64): boolean {
  if (!scroller) return false;
  return scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= thresholdPx;
}

export function isElementAtChatBottom(element: HTMLElement | null, thresholdPx = 64): boolean {
  return isScrollerNearBottom(findChatScroller(element), thresholdPx);
}

/**
 * Pins the disclosure's history row edge (`"top"` or `"bottom"`) in Paseo's web
 * scroll strategy for the immediately following layout commit. Returns true when
 * the host virtualizer handled the hold event.
 */
export function holdRowForDisclosure(
  element: HTMLElement | null,
  triggerEdge: DisclosureEdge,
): boolean {
  if (!element) return false;
  const scroller = element.closest<HTMLElement>(CHAT_SCROLLER_SELECTOR);
  if (!scroller) return false;
  const view = scroller.ownerDocument?.defaultView;
  if (!view) return false;
  const rowId = element.closest<HTMLElement>(HISTORY_ROW_SELECTOR)?.dataset.historyRowId;
  if (rowId && typeof view.CustomEvent === "function") {
    const holdEvent = new view.CustomEvent("paseo:hold-row", {
      bubbles: true,
      cancelable: true,
      detail: { rowId, triggerEdge },
    });
    scroller.dispatchEvent(holdEvent);
    if (holdEvent.defaultPrevented) {
      return true;
    }
  }
  return false;
}

/**
 * Pins the expanding card's history row in Paseo's web scroll strategy before
 * layout grows so expanding a card never flings the viewport.
 */
export function holdRowBeforeExpand(element: HTMLElement | null): void {
  if (!element) return;
  if (holdRowForDisclosure(element, "top")) return;
  const scroller = element.closest<HTMLElement>(CHAT_SCROLLER_SELECTOR);
  if (!scroller) return;
  const view = scroller.ownerDocument?.defaultView;
  if (view && typeof view.WheelEvent === "function") {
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
