import { useCallback, useEffect, useRef, useState } from "react";
import type { View } from "react-native";
import { lastVisibleEntry } from "./selection";

function measure(view: View) {
  return new Promise<{ top: number; height: number }>((resolve) => {
    view.measureInWindow((_x, top, _width, height) => resolve({ top, height }));
  });
}

export function useVisibleEnd() {
  const viewport = useRef<View>(null);
  const rows = useRef(new Map<number, View>()).current;
  const [visibleEnd, setVisibleEnd] = useState(-1);
  const revision = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refresh = useCallback(() => {
    const current = ++revision.current;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!viewport.current) return;
      // RN Web caches cell offsets when only preceding siblings resize.
      // Measure rendered rows so expanding a tool cannot select hidden records.
      void Promise.all([
        measure(viewport.current),
        Promise.all(
          [...rows].map(async ([index, view]) => ({
            index,
            ...(await measure(view)),
          })),
        ),
      ]).then(([bounds, frames]) => {
        if (revision.current === current)
          setVisibleEnd(lastVisibleEntry(frames, bounds));
      });
    }, 32);
  }, [rows]);
  useEffect(
    () => () => {
      ++revision.current;
      clearTimeout(timer.current);
    },
    [],
  );
  return { viewport, rows, visibleEnd, refresh };
}
