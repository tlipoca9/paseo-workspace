import { useEffect, type RefObject } from "react";

const dormant = "data-paseo-dormant";
const ambientMotion = "data-paseo-ambient-motion";
const animating = "data-lumen-animating";

// Only running trails subscribe. Visibility and motion changes never rerender the timeline.
export function createAnimationGate() {
  const targets = new Map<Element, boolean>();
  let viewport: IntersectionObserver | undefined;
  let attributes: MutationObserver | undefined;
  let motion: MediaQueryList | undefined;

  function update(target: Element) {
    const root = document.documentElement;
    const active =
      targets.get(target) &&
      !document.hidden &&
      !motion?.matches &&
      root.getAttribute(dormant) !== "true" &&
      root.getAttribute(ambientMotion) !== "false";
    if (active) target.setAttribute(animating, "true");
    else target.removeAttribute(animating);
  }

  function refresh() {
    for (const target of targets.keys()) update(target);
  }

  function connect() {
    viewport = new IntersectionObserver((entries, observer) => {
      if (observer !== viewport) return;
      for (const { target, isIntersecting } of entries) {
        if (!targets.has(target)) continue;
        targets.set(target, isIntersecting);
        update(target);
      }
    });
    attributes = new MutationObserver(refresh);
    attributes.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [dormant, ambientMotion],
    });
    motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    motion.addEventListener("change", refresh);
    document.addEventListener("visibilitychange", refresh);
  }

  function dispose() {
    if (!viewport) return;
    viewport.disconnect();
    viewport = undefined;
    attributes?.disconnect();
    attributes = undefined;
    motion?.removeEventListener("change", refresh);
    motion = undefined;
    document.removeEventListener("visibilitychange", refresh);
    for (const target of targets.keys()) target.removeAttribute(animating);
    targets.clear();
  }

  function observe(target: Element) {
    if (
      typeof IntersectionObserver === "undefined" ||
      typeof MutationObserver === "undefined" ||
      typeof window === "undefined" ||
      !window.matchMedia
    )
      return;
    if (!viewport) connect();
    targets.set(target, false);
    viewport!.observe(target);
    return () => {
      if (!targets.delete(target)) return;
      viewport?.unobserve(target);
      target.removeAttribute(animating);
      if (!targets.size) dispose();
    };
  }

  return { observe, dispose };
}

const gate = createAnimationGate();
export const disposeSharedLumenAnimationGate = gate.dispose;

export function useTrailAnimation(ref: RefObject<Element | null>, running: boolean) {
  useEffect(() => {
    if (running && ref.current) return gate.observe(ref.current);
  }, [ref, running]);
}
