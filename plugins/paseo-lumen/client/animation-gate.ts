export const PASEO_DORMANT_ATTR = "data-paseo-dormant";
export const PASEO_AMBIENT_MOTION_ATTR = "data-paseo-ambient-motion";
export const LUMEN_ANIMATING_ATTR = "data-lumen-animating";

export interface AttributeReader {
  getAttribute(name: string): string | null;
}

export interface HostMotionState {
  readonly isDormant: boolean;
  readonly isAmbientMotionAllowed: boolean;
}

export interface LumenAnimationGateInput {
  readonly isRunning: boolean;
  readonly isInViewport: boolean;
  readonly isDormant: boolean;
  readonly isAmbientMotionAllowed: boolean;
}

export interface ViewportIntersectionEntry<Target> {
  readonly target: Target;
  readonly isIntersecting: boolean;
}

export interface ViewportObserverHandle<Target> {
  observe(target: Target): void;
  unobserve(target: Target): void;
  disconnect(): void;
}

export interface HostAttributeObserverHandle {
  disconnect(): void;
}

export interface LumenAnimationGatePorts<Target extends object> {
  createViewportObserver(
    onEntries: (entries: readonly ViewportIntersectionEntry<Target>[]) => void,
  ): ViewportObserverHandle<Target> | null;
  readHostMotionState(): HostMotionState;
  observeHostMotion(onChange: () => void): HostAttributeObserverHandle | null;
}

export interface LumenAnimationGate<Target extends object> {
  subscribeRunningTarget(
    target: Target,
    listener: (shouldAnimate: boolean) => void,
  ): () => void;
  subscribeHostMotion(listener: (state: HostMotionState) => void): () => void;
  getHostMotionState(): HostMotionState;
  isTargetAnimating(target: Target): boolean;
  getObservedCount(): number;
  dispose(): void;
}

export function readHostMotionState(root: AttributeReader | null): HostMotionState {
  if (root === null) {
    return { isDormant: false, isAmbientMotionAllowed: true };
  }
  const isDormant = root.getAttribute(PASEO_DORMANT_ATTR) === "true";
  const isAmbientMotionDisabled = root.getAttribute(PASEO_AMBIENT_MOTION_ATTR) === "false";
  return {
    isDormant,
    isAmbientMotionAllowed: !isDormant && !isAmbientMotionDisabled,
  };
}

export function shouldAnimateLumenCard(input: LumenAnimationGateInput): boolean {
  return (
    input.isRunning &&
    input.isInViewport &&
    !input.isDormant &&
    input.isAmbientMotionAllowed
  );
}

interface TargetRecord {
  isInViewport: boolean;
  animating: boolean;
  readonly listeners: Set<(shouldAnimate: boolean) => void>;
}

