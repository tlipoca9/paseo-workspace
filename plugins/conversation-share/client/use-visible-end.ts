import { useCallback, useEffect, useRef, useState } from "react";
import type { View } from "react-native";
import { lastVisibleEntry } from "./selection";

function measure(view: View) {
  return new Promise<{ top: number; height: number }>(resolve => {
    view.measureInWindow((_x, top, _width, height) => resolve({ top, height }));
  });
}

export function useVisibleEnd() {
  const viewport = useRef<View>(null);
  const rows = useRef(new Map<number, View>()).current;
  const [visibleEnd, setVisibleEnd] = useState(-1);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refresh = useCallback(() => {
    clearTimeout(timer.current);
    setVisibleEnd(-1);
    // RN Web caches cell offsets when preceding tools expand. Measure actual rendered frames.
    const pending = setTimeout(async () => {
      if (!viewport.current) return;
      const [bounds, frames] = await Promise.all([
        measure(viewport.current),
        Promise.all([...rows].map(async ([index, view]) => ({ index, ...await measure(view) }))),
      ]);
      if (pending === timer.current) setVisibleEnd(lastVisibleEntry(frames, bounds));
    }, 32);
    timer.current = pending;
  }, [rows]);
  useEffect(() => () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  return { viewport, rows, visibleEnd, refresh };
}
