import type { BtwThinkingOption } from "./btw-contracts.ts";

const FAST_THINKING_ORDER = ["false", "off", "none", "minimal", "low"] as const;

function sentenceCase(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
}

function splitCompactLabel(value: string): string {
  return value
    .replace(/[_-]+/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Formats a provider thinking option label consistently with Paseo's native composer. */
export function formatBtwThinkingLabel(option: { id: string; label?: string | null }): string {
  const raw = (option.label ?? option.id).trim();
  const compact = raw.replace(/[\s_-]+/g, "").toLowerCase();
  if (compact === "xhigh" || compact === "extrahigh") {
    return "Extra high";
  }
  return sentenceCase(splitCompactLabel(raw));
}

/** Picks the fastest/lightest thinking level supported by a model. */
export function pickFastThinkingOptionFromList(
  options: readonly BtwThinkingOption[] | null | undefined,
): BtwThinkingOption | undefined {
  if (!options || options.length === 0) return undefined;
  for (const candidate of FAST_THINKING_ORDER) {
    const match = options.find((opt) => opt.id.toLowerCase() === candidate);
    if (match) return match;
  }
  return options[0];
}

export interface ResolvedBtwThinking {
  thinkingOptionId?: string;
  label: string | null;
}

/**
 * Resolves a requested `/btw` thinking preference (`""` = fastest for model,
 * `"follow"` = match main agent's active thinking option, or an explicit option id)
 * against the target model's supported `thinkingOptions`.
 */
export function resolveBtwThinkingOption(input: {
  requestedThinking?: string | null;
  mainThinkingOptionId?: string | null;
  options: readonly BtwThinkingOption[] | null | undefined;
  defaultThinkingOptionId?: string | null;
}): ResolvedBtwThinking {
  const options = input.options ?? [];
  if (options.length === 0) {
    return { thinkingOptionId: undefined, label: null };
  }

  const findOption = (id?: string | null): BtwThinkingOption | undefined => {
    const clean = (id ?? "").trim().toLowerCase();
    if (!clean) return undefined;
    return options.find((opt) => opt.id.toLowerCase() === clean);
  };

  const requested = (input.requestedThinking ?? "").trim();
  const lower = requested.toLowerCase();

  if (lower === "follow") {
    const fromMain = findOption(input.mainThinkingOptionId);
    if (fromMain) {
      return {
        thinkingOptionId: fromMain.id,
        label: formatBtwThinkingLabel(fromMain),
      };
    }
    const fromDefault = findOption(input.defaultThinkingOptionId);
    if (fromDefault) {
      return {
        thinkingOptionId: fromDefault.id,
        label: formatBtwThinkingLabel(fromDefault),
      };
    }
  } else if (requested && lower !== "fast" && lower !== "auto") {
    const exact = findOption(requested);
    if (exact) {
      return {
        thinkingOptionId: exact.id,
        label: formatBtwThinkingLabel(exact),
      };
    }
  }

  const fast = pickFastThinkingOptionFromList(options);
  if (fast) {
    return {
      thinkingOptionId: fast.id,
      label: formatBtwThinkingLabel(fast),
    };
  }
  return { thinkingOptionId: undefined, label: null };
}