export function createLumenAnimationGate<Target extends object>(
  ports: LumenAnimationGatePorts<Target>,
): LumenAnimationGate<Target> {
  const targets = new Map<Target, TargetRecord>();
  const hostListeners = new Set<(state: HostMotionState) => void>();
  let viewportObserver: ViewportObserverHandle<Target> | null = null;
  let hostObserver: HostAttributeObserverHandle | null = null;
  let hostState: HostMotionState = ports.readHostMotionState();

  function computeTargetAnimating(record: TargetRecord): boolean {
    return shouldAnimateLumenCard({
      isRunning: true,
      isInViewport: record.isInViewport,
      isDormant: hostState.isDormant,
      isAmbientMotionAllowed: hostState.isAmbientMotionAllowed,
    });
  }

  function syncRecord(record: TargetRecord): void {
    const nextAnimating = computeTargetAnimating(record);
    if (nextAnimating === record.animating) return;
    record.animating = nextAnimating;
    for (const listener of record.listeners) {
      listener(nextAnimating);
    }
  }

  function handleIntersections(entries: readonly ViewportIntersectionEntry<Target>[]): void {
    for (const entry of entries) {
      const record = targets.get(entry.target);
      if (!record) continue;
      record.isInViewport = entry.isIntersecting;
      syncRecord(record);
    }
  }

  function handleHostMotionChange(): void {
    const next = ports.readHostMotionState();
    const unchanged =
      next.isDormant === hostState.isDormant &&
      next.isAmbientMotionAllowed === hostState.isAmbientMotionAllowed;
    if (unchanged) return;
    hostState = next;
    for (const listener of hostListeners) {
      listener(next);
    }
    for (const record of targets.values()) {
      syncRecord(record);
    }
  }

  function ensureHostObserver(): void {
    if (hostObserver !== null) return;
    hostState = ports.readHostMotionState();
    hostObserver = ports.observeHostMotion(handleHostMotionChange);
  }

  function ensureViewportObserver(): void {
    if (viewportObserver !== null) return;
    viewportObserver = ports.createViewportObserver(handleIntersections);
  }

  function teardownIdleObservers(): void {
    if (targets.size === 0 && viewportObserver !== null) {
      viewportObserver.disconnect();
      viewportObserver = null;
    }
    if (targets.size === 0 && hostListeners.size === 0 && hostObserver !== null) {
      hostObserver.disconnect();
      hostObserver = null;
    }
  }

  return {
    subscribeRunningTarget(target, listener) {
      ensureHostObserver();
      ensureViewportObserver();

      let record = targets.get(target);
      if (!record) {
        record = {
          isInViewport: false,
          animating: false,
          listeners: new Set(),
        };
        targets.set(target, record);
        viewportObserver?.observe(target);
      }
      record.listeners.add(listener);

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const current = targets.get(target);
        if (!current) return;
        current.listeners.delete(listener);
        if (current.listeners.size === 0) {
          targets.delete(target);
          viewportObserver?.unobserve(target);
          teardownIdleObservers();
        }
      };
    },

    subscribeHostMotion(listener) {
      ensureHostObserver();
      hostListeners.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        hostListeners.delete(listener);
        teardownIdleObservers();
      };
    },

    getHostMotionState() {
      if (hostObserver === null) {
        return ports.readHostMotionState();
      }
      return hostState;
    },

    isTargetAnimating(target) {
      return targets.get(target)?.animating ?? false;
    },

    getObservedCount() {
      return targets.size;
    },

    dispose() {
      targets.clear();
      hostListeners.clear();
      if (viewportObserver !== null) {
        viewportObserver.disconnect();
        viewportObserver = null;
      }
      if (hostObserver !== null) {
        hostObserver.disconnect();
        hostObserver = null;
      }
    },
  };
}

function createBrowserAnimationGatePorts(): LumenAnimationGatePorts<Element> {
  return {
    createViewportObserver(onEntries) {
      if (typeof IntersectionObserver === "undefined") return null;
      return new IntersectionObserver(
        (entries) => {
          onEntries(entries);
        },
        { threshold: 0 },
      );
    },
    readHostMotionState() {
      if (typeof document === "undefined") {
        return { isDormant: false, isAmbientMotionAllowed: true };
      }
      return readHostMotionState(document.documentElement);
    },
    observeHostMotion(onChange) {
      if (typeof MutationObserver === "undefined" || typeof document === "undefined") {
        return null;
      }
      const observer = new MutationObserver(() => {
        onChange();
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: [PASEO_DORMANT_ATTR, PASEO_AMBIENT_MOTION_ATTR],
      });
      return observer;
    },
  };
}

let sharedAnimationGate: LumenAnimationGate<Element> | null = null;

/**
 * Returns the single shared IntersectionObserver + host dormancy gate reused by
 * every animated `paseo-lumen` card and the floating `/btw` overlay.
 */
export function getSharedLumenAnimationGate(): LumenAnimationGate<Element> {
  if (sharedAnimationGate === null) {
    sharedAnimationGate = createLumenAnimationGate(createBrowserAnimationGatePorts());
  }
  return sharedAnimationGate;
}

/** Disposes the shared animation gate observers on plugin unload/reload. */
export function disposeSharedLumenAnimationGate(): void {
  if (sharedAnimationGate === null) return;
  sharedAnimationGate.dispose();
  sharedAnimationGate = null;
}
