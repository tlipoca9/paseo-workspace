import { useEffect, useMemo, useRef } from "react";

type Key = Partial<Pick<KeyboardEvent, "key" | "keyCode" | "isComposing">>;
type Input = HTMLInputElement | HTMLTextAreaElement;

// Global shortcuts can fire on a different element after candidate selection.
const composing = new Set<object>();
let lastEnd = -Infinity;
const now = () => globalThis.performance?.now() ?? Date.now();

export function isGlobalImeKeyEvent(event: Key & { nativeEvent?: Key }): boolean {
  if (composing.size) return true;
  for (const key of [event, event.nativeEvent]) {
    if (key?.isComposing || key?.keyCode === 229 || key?.key === "Process") return true;
  }
  const key = event.key ?? event.nativeEvent?.key;
  return (key === "Enter" || key === "Escape") && now() - lastEnd <= 35;
}

export function useImeGuard<T extends Input = Input>(onCommit?: (value: string) => void) {
  const commit = useRef(onCommit);
  commit.current = onCommit;
  const guard = useMemo(() => {
    const token = {};
    const reset = () => { composing.delete(token); };
    return {
      isComposing: () => composing.has(token),
      isImeEvent: isGlobalImeKeyEvent,
      reset,
      compositionProps: {
        onCompositionStart() { composing.add(token); },
        onCompositionEnd(event: { currentTarget: T | HTMLDivElement }) {
          reset();
          lastEnd = now();
          if ("value" in event.currentTarget) commit.current?.(event.currentTarget.value);
        },
        onBlur: reset,
      },
    };
  }, []);
  useEffect(() => guard.reset, [guard]);
  return guard;
}
