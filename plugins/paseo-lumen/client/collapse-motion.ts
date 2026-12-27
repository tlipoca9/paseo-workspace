import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { holdRowForDisclosure, type DisclosureEdge } from "./scroll-anchor.ts";

// Natural physical pull: brisk immediate response, steady visible glide, slow magnetic landing.
const PULL_EASE = "cubic-bezier(0.2, 0.65, 0.28, 1)";
// Must stay strictly > Paseo's AUTO_SCROLL_RESUME_THRESHOLD_PX (1px) so Frame 1 open
// never fools strategy-web.tsx into re-arming followOutput(true) and slamming to bottom.
const OPEN_START_MIN_PX = 10;
const CLOSE_GLIDE_PX = 16;
// Generous breathing space above the composer / below top bezel when scrolling into view.
const TOP_BREATH_PX = 28;
const BOTTOM_BREATH_PX = 88;
const OFFSCREEN_BUFFER_PX = 64;
const OPEN_SCROLL_TOP_MARGIN_PX = 64;
const STEP_ROW_ESTIMATE_PX = 43;
const MIN_STEP_ROW_PX = 36;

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
  /** True when off-screen steps are deferred until open settles strictly outside the viewport. */
  hasDeferredOffscreen?: boolean;
  /** Called right when the open animation finishes so deferred off-screen items can mount invisibly. */
  onSettled?: (scroller: HTMLElement | null) => void;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window === "undefined" ||
    Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
  );
}

export function computeOpenVisibleSlots(el: HTMLElement | null): number {
  const height = el
    ? viewportBounds(el).height
    : typeof window !== "undefined"
      ? window.innerHeight || 800
      : 800;
  return Math.max(14, Math.ceil((height + OFFSCREEN_BUFFER_PX * 4) / MIN_STEP_ROW_PX));
}

