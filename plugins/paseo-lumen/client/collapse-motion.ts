import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { holdRowForDisclosure, type DisclosureEdge } from "./scroll-anchor";

// Natural physical pull: brisk immediate response, steady visible glide, slow magnetic landing.
const PULL_EASE = "cubic-bezier(0.2, 0.65, 0.28, 1)";
// Must stay strictly > Paseo's AUTO_SCROLL_RESUME_THRESHOLD_PX (1px) so Frame 1 open
// never fools strategy-web.tsx into re-arming followOutput(true) and slamming to bottom.
const OPEN_START_MIN_PX = 10;
const CLOSE_GLIDE_PX = 16;
// Generous breathing space above the composer / below top bezel when scrolling into view.
const TOP_BREATH_PX = 28;
const BOTTOM_BREATH_PX = 88;
const STEP_ROW_ESTIMATE_PX = 43;

export type ClosingMode = "slide" | null;

export interface CloseAnimatedOptions {
  triggerEdge?: DisclosureEdge;
  itemCount?: number;
  onFallbackScroll?: () => void;
}

export interface OpenAnimatedOptions {
  /** Keep host bottom-sticking when opening the bottom-most trail while already at chat bottom. */
  anchorBottom?: boolean;
  itemCount?: number;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window === "undefined" ||
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

function durationForMotion(px: number, itemCount: number | undefined, kind: "open" | "close"): number {
  const maxVisibleSteps = Math.max(1, Math.ceil(px / STEP_ROW_ESTIMATE_PX));
  const steps = Math.max(1, Math.min(itemCount ?? maxVisibleSteps, maxVisibleSteps));
  if (kind === "open") {
    return Math.round(Math.min(460, Math.max(210, 170 + steps * 22 + px * 0.14)));
  }
  return Math.round(Math.min(480, Math.max(220, 180 + steps * 22 + px * 0.15)));
}

function scrollWithTopBreath(scroller: HTMLElement | null, target: HTMLElement) {
  if (!scroller) {
    target.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  const viewTop = scroller.getBoundingClientRect().top;
  const r = target.getBoundingClientRect();
  const deficit = viewTop + TOP_BREATH_PX - r.top;
  if (deficit > 1) {
    scroller.scrollTo({
      top: Math.max(0, scroller.scrollTop - deficit),
      behavior: "smooth",
    });
  }
}

function viewportBounds(el: HTMLElement) {
  const scroller = el.closest<HTMLElement>('[data-testid="agent-chat-scroll"]');
  if (scroller) {
    const r = scroller.getBoundingClientRect();
    return { scroller, top: r.top, bottom: r.bottom, height: Math.max(280, r.height) };
  }
  const height = window.innerHeight || 800;
  return { scroller: null, top: 0, bottom: height, height };
}

/**
 * Symmetric silk-damped disclosure motion for both open and close.
 *
 * - Both open and close use the same brisk-start -> slow-magnetic-landing curve
 *   (`cubic-bezier(0.22, 1, 0.36, 1)`) with synchronized inner content glide.
 * - Open starts at `10px` (> 1px bottom-resume threshold) and caps travel to the
 *   visible viewport slice so 5-step and 200-step trails feel identical and never
 *   trigger host scroll-to-bottom jumps.
 * - Close trims off-screen height above or below the viewport on Frame 0 (using
 *   `paseo:hold-row(bottom)` when closing from an off-screen bottom bar so visible
 *   pixels stay 0px-shifted) and smoothly rolls up the visible slice while holding
 *   high opacity into the deceleration tail.
 */
export function useCollapseMotion(initialOpen = false) {
  const [open, setOpen] = useState(initialOpen);
  const [closing, setClosing] = useState<ClosingMode>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const seqRef = useRef(0);
  const shouldAnimateOpenRef = useRef(false);
  const openOptionsRef = useRef<OpenAnimatedOptions>({});
  const animsRef = useRef<Animation[]>([]);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rafRef = useRef<number | null>(null);
  const activeOuterRef = useRef<HTMLElement | null>(null);
  const activeInnerRef = useRef<HTMLElement | null>(null);

  function resetStyles(outer: HTMLElement | null, inner: HTMLElement | null) {
    if (outer) {
      outer.style.height = "";
      outer.style.opacity = "";
      outer.style.overflow = "";
      outer.style.pointerEvents = "";
      outer.style.contain = "";
      outer.style.display = "";
      outer.style.flexDirection = "";
      outer.style.justifyContent = "";
    }
    if (inner) {
      inner.style.transform = "";
      inner.style.height = "";
      inner.style.contain = "";
      inner.style.flexShrink = "";
    }
  }

  function cleanup(cancelVisuals: boolean) {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (cancelVisuals) {
      for (const anim of animsRef.current) {
        try {
          anim.cancel();
        } catch {}
      }
      animsRef.current = [];
      resetStyles(activeOuterRef.current, activeInnerRef.current);
      activeOuterRef.current = null;
      activeInnerRef.current = null;
    }
  }

  useEffect(() => () => cleanup(true), []);

  useLayoutEffect(() => {
    if (!open || !shouldAnimateOpenRef.current) return;
    shouldAnimateOpenRef.current = false;
    if (prefersReducedMotion()) return;

    const outer = bodyRef.current;
    if (!outer || typeof outer.animate !== "function") return;
    const inner = outer.firstElementChild as HTMLElement | null;

    const seq = ++seqRef.current;
    cleanup(true);

    const rect = outer.getBoundingClientRect();
    const rawHeight = Math.ceil(rect.height);
    if (rawHeight <= OPEN_START_MIN_PX) return;

    const openOptions = openOptionsRef.current;
    const anchorBottom = Boolean(openOptions.anchorBottom);
    const view = viewportBounds(outer);
    const roomBelow = view.bottom - BOTTOM_BREATH_PX - rect.top;
    const overflowsBottom = rawHeight > roomBelow;
    const visibleCap =
      anchorBottom || overflowsBottom
        ? Math.max(240, Math.floor(view.height - BOTTOM_BREATH_PX - 56))
        : Math.max(240, Math.ceil(view.bottom - rect.top) + 28);
    const endH = Math.min(rawHeight, visibleCap);
    const startH = Math.min(endH, OPEN_START_MIN_PX);
    const cutTop = anchorBottom && rawHeight > endH ? rawHeight - endH : 0;
    const duration = durationForMotion(endH, openOptions.itemCount, "open");

    // Precompute scroll travel once before priming so rAF never calls getBoundingClientRect()
    // during the animation (prevents per-frame layout thrashing against host ResizeObserver).
    const maxUp = Math.max(0, rect.top - (view.top + 64));
    const neededScroll = Math.max(0, endH - roomBelow);
    const scrollDelta = !anchorBottom && overflowsBottom && view.scroller
      ? Math.min(neededScroll, maxUp)
      : 0;

    // Frame-0 prime: lock to the starting slit while the browser finishes mounting and laying out
    // the freshly mounted step cards. For bottom-anchored open, pin inner to outer's bottom edge
    // via main-thread Flexbox (`justify-content: flex-end`) instead of a compositor-thread
    // translateY animation — eliminating main-vs-compositor phase jitter on every step card.
    outer.style.overflow = "hidden";
    outer.style.contain = "layout style paint";
    outer.style.height = `${startH}px`;
    outer.style.opacity = "0.28";
    if (anchorBottom) {
      outer.style.display = "flex";
      outer.style.flexDirection = "column";
      outer.style.justifyContent = "flex-end";
    }
    if (inner) {
      inner.style.height = `${rawHeight}px`;
      inner.style.contain = "layout style";
      if (anchorBottom) {
        inner.style.flexShrink = "0";
      }
    }
    activeOuterRef.current = outer;
    activeInnerRef.current = inner;

    if (anchorBottom && view.scroller) {
      const maxTop = Math.max(0, view.scroller.scrollHeight - view.scroller.clientHeight);
      if (maxTop - view.scroller.scrollTop > 0.5) {
        view.scroller.scrollTop = maxTop;
      }
    }

    const startExpand = () => {
      if (seqRef.current !== seq) return;
      rafRef.current = null;

      outer.style.height = "";
      outer.style.opacity = "";

      const outerAnim = outer.animate(
        [{ height: `${startH}px` }, { height: `${endH}px` }],
        { duration, easing: PULL_EASE, fill: "forwards" },
      );
      const opacityAnim = outer.animate(
        [
          { opacity: 0.28, offset: 0 },
          { opacity: 1, offset: 0.45 },
          { opacity: 1, offset: 1 },
        ],
        { duration, easing: "linear", fill: "forwards" },
      );
      animsRef.current = [outerAnim, opacityAnim];

      if (anchorBottom && view.scroller) {
        const scroller = view.scroller;
        const stickBottom = () => {
          if (seqRef.current !== seq) return;
          const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          if (maxTop - scroller.scrollTop > 0.5) {
            scroller.scrollTop = maxTop;
          }
          rafRef.current = requestAnimationFrame(stickBottom);
        };
        rafRef.current = requestAnimationFrame(stickBottom);
      } else if (scrollDelta > 0.5 && view.scroller) {
        const scroller = view.scroller;
        const baseTop = scroller.scrollTop;
        const syncScroll = () => {
          if (seqRef.current !== seq) return;
          const timing = outerAnim.effect?.getComputedTiming();
          const progress = typeof timing?.progress === "number" ? timing.progress : 1;
          const target = baseTop + scrollDelta * progress;
          // Stay 2px short of absolute bottom on non-tail cards so host followOutput does not
          // re-engage and slam past content below this card.
          const ceiling = Math.max(0, scroller.scrollHeight - scroller.clientHeight - 2);
          const nextTop = Math.min(target, ceiling);
          if (nextTop > scroller.scrollTop + 0.5) {
            scroller.scrollTop = nextTop;
          }
          if (progress < 1) {
            rafRef.current = requestAnimationFrame(syncScroll);
          }
        };
        rafRef.current = requestAnimationFrame(syncScroll);
      }

      const finishOpen = () => {
        if (seqRef.current !== seq) return;
        cleanup(true);
        if (anchorBottom && view.scroller && cutTop > 0) {
          view.scroller.scrollTop = Math.max(
            0,
            view.scroller.scrollHeight - view.scroller.clientHeight,
          );
        }
      };
      outerAnim.finished.then(finishOpen, finishOpen);
      timerRef.current = setTimeout(finishOpen, duration + 90);
    };

    rafRef.current = requestAnimationFrame(startExpand);
  }, [open]);

  function openNow(options: OpenAnimatedOptions = {}) {
    seqRef.current += 1;
    cleanup(true);
    openOptionsRef.current = options;
    shouldAnimateOpenRef.current = true;
    setClosing(null);
    setOpen(true);
  }

  function closeAnimated(
    customBodyRef: RefObject<HTMLElement | null> | undefined,
    anchorRef?: RefObject<HTMLElement | null>,
    optionsOrFallback?: (() => void) | CloseAnimatedOptions,
  ) {
    if (!open) return;
    const options: CloseAnimatedOptions =
      typeof optionsOrFallback === "function"
        ? { onFallbackScroll: optionsOrFallback }
        : (optionsOrFallback ?? {});
    const triggerEdge: DisclosureEdge = options.triggerEdge ?? "top";
    const outer = (customBodyRef?.current ?? bodyRef.current) as HTMLElement | null;
    const anchorEl = anchorRef?.current ?? outer;

    // Capture live visual height BEFORE canceling any in-flight open animation so
    // mid-open reversal collapses smoothly from the exact current height.
    const liveRect = outer?.getBoundingClientRect();
    const currentVisualH = liveRect ? Math.ceil(liveRect.height) : 0;

    const seq = ++seqRef.current;
    shouldAnimateOpenRef.current = false;
    cleanup(true);
    setOpen(false);

    if (prefersReducedMotion() || !outer || !liveRect || currentVisualH <= 0) {
      const held = holdRowForDisclosure(anchorEl, triggerEdge);
      setClosing(null);
      if (!held) options.onFallbackScroll?.();
      return;
    }

    const inner = outer.firstElementChild as HTMLElement | null;
    const fullRect = outer.getBoundingClientRect();
    const rawHeight = Math.max(currentVisualH, Math.ceil(fullRect.height));
    const view = viewportBounds(outer);
    const hiddenAbove = Math.max(0, Math.floor(view.top - fullRect.top));

    const startRollUp = (startH: number, cutTop: number, peekHeaderAfter: boolean) => {
      if (seqRef.current !== seq) return;
      const duration = durationForMotion(startH, options.itemCount, "close");

      outer.style.overflow = "hidden";
      outer.style.pointerEvents = "none";
      outer.style.contain = "layout style paint";
      if (inner) {
        inner.style.height = `${rawHeight}px`;
        inner.style.contain = "layout style";
      }
      activeOuterRef.current = outer;
      activeInnerRef.current = inner;

      const finishClose = () => {
        if (seqRef.current !== seq) return;
        // Keep collapsed 0px/opacity:0 locked until React unmounts outer (prevents 1-frame flash).
        cleanup(false);
        outer.style.height = "0px";
        outer.style.opacity = "0";
        setClosing(null);
        if ((peekHeaderAfter || triggerEdge === "bottom") && anchorEl) {
          requestAnimationFrame(() => {
            scrollWithTopBreath(view.scroller, anchorEl);
          });
        }
      };

      if (typeof outer.animate === "function") {
        // Keep height easing and opacity timeline decoupled so effect-level ease-out
        // never warps opacity into disappearing before the slow landing tail plays.
        const outerAnim = outer.animate(
          [{ height: `${startH}px` }, { height: "0px" }],
          { duration, easing: PULL_EASE, fill: "forwards" },
        );
        const opacityAnim = outer.animate(
          [
            { opacity: 1, offset: 0 },
            { opacity: 0.92, offset: 0.65 },
            { opacity: 0, offset: 1 },
          ],
          { duration, easing: "linear", fill: "forwards" },
        );
        const running: Animation[] = [outerAnim, opacityAnim];
        if (inner) {
          running.push(
            inner.animate(
              [
                { transform: `translateY(-${cutTop}px)` },
                { transform: `translateY(-${cutTop + CLOSE_GLIDE_PX}px)` },
              ],
              { duration, easing: PULL_EASE, fill: "forwards" },
            ),
          );
        }
        animsRef.current = running;
        outerAnim.finished.then(finishClose, finishClose);
        timerRef.current = setTimeout(finishClose, duration + 90);
        return;
      }

      timerRef.current = setTimeout(finishClose, duration);
    };

    setClosing("slide");

    // Case 1: Header is scrolled off the top (e.g. clicking bottom collapse on a tall 80-step trail).
    // Prune invisible steps above the top edge on Frame 0 while bottom-pinning via host holdRow,
    // keeping visible pixels at 0px shift, then roll up ONLY the visible slice smoothly.
    if (hiddenAbove > 24 && rawHeight - hiddenAbove >= 48) {
      const visibleTailH = Math.min(rawHeight - hiddenAbove, Math.ceil(view.height) + 24);
      const cutTop = rawHeight - visibleTailH;
      const held = holdRowForDisclosure(anchorEl, "bottom");

      outer.style.overflow = "hidden";
      outer.style.pointerEvents = "none";
      outer.style.contain = "layout style paint";
      outer.style.height = `${visibleTailH}px`;
      if (inner) {
        inner.style.height = `${rawHeight}px`;
        inner.style.contain = "layout style";
        inner.style.transform = `translateY(-${cutTop}px)`;
      }
      activeOuterRef.current = outer;
      activeInnerRef.current = inner;

      if (!held && view.scroller) {
        view.scroller.scrollTop = Math.max(0, view.scroller.scrollTop - cutTop);
      }

      // Let host readingAnchor commit the Frame-0 bottom-edge scroll compensation before rolling up.
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        startRollUp(visibleTailH, cutTop, true);
      });
      return;
    }

    // Case 2: Header is visible (short trail or super-long trail closed from top).
    // Clamp below-the-fold overflow invisibly on Frame 0, top-pin header, and roll up visibly.
    holdRowForDisclosure(anchorEl, "top");
    const visibleBelowCap = Math.max(120, Math.ceil(view.bottom - fullRect.top) + 24);
    const startH = Math.min(currentVisualH, visibleBelowCap);
    startRollUp(startH, 0, false);
  }

  return {
    open,
    mounted: open || closing !== null,
    closing,
    bodyRef,
    exitStyle: undefined as CSSProperties | undefined,
    openNow,
    closeAnimated,
  };
}
