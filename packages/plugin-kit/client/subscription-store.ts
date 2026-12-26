type Listener = () => void;
type Connect<T> = (publish: (snapshot: T) => void) => () => void;

export function createSubscriptionStore<T>(initial: T, connect?: Connect<T>) {
  const listeners = new Set<Listener>();
  let snapshot = initial;
  let disposed = false;

  function setSnapshot(next: T) {
    if (disposed || Object.is(snapshot, next)) return;
    snapshot = next;
    for (const notify of [...listeners]) {
      if (!listeners.has(notify)) continue;
      try {
        notify();
      } catch (error) {
        console.error("Plugin store subscriber failed", error);
      }
    }
  }

  const disconnect = connect?.(setSnapshot);
  return {
    getSnapshot: () => snapshot,
    setSnapshot,
    subscribe(listener: Listener) {
      const notify = () => listener();
      if (!disposed) listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.clear();
      try {
        disconnect?.();
      } catch (error) {
        console.error("Plugin store unsubscribe failed", error);
      }
    },
  };
}