export function computeOpenMotionGeometry(input: {
  rawHeight: number;
  rectTop: number;
  viewTop: number;
  viewBottom: number;
  viewHeight: number;
  anchorBottom: boolean;
  hasScroller: boolean;
  hasDeferredOffscreen?: boolean;
}): { endH: number; scrollDelta: number; cutTop: number } {
  const {
    rawHeight,
    rectTop,
    viewTop,
    viewBottom,
    viewHeight,
    anchorBottom,
    hasScroller,
    hasDeferredOffscreen = false,
  } = input;

  if (anchorBottom) {
    // Glide all the way past the top viewport edge (+64px off-screen) so any remaining
    // earlier steps materialize strictly outside the viewport with zero visible pop-in.
    const offscreenCap = Math.max(240, Math.ceil(viewHeight) + OFFSCREEN_BUFFER_PX);
    const endH = Math.min(rawHeight, offscreenCap);
    return { endH, scrollDelta: 0, cutTop: Math.max(0, rawHeight - endH) };
  }

  const roomBelow = viewBottom - BOTTOM_BREATH_PX - rectTop;
  const overflowsBottom = hasDeferredOffscreen || rawHeight > roomBelow;
  const maxUp = Math.max(0, rectTop - (viewTop + OPEN_SCROLL_TOP_MARGIN_PX));
  const fullScrollNeed = hasDeferredOffscreen ? maxUp : Math.max(0, rawHeight - roomBelow);
  const scrollDelta = overflowsBottom && hasScroller ? Math.min(fullScrollNeed, maxUp) : 0;

  // After scrolling the header upward by scrollDelta, glide strictly past viewBottom (+64px)
  // so remaining off-screen steps attach invisibly below the viewport edge.
  const finalBodyTop = rectTop - scrollDelta;
  const offscreenCap = Math.max(240, Math.ceil(viewBottom - finalBodyTop) + OFFSCREEN_BUFFER_PX);
  const endH = Math.min(rawHeight, offscreenCap);
  return { endH, scrollDelta, cutTop: 0 };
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
  const roRef = useRef<ResizeObserver | null>(null);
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
    if (roRef.current) {
      roRef.current.disconnect();
      roRef.current = null;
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
    const openOptions = openOptionsRef.current;

    const outer = bodyRef.current;
    if (prefersReducedMotion() || !outer || typeof outer.animate !== "function") {
      openOptions.onSettled?.(outer ? viewportBounds(outer).scroller : null);
      return;
    }
    const inner = outer.firstElementChild as HTMLElement | null;

    const seq = ++seqRef.current;
    cleanup(true);

    const rect = outer.getBoundingClientRect();
    const rawHeight = Math.ceil(rect.height);
    if (rawHeight <= OPEN_START_MIN_PX) {
      openOptions.onSettled?.(viewportBounds(outer).scroller);
      return;
    }

    const anchorBottom = Boolean(openOptions.anchorBottom);
    const view = viewportBounds(outer);
    const { endH, scrollDelta } = computeOpenMotionGeometry({
      rawHeight,
      rectTop: rect.top,
      viewTop: view.top,
      viewBottom: view.bottom,
      viewHeight: view.height,
      anchorBottom,
      hasScroller: Boolean(view.scroller),
      hasDeferredOffscreen: Boolean(openOptions.hasDeferredOffscreen),
    });
    const offscreenCap = anchorBottom
      ? Math.max(240, Math.ceil(view.height) + OFFSCREEN_BUFFER_PX)
      : Math.max(240, Math.ceil(view.bottom - (rect.top - scrollDelta)) + OFFSCREEN_BUFFER_PX);
    const startH = Math.min(endH, OPEN_START_MIN_PX);
    const duration = durationForMotion(endH, openOptions.itemCount, "open");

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

      let currentEndH = endH;
      let outerAnim = outer.animate(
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

      const finishOpen = () => {
        if (seqRef.current !== seq) return;
        cleanup(true);
        if (anchorBottom && view.scroller) {
          view.scroller.scrollTop = Math.max(
            0,
            view.scroller.scrollHeight - view.scroller.clientHeight,
          );
        }
        openOptions.onSettled?.(view.scroller);
      };

      const bindFinish = (anim: Animation, fallbackMs: number) => {
        anim.finished.then(() => {
          if (outerAnim === anim) finishOpen();
        }, () => {
          if (outerAnim === anim) finishOpen();
        });
        if (timerRef.current !== null) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          if (outerAnim === anim) finishOpen();
        }, fallbackMs + 90);
      };
      bindFinish(outerAnim, duration);

      // If a short trail grows mid-open (e.g. live step appended while expanding),
      // retarget the height animation smoothly up to offscreenCap so finishOpen never snaps.
      if (inner && currentEndH < offscreenCap && typeof ResizeObserver === "function") {
        const startedAt = performance.now();
        const ro = new ResizeObserver((entries) => {
          if (seqRef.current !== seq) return;
          const observedH = entries[0]?.contentRect.height ?? inner.scrollHeight;
          const nextEndH = Math.min(Math.ceil(observedH), offscreenCap);
          if (nextEndH <= currentEndH + 1) return;
          const liveH = Math.ceil(outer.getBoundingClientRect().height);
          currentEndH = nextEndH;
          const remainingMs = Math.max(140, duration - (performance.now() - startedAt));
          const prevAnim = outerAnim;
          const nextAnim = outer.animate(
            [{ height: `${Math.max(OPEN_START_MIN_PX, liveH)}px` }, { height: `${nextEndH}px` }],
            { duration: remainingMs, easing: PULL_EASE, fill: "forwards" },
          );
          outerAnim = nextAnim;
          animsRef.current = [nextAnim, opacityAnim];
          try {
            prevAnim.cancel();
          } catch {}
          bindFinish(nextAnim, remainingMs);
        });
        ro.observe(inner);
        roRef.current = ro;
      }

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

  function settleNow() {
    seqRef.current += 1;
    shouldAnimateOpenRef.current = false;
    openOptionsRef.current = {};
    cleanup(true);
    setClosing(null);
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
    const inner = (outer?.firstElementChild as HTMLElement | null) ?? null;

    // Capture live visual height AND inner vertical offset BEFORE canceling any in-flight
    // open animation so mid-open reversal collapses smoothly from the exact visible slice.
    const liveRect = outer?.getBoundingClientRect();
    const liveInnerRect = inner?.getBoundingClientRect();
    const currentVisualH = liveRect ? Math.ceil(liveRect.height) : 0;
    const initialCutTop =
      liveRect && liveInnerRect
        ? Math.max(0, Math.round(liveRect.top - liveInnerRect.top))
        : 0;

    const seq = ++seqRef.current;
    shouldAnimateOpenRef.current = false;
    openOptionsRef.current = {};
    cleanup(true);
    setOpen(false);

    if (prefersReducedMotion() || !outer || !liveRect || currentVisualH <= 0) {
      const held = holdRowForDisclosure(anchorEl, triggerEdge);
      setClosing(null);
      if (!held) options.onFallbackScroll?.();
      return;
    }

    const fullRect = outer.getBoundingClientRect();
    const rawHeight = Math.max(currentVisualH, Math.ceil(fullRect.height));
    const view = viewportBounds(outer);
    const hiddenAbove = initialCutTop > 0 ? 0 : Math.max(0, Math.floor(view.top - fullRect.top));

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

    // Case 2: Header is visible (short trail or super-long trail closed from top, or mid-open reversal).
    // Clamp below-the-fold overflow invisibly on Frame 0, top-pin header, and roll up visibly
    // from the exact captured vertical offset (`initialCutTop`) so visible pixels never swap.
    holdRowForDisclosure(anchorEl, "top");
    const visibleBelowCap = Math.max(120, Math.ceil(view.bottom - fullRect.top) + 24);
    const startH = Math.min(currentVisualH, visibleBelowCap);
    startRollUp(startH, initialCutTop, false);
  }

  return {
    open,
    mounted: open || closing !== null,
    closing,
    bodyRef,
    exitStyle: undefined as CSSProperties | undefined,
    openNow,
    settleNow,
    closeAnimated,
  };
}
