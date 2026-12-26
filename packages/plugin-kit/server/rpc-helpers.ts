type Result<T> =
  | { ok: true; data: T; error: null }
  | { ok: false; data: null; error: string };

/** Preserve the handler's input and context while returning a serializable error. */
export function wrapRpc<Args extends unknown[], T>(handler: (...args: Args) => T) {
  return async (...args: Args): Promise<Result<Awaited<T>>> => {
    try {
      return { ok: true, data: await handler(...args), error: null };
    } catch (error) {
      return {
        ok: false,
        data: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}
