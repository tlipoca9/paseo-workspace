export interface ExpandedSnippet {
  text: string;
  selection: { start: number; end: number };
}

interface ClosingBraceResult {
  defaultText: string;
  nextIndex: number;
}

function findClosingBrace(body: string, contentStart: number): ClosingBraceResult | null {
  let defaultText = "";
  let j = contentStart;
  while (j < body.length) {
    const ch = body[j];
    if (ch === "\\" && j + 1 < body.length && body[j + 1] === "}") {
      defaultText += "}";
      j += 2;
      continue;
    }
    if (ch === "}") {
      return { defaultText, nextIndex: j + 1 };
    }
    defaultText += ch;
    j += 1;
  }
  return null;
}

export function expandSnippet(body: string, args?: string): ExpandedSnippet {
  const trimmed = args?.trim() ?? "";
  const hasArgs = trimmed.length > 0;

  let text = "";
  let anchorSelection: { start: number; end: number } | null = null;
  let i = 0;

  while (i < body.length) {
    if (body.startsWith("\\$0", i)) {
      text += "$0";
      i += 3;
      continue;
    }
    if (body.startsWith("\\${0:", i)) {
      text += "${0:";
      i += 5;
      continue;
    }
    if (body.startsWith("$0", i)) {
      if (anchorSelection === null) {
        const start = text.length;
        if (hasArgs) {
          text += trimmed;
          const end = start + trimmed.length;
          anchorSelection = { start: end, end };
        } else {
          anchorSelection = { start, end: start };
        }
      }
      i += 2;
      continue;
    }
    if (body.startsWith("${0:", i)) {
      const closed = findClosingBrace(body, i + 4);
      if (closed !== null) {
        if (anchorSelection === null) {
          const start = text.length;
          if (hasArgs) {
            text += trimmed;
            const end = start + trimmed.length;
            anchorSelection = { start: end, end };
          } else {
            text += closed.defaultText;
            anchorSelection = { start, end: start + closed.defaultText.length };
          }
        } else {
          text += closed.defaultText;
        }
        i = closed.nextIndex;
        continue;
      }
      text += "${0:";
      i += 4;
      continue;
    }
    text += body[i];
    i += 1;
  }

  if (anchorSelection !== null) {
    return { text, selection: anchorSelection };
  }

  if (hasArgs) {
    text += text.includes("\n") ? `\n\n${trimmed}` : ` ${trimmed}`;
  }

  return {
    text,
    selection: { start: text.length, end: text.length },
  };
}
