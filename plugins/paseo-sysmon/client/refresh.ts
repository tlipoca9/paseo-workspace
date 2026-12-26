export const refreshInterval = 5_000;

// The host can keep an inactive drawer mounted. Observe both the drawer and the page.
export function startRefresh(
  testId: string,
  read: (signal: AbortSignal) => Promise<void>,
  page: Pick<Document, "hidden" | "querySelector" | "addEventListener" | "removeEventListener"> | undefined =
    typeof document === "undefined" ? undefined : document,
) {
  const lifetime = new AbortController();
  const panel = page?.querySelector(`[data-testid="${testId}"]`);
  let visible = true;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const active = () => !lifetime.signal.aborted && visible && !page?.hidden;

  async function update() {
    clearTimeout(timer);
    if (!active() || pending) return;
    pending = true;
    try {
      await read(lifetime.signal);
    } finally {
      pending = false;
      if (active()) timer = setTimeout(update, refreshInterval);
    }
  }

  page?.addEventListener("visibilitychange", update);
  let observer: IntersectionObserver | undefined;
  if (panel && typeof IntersectionObserver !== "undefined") {
    visible = false;
    observer = new IntersectionObserver(entries => {
      visible = entries.at(-1)?.isIntersecting ?? false;
      void update();
    });
    observer.observe(panel);
  } else {
    void update();
  }
  return {
    update,
    dispose() {
      lifetime.abort();
      clearTimeout(timer);
      page?.removeEventListener("visibilitychange", update);
      observer?.disconnect();
    },
  };
}
