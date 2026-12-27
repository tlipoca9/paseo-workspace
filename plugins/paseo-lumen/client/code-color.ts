export type SyntaxTokenKind =
  | "plain"
  | "comment"
  | "keyword"
  | "command"
  | "string"
  | "variable"
  | "flag"
  | "number"
  | "type"
  | "function"
  | "property"
  | "operator"
  | "punctuation"
  | "heading"
  | "success"
  | "warning"
  | "danger"
  | "muted";

export type AnsiNamedColor =
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "bright-black"
  | "bright-red"
  | "bright-green"
  | "bright-yellow"
  | "bright-blue"
  | "bright-magenta"
  | "bright-cyan"
  | "bright-white";

export interface ColoredSpan {
  text: string;
  token?: SyntaxTokenKind;
  ansiFg?: AnsiNamedColor;
  ansiBg?: AnsiNamedColor;
  rgbFg?: string;
  rgbBg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  diffChanged?: boolean;
}

const MAX_COLORIZED_LINES = 2000;
const ESC = "\x1b";
// Matches ANSI CSI sequences (SGR + cursor/erase controls) and OSC sequences (hyperlinks/titles).
const ANSI_TOKEN_RE = /\x1b\[([0-9;?]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const HAS_ANSI_RE = /\x1b(?:\[|\])/;

const ANSI_STD_COLORS: readonly AnsiNamedColor[] = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
];

const ANSI_BRIGHT_COLORS: readonly AnsiNamedColor[] = [
  "bright-black",
  "bright-red",
  "bright-green",
  "bright-yellow",
  "bright-blue",
  "bright-magenta",
  "bright-cyan",
  "bright-white",
];

export function stripAnsi(text: string): string {
  if (!text || (!HAS_ANSI_RE.test(text) && !text.includes("\r"))) return text;
  const cleaned = text.replace(ANSI_TOKEN_RE, "");
  return cleaned
    .split("\n")
    .map((line) => resolveCarriageReturns(line))
    .join("\n");
}

function resolveCarriageReturns(line: string): string {
  if (!line.includes("\r")) return line;
  const parts = line.split("\r");
  let acc = "";
  for (const part of parts) {
    if (part.length === 0) continue;
    acc = part.length >= acc.length ? part : part + acc.slice(part.length);
  }
  return acc;
}

function xterm256ToColor(code: number): { named?: AnsiNamedColor; rgb?: string } {
  if (code < 0 || code > 255) return {};
  if (code < 8) return { named: ANSI_STD_COLORS[code] };
  if (code < 16) return { named: ANSI_BRIGHT_COLORS[code - 8] };
  if (code < 232) {
    const idx = code - 16;
    const levels = [0, 95, 135, 175, 215, 255];
    const r = levels[Math.floor(idx / 36)]!;
    const g = levels[Math.floor((idx % 36) / 6)]!;
    const b = levels[idx % 6]!;
    return { rgb: `rgb(${r}, ${g}, ${b})` };
  }
  const gray = 8 + (code - 232) * 10;
  return { rgb: `rgb(${gray}, ${gray}, ${gray})` };
}

interface AnsiState {
  fg?: AnsiNamedColor;
  bg?: AnsiNamedColor;
  rgbFg?: string;
  rgbBg?: string;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
}

function emptyAnsiState(): AnsiState {
  return { bold: false, dim: false, italic: false, underline: false, strike: false };
}

function applySgrParams(state: AnsiState, rawParams: string): void {
  const nums =
    rawParams.length === 0
      ? [0]
      : rawParams.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
  for (let i = 0; i < nums.length; i += 1) {
    const code = nums[i]!;
    if (!Number.isFinite(code)) continue;
    if (code === 0) {
      state.fg = undefined;
      state.bg = undefined;
      state.rgbFg = undefined;
      state.rgbBg = undefined;
      state.bold = false;
      state.dim = false;
      state.italic = false;
      state.underline = false;
      state.strike = false;
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 9) {
      state.strike = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 29) {
      state.strike = false;
    } else if (code >= 30 && code <= 37) {
      state.fg = ANSI_STD_COLORS[code - 30];
      state.rgbFg = undefined;
    } else if (code === 39) {
      state.fg = undefined;
      state.rgbFg = undefined;
    } else if (code >= 40 && code <= 47) {
      state.bg = ANSI_STD_COLORS[code - 40];
      state.rgbBg = undefined;
    } else if (code === 49) {
      state.bg = undefined;
      state.rgbBg = undefined;
    } else if (code >= 90 && code <= 97) {
      state.fg = ANSI_BRIGHT_COLORS[code - 90];
      state.rgbFg = undefined;
    } else if (code >= 100 && code <= 107) {
      state.bg = ANSI_BRIGHT_COLORS[code - 100];
      state.rgbBg = undefined;
    } else if ((code === 38 || code === 48) && i + 1 < nums.length) {
      const isFg = code === 38;
      const mode = nums[i + 1];
      if (mode === 5 && i + 2 < nums.length) {
        const mapped = xterm256ToColor(nums[i + 2]!);
        if (isFg) {
          state.fg = mapped.named;
          state.rgbFg = mapped.rgb;
        } else {
          state.bg = mapped.named;
          state.rgbBg = mapped.rgb;
        }
        i += 2;
      } else if (mode === 2 && i + 4 < nums.length) {
        const r = Math.min(255, Math.max(0, nums[i + 2]!));
        const g = Math.min(255, Math.max(0, nums[i + 3]!));
        const b = Math.min(255, Math.max(0, nums[i + 4]!));
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          const rgb = `rgb(${r}, ${g}, ${b})`;
          if (isFg) {
            state.fg = undefined;
            state.rgbFg = rgb;
          } else {
            state.bg = undefined;
            state.rgbBg = rgb;
          }
        }
        i += 4;
      }
    }
  }
}

function buildAnsiSpan(text: string, state: AnsiState): ColoredSpan {
  const span: ColoredSpan = { text };
  if (state.fg) span.ansiFg = state.fg;
  if (state.bg) span.ansiBg = state.bg;
  if (state.rgbFg) span.rgbFg = state.rgbFg;
  if (state.rgbBg) span.rgbBg = state.rgbBg;
  if (state.bold) span.bold = true;
  if (state.dim) span.dim = true;
  if (state.italic) span.italic = true;
  if (state.underline) span.underline = true;
  if (state.strike) span.strike = true;
  return span;
}

export function parseAnsiLines(lines: readonly string[]): ColoredSpan[][] {
  const state = emptyAnsiState();
  return lines.map((rawLine) => {
    const line = resolveCarriageReturns(rawLine);
    const spans: ColoredSpan[] = [];
    ANSI_TOKEN_RE.lastIndex = 0;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ANSI_TOKEN_RE.exec(line)) !== null) {
      if (match.index > lastIndex) {
        spans.push(buildAnsiSpan(line.slice(lastIndex, match.index), state));
      }
      if (match[2] === "m") {
        applySgrParams(state, match[1] ?? "");
      }
      lastIndex = ANSI_TOKEN_RE.lastIndex;
    }
    if (lastIndex < line.length) {
      spans.push(buildAnsiSpan(line.slice(lastIndex), state));
    }
    return spans.length > 0 ? spans : [{ text: "" }];
  });
}

function pushToken(spans: ColoredSpan[], text: string, token?: SyntaxTokenKind): void {
  if (!text) return;
  const kind = token === "plain" ? undefined : token;
  const prev = spans[spans.length - 1];
  if (prev && prev.token === kind && !prev.ansiFg && !prev.rgbFg && !prev.bold) {
    prev.text += text;
    return;
  }
  spans.push(kind ? { text, token: kind } : { text });
}

// ── Shell / Bash tokenizer (with heredoc + interpolated "$VAR" support) ────

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "function",
  "return",
  "exit",
  "export",
  "local",
  "readonly",
  "unset",
  "declare",
  "typeset",
  "set",
  "shopt",
  "trap",
  "eval",
  "exec",
  "source",
  "true",
  "false",
  "select",
  "time",
  "coproc",
]);

function pushInterpolatedDoubleQuoted(spans: ColoredSpan[], text: string): void {
  const re = /\\[\s\S]|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9?@#*$!-]/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      pushToken(spans, text.slice(last, match.index), "string");
    }
    const token = match[0].startsWith("$") ? "variable" : "operator";
    pushToken(spans, match[0], token);
    last = re.lastIndex;
  }
  if (last < text.length) {
    pushToken(spans, text.slice(last), "string");
  }
}

function tokenizeHeredocBody(line: string, expandVars: boolean): ColoredSpan[] {
  if (!expandVars) return [{ text: line, token: "string" }];
  const spans: ColoredSpan[] = [];
  const re = /\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    if (match.index > last) pushToken(spans, line.slice(last, match.index), "string");
    pushToken(spans, match[0], "variable");
    last = re.lastIndex;
  }
  if (last < line.length) pushToken(spans, line.slice(last), "string");
  return spans.length > 0 ? spans : [{ text: "" }];
}

function tokenizeBashLines(lines: readonly string[]): ColoredSpan[][] {
  let heredoc: { delimiter: string; stripTabs: boolean; expandVars: boolean } | null = null;

  return lines.map((line) => {
    if (heredoc) {
      const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate.trim() === heredoc.delimiter) {
        heredoc = null;
        return [{ text: line, token: "keyword" }];
      }
      return tokenizeHeredocBody(line, heredoc.expandVars);
    }

    const spans: ColoredSpan[] = [];
    let i = 0;
    let expectCommand = true;
    const len = line.length;

    while (i < len) {
      const ch = line[i]!;

      // Whitespace
      if (ch === " " || ch === "\t") {
        let j = i + 1;
        while (j < len && (line[j] === " " || line[j] === "\t")) j += 1;
        pushToken(spans, line.slice(i, j));
        i = j;
        continue;
      }

      // Comment (# at start or after whitespace / operator)
      if (ch === "#" && (i === 0 || /[\s;(&|]/.test(line[i - 1]!))) {
        pushToken(spans, line.slice(i), "comment");
        break;
      }

      // Heredoc operator: <<-?'EOF' or <<EOF
      if (ch === "<" && line[i + 1] === "<" && line[i + 2] !== "<") {
        const hdMatch = /^(<<-?)([ \t]*)(['"]?)([A-Za-z_][A-Za-z0-9_]*)\3/.exec(line.slice(i));
        if (hdMatch) {
          pushToken(spans, hdMatch[1]!, "operator");
          if (hdMatch[2]) pushToken(spans, hdMatch[2]);
          pushToken(spans, `${hdMatch[3]}${hdMatch[4]}${hdMatch[3]}`, "keyword");
          heredoc = {
            delimiter: hdMatch[4]!,
            stripTabs: hdMatch[1] === "<<-",
            expandVars: hdMatch[3] === "",
          };
          i += hdMatch[0].length;
          expectCommand = false;
          continue;
        }
      }

      // Single-quoted string
      if (ch === "'") {
        const end = line.indexOf("'", i + 1);
        const slice = end === -1 ? line.slice(i) : line.slice(i, end + 1);
        pushToken(spans, slice, "string");
        i += slice.length;
        expectCommand = false;
        continue;
      }

      // Double-quoted string (with variable interpolation)
      if (ch === '"') {
        let j = i + 1;
        while (j < len) {
          if (line[j] === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (line[j] === '"') {
            j += 1;
            break;
          }
          j += 1;
        }
        pushInterpolatedDoubleQuoted(spans, line.slice(i, j));
        i = j;
        expectCommand = false;
        continue;
      }

      // Backtick command substitution
      if (ch === "`") {
        const end = line.indexOf("`", i + 1);
        const slice = end === -1 ? line.slice(i) : line.slice(i, end + 1);
        pushToken(spans, slice, "command");
        i += slice.length;
        expectCommand = false;
        continue;
      }

      // Variable expansion $VAR / ${VAR} / $(...)
      if (ch === "$") {
        if (line[i + 1] === "(") {
          pushToken(spans, "$(", "operator");
          i += 2;
          expectCommand = true;
          continue;
        }
        const varMatch = /^\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?@#*$!-])/.exec(
          line.slice(i),
        );
        if (varMatch) {
          pushToken(spans, varMatch[0], "variable");
          i += varMatch[0].length;
          expectCommand = false;
          continue;
        }
      }

      // Operators & redirections
      const opMatch = /^(?:\d*>&\d+|\d*>>|\d*<<<|\d*[<>]|&&|\|\||;;|[|;&()])/.exec(line.slice(i));
      if (opMatch) {
        const op = opMatch[0];
        pushToken(spans, op, "operator");
        i += op.length;
        if (op === "&&" || op === "||" || op === "|" || op === ";" || op === "(" || op === "&") {
          expectCommand = true;
        } else {
          expectCommand = false;
        }
        continue;
      }

      // Word token
      let j = i;
      while (j < len && !/[\s'"`|;&()<>]/.test(line[j]!)) {
        if (line[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        j += 1;
      }
      if (j === i) {
        pushToken(spans, ch);
        i += 1;
        continue;
      }
      const word = line.slice(i, j);
      i = j;

      // Variable assignment: FOO=bar (only in command position or after export/local)
      const assignIdx = word.indexOf("=");
      if (assignIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word.slice(0, assignIdx))) {
        pushToken(spans, word.slice(0, assignIdx), "variable");
        pushToken(spans, "=", "operator");
        const rhs = word.slice(assignIdx + 1);
        if (rhs) {
          if (/^\d+(?:\.\d+)*$/.test(rhs)) pushToken(spans, rhs, "number");
          else if (rhs.includes("$")) pushInterpolatedDoubleQuoted(spans, rhs);
          else pushToken(spans, rhs, "plain");
        }
        continue;
      }

      // CLI flag: -euo, --flag, --key=val
      if (!expectCommand && /^--?[A-Za-z0-9][\w-]*(=.*)?$/.test(word)) {
        const eq = word.indexOf("=");
        if (eq > 0) {
          pushToken(spans, word.slice(0, eq), "flag");
          pushToken(spans, "=", "operator");
          pushToken(spans, word.slice(eq + 1), "string");
        } else {
          pushToken(spans, word, "flag");
        }
        continue;
      }

      if (SHELL_KEYWORDS.has(word)) {
        pushToken(spans, word, "keyword");
        expectCommand =
          word === "then" ||
          word === "do" ||
          word === "else" ||
          word === "elif" ||
          word === "time" ||
          word === "exec";
        continue;
      }

      if (expectCommand) {
        pushToken(spans, word, "command");
        expectCommand = false;
        continue;
      }

      if (/^-?\d+(?:\.\d+)?$/.test(word)) {
        pushToken(spans, word, "number");
      } else {
        pushToken(spans, word, "plain");
      }
    }

    return spans.length > 0 ? spans : [{ text: "" }];
  });
}

// ── General code / JSON / YAML / TOML tokenizer ───────────────────────────

const CODE_KEYWORDS: Record<string, ReadonlySet<string>> = {
  typescript: new Set([
    "import", "export", "from", "as", "type", "interface", "enum", "class", "extends",
    "implements", "function", "const", "let", "var", "return", "if", "else", "switch",
    "case", "default", "for", "of", "in", "while", "do", "break", "continue", "try",
    "catch", "finally", "throw", "new", "async", "await", "yield", "typeof", "keyof",
    "readonly", "private", "public", "protected", "static", "abstract", "override",
    "declare", "satisfies", "true", "false", "null", "undefined", "void", "this", "super",
  ]),
  javascript: new Set([
    "import", "export", "from", "as", "class", "extends", "function", "const", "let",
    "var", "return", "if", "else", "switch", "case", "default", "for", "of", "in",
    "while", "do", "break", "continue", "try", "catch", "finally", "throw", "new",
    "async", "await", "yield", "typeof", "true", "false", "null", "undefined", "void",
    "this", "super",
  ]),
  go: new Set([
    "package", "import", "func", "type", "struct", "interface", "map", "chan", "var",
    "const", "return", "if", "else", "switch", "case", "default", "for", "range",
    "break", "continue", "goto", "defer", "go", "select", "fallthrough", "true",
    "false", "nil", "iota", "error", "string", "int", "int64", "uint64", "bool", "byte", "any",
  ]),
  python: new Set([
    "import", "from", "as", "def", "class", "return", "if", "elif", "else", "for", "in",
    "while", "break", "continue", "pass", "try", "except", "finally", "raise", "with",
    "lambda", "yield", "async", "await", "and", "or", "not", "is", "True", "False", "None",
  ]),
  rust: new Set([
    "use", "mod", "pub", "fn", "let", "mut", "const", "static", "struct", "enum", "trait",
    "impl", "for", "in", "while", "loop", "if", "else", "match", "return", "break",
    "continue", "async", "await", "move", "ref", "where", "type", "as", "unsafe",
    "extern", "crate", "self", "Self", "super", "true", "false", "Some", "None", "Ok", "Err",
  ]),
  sql: new Set([
    "select", "from", "where", "join", "left", "right", "inner", "outer", "on", "group",
    "by", "order", "having", "limit", "offset", "insert", "into", "values", "update",
    "set", "delete", "create", "alter", "drop", "table", "index", "view", "as", "and",
    "or", "not", "in", "is", "null", "true", "false", "distinct", "case", "when", "then",
    "else", "end", "with", "union", "all",
  ]),
  css: new Set([
    "@media", "@keyframes", "@supports", "@import", "@layer", "important", "from", "to",
    "none", "auto", "inherit", "initial", "unset", "transparent", "currentColor",
  ]),
};

function tokenizeJsonLines(lines: readonly string[]): ColoredSpan[][] {
  const tokenRe =
    /("(?:\\[\s\S]|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\],:]/g;
  return lines.map((line) => {
    const spans: ColoredSpan[] = [];
    let last = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRe.exec(line)) !== null) {
      if (match.index > last) pushToken(spans, line.slice(last, match.index));
      const full = match[0];
      if (match[1] !== undefined) {
        if (match[2] !== undefined) {
          pushToken(spans, match[1], "property");
          pushToken(spans, match[2], "punctuation");
        } else {
          pushToken(spans, match[1], "string");
        }
      } else if (/^(?:true|false|null)$/.test(full)) {
        pushToken(spans, full, "keyword");
      } else if (/^-?\d/.test(full)) {
        pushToken(spans, full, "number");
      } else {
        pushToken(spans, full, "punctuation");
      }
      last = tokenRe.lastIndex;
    }
    if (last < line.length) pushToken(spans, line.slice(last));
    return spans.length > 0 ? spans : [{ text: "" }];
  });
}

function tokenizeYamlLines(lines: readonly string[]): ColoredSpan[][] {
  return lines.map((line) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("#")) return [{ text: line, token: "comment" }];
    const kvMatch = /^([ \t]*(?:-[ \t]+)?)([\w.-]+)([ \t]*:[ \t]*)(.*)$/.exec(line);
    if (!kvMatch) return [{ text: line }];
    const spans: ColoredSpan[] = [];
    if (kvMatch[1]) pushToken(spans, kvMatch[1], "punctuation");
    pushToken(spans, kvMatch[2]!, "property");
    pushToken(spans, kvMatch[3]!, "punctuation");
    const rest = kvMatch[4]!;
    if (rest) {
      if (rest.startsWith("#")) pushToken(spans, rest, "comment");
      else if (/^(?:true|false|null|~)$/i.test(rest.trim())) pushToken(spans, rest, "keyword");
      else if (/^-?\d+(?:\.\d+)?$/.test(rest.trim())) pushToken(spans, rest, "number");
      else pushToken(spans, rest, "string");
    }
    return spans;
  });
}

function tokenizeGenericCodeLines(lines: readonly string[], language: string): ColoredSpan[][] {
  const keywords = CODE_KEYWORDS[language] ?? CODE_KEYWORDS.typescript!;
  const hashComment = language === "python" || language === "toml";
  const dashComment = language === "sql";
  const caseInsensitive = language === "sql";
  let inBlockComment = false;

  return lines.map((line) => {
    const spans: ColoredSpan[] = [];
    let i = 0;
    const len = line.length;

    while (i < len) {
      if (inBlockComment) {
        const end = line.indexOf("*/", i);
        if (end === -1) {
          pushToken(spans, line.slice(i), "comment");
          break;
        }
        pushToken(spans, line.slice(i, end + 2), "comment");
        i = end + 2;
        inBlockComment = false;
        continue;
      }

      const ch = line[i]!;

      // Line comments
      if (
        (ch === "/" && line[i + 1] === "/") ||
        (hashComment && ch === "#") ||
        (dashComment && ch === "-" && line[i + 1] === "-")
      ) {
        pushToken(spans, line.slice(i), "comment");
        break;
      }

      // Block comment start
      if (ch === "/" && line[i + 1] === "*") {
        const end = line.indexOf("*/", i + 2);
        if (end === -1) {
          pushToken(spans, line.slice(i), "comment");
          inBlockComment = true;
          break;
        }
        pushToken(spans, line.slice(i, end + 2), "comment");
        i = end + 2;
        continue;
      }

      // Strings
      if (ch === '"' || ch === "'" || ch === "`") {
        let j = i + 1;
        while (j < len) {
          if (line[j] === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (line[j] === ch) {
            j += 1;
            break;
          }
          j += 1;
        }
        pushToken(spans, line.slice(i, j), "string");
        i = j;
        continue;
      }

      // Numbers
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
        const numMatch = /^(?:0x[0-9a-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/.exec(
          line.slice(i),
        );
        if (numMatch) {
          pushToken(spans, numMatch[0], "number");
          i += numMatch[0].length;
          continue;
        }
      }

      // Identifiers / keywords / functions / types
      if (/[A-Za-z_@$]/.test(ch)) {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_$-]/.test(line[j]!) && (language === "css" || line[j] !== "-")) {
          j += 1;
        }
        const ident = line.slice(i, j);
        const lookup = caseInsensitive ? ident.toLowerCase() : ident;
        if (keywords.has(lookup)) {
          pushToken(spans, ident, "keyword");
        } else if (line[j] === "(") {
          pushToken(spans, ident, "function");
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(ident) && ident.length > 1) {
          pushToken(spans, ident, "type");
        } else {
          pushToken(spans, ident, "plain");
        }
        i = j;
        continue;
      }

      // Operators
      if (/[=<>!+\-*/%&|^~?:]/.test(ch)) {
        pushToken(spans, ch, "operator");
        i += 1;
        continue;
      }

      pushToken(spans, ch, "plain");
      i += 1;
    }

    return spans.length > 0 ? spans : [{ text: "" }];
  });
}

// ── Semantic plain-output highlighting (when stdout has no ANSI codes) ────

function looksLikeJson(lines: readonly string[]): boolean {
  const first = lines.find((l) => l.trim().length > 0)?.trim() ?? "";
  if (!first.startsWith("{") && !first.startsWith("[")) return false;
  const last = [...lines].reverse().find((l) => l.trim().length > 0)?.trim() ?? "";
  return (first.startsWith("{") && last.endsWith("}")) || (first.startsWith("[") && last.endsWith("]"));
}

const OUTPUT_TOKEN_RE =
  /([✓✔]|\b(?:PASS|PASSED|OK)\b|\b(?:pass|passed)\s+\d+|\b\d+\s+passed\b)|([✗✘×]|\b(?:FAIL|FAILED|ERROR|ERR!|FATAL|PANIC)\b|\bpanic:|\b(?:fail|failed)\s+[1-9]\d*|\b[1-9]\d*\s+failed\b)|(⚠|\b(?:WARN|WARNING|SKIP|SKIPPED)\b)|(\b\d+(?:\.\d+)?(?:ms|µs|us|ns|s)\b|\b\d+m\d+(?:\.\d+)?s\b|\b\d+h\d+m\d+s\b)|((?:[\w./~-]+\.[a-zA-Z0-9]{1,8}):\d+(?::\d+)?)/g;

function tokenizePlainOutputLine(line: string): ColoredSpan[] {
  const trimmed = line.trim();
  if (!trimmed) return [{ text: line }];

  // Section banners: === ... ===, --- ... ---, ━━━ ... ━━━
  if (/^(?:={3,}|-{3,}|━{3,}|─{3,}).*(?:={3,}|-{3,}|━{3,}|─{3,})?$/.test(trimmed) && trimmed.length >= 6) {
    return [{ text: line, token: "heading", bold: true }];
  }
  // Go test summary lines: `ok  github.com/... 0.42s` or `--- PASS: ...` / `--- FAIL: ...`
  if (/^ok\s+\S+/.test(trimmed)) {
    const idx = line.indexOf("ok");
    return [
      ...(idx > 0 ? [{ text: line.slice(0, idx) }] : []),
      { text: "ok", token: "success", bold: true },
      ...tokenizePlainOutputSegments(line.slice(idx + 2)),
    ];
  }
  if (/^Command exited with code 0\.?$/.test(trimmed)) {
    return [{ text: line, token: "success" }];
  }
  if (/^Command exited with code -?[1-9]\d*\.?$/.test(trimmed)) {
    return [{ text: line, token: "danger" }];
  }
  if (/^(?:Duration|Created At|Completed At):/.test(trimmed)) {
    const colon = line.indexOf(":");
    return [
      { text: line.slice(0, colon + 1), token: "muted" },
      { text: line.slice(colon + 1), token: "command" },
    ];
  }
  if (/^<truncated \d+ of \d+ bytes/.test(trimmed)) {
    return [{ text: line, token: "muted", italic: true }];
  }
  return tokenizePlainOutputSegments(line);
}

function tokenizePlainOutputSegments(line: string): ColoredSpan[] {
  const spans: ColoredSpan[] = [];
  OUTPUT_TOKEN_RE.lastIndex = 0;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = OUTPUT_TOKEN_RE.exec(line)) !== null) {
    if (match.index > last) pushToken(spans, line.slice(last, match.index));
    if (match[1]) pushToken(spans, match[1], "success");
    else if (match[2]) pushToken(spans, match[2], "danger");
    else if (match[3]) pushToken(spans, match[3], "warning");
    else if (match[4]) pushToken(spans, match[4], "muted");
    else if (match[5]) pushToken(spans, match[5], "command");
    last = OUTPUT_TOKEN_RE.lastIndex;
  }
  if (last < line.length) pushToken(spans, line.slice(last));
  return spans.length > 0 ? spans : [{ text: line }];
}

export function normalizeHighlightLanguage(language?: string): string | undefined {
  if (!language) return undefined;
  const key = language.trim().toLowerCase();
  if (!key) return undefined;
  if (key === "sh" || key === "zsh" || key === "shell" || key === "bash") return "bash";
  if (key === "ts" || key === "tsx" || key === "typescript") return "typescript";
  if (key === "js" || key === "jsx" || key === "mjs" || key === "cjs" || key === "javascript") {
    return "javascript";
  }
  if (key === "py" || key === "python") return "python";
  if (key === "rs" || key === "rust") return "rust";
  if (key === "go" || key === "golang") return "go";
  if (key === "json" || key === "jsonc") return "json";
  if (key === "yml" || key === "yaml" || key === "toml") return "yaml";
  if (key === "sql") return "sql";
  if (key === "css") return "css";
  return undefined;
}

export function colorizeLines(
  lines: readonly string[],
  options: { language?: string; mode?: "code" | "output" },
): ColoredSpan[][] | null {
  if (lines.length === 0 || lines.length > MAX_COLORIZED_LINES) return null;

  if (options.mode === "output") {
    const hasAnsi = lines.some((line) => line.includes(ESC));
    if (hasAnsi) return parseAnsiLines(lines);
    if (looksLikeJson(lines)) return tokenizeJsonLines(lines);
    return lines.map((line) => tokenizePlainOutputLine(line));
  }

  const lang = normalizeHighlightLanguage(options.language);
  if (!lang) return null;
  if (lang === "bash") return tokenizeBashLines(lines);
  if (lang === "json") return tokenizeJsonLines(lines);
  if (lang === "yaml") return tokenizeYamlLines(lines);
  return tokenizeGenericCodeLines(lines, lang);
}

export interface DiffSegmentLike {
  text: string;
  changed: boolean;
}

export interface DiffRowLike {
  type: "add" | "remove" | "context" | "hunk";
  text: string;
  segments?: readonly DiffSegmentLike[];
}

/**
 * Overlays character-aligned inline word-diff segments onto syntax-highlighted spans,
 * splitting spans at segment boundaries while preserving syntax token kinds.
 */
export function overlayDiffSegments(
  spans: readonly ColoredSpan[],
  segments?: readonly DiffSegmentLike[],
): ColoredSpan[] {
  if (!segments || segments.length === 0) return [...spans];
  const out: ColoredSpan[] = [];
  let si = 0;
  let so = 0;
  let gi = 0;
  let go = 0;

  while (si < spans.length && gi < segments.length) {
    const span = spans[si]!;
    const seg = segments[gi]!;
    const spanRem = span.text.length - so;
    const segRem = seg.text.length - go;
    if (spanRem <= 0) {
      si += 1;
      so = 0;
      continue;
    }
    if (segRem <= 0) {
      gi += 1;
      go = 0;
      continue;
    }
    const take = Math.min(spanRem, segRem);
    const slice = span.text.slice(so, so + take);
    out.push(seg.changed ? { ...span, text: slice, diffChanged: true } : { ...span, text: slice });
    so += take;
    go += take;
    if (so >= span.text.length) {
      si += 1;
      so = 0;
    }
    if (go >= seg.text.length) {
      gi += 1;
      go = 0;
    }
  }

  while (si < spans.length) {
    const span = spans[si]!;
    if (so < span.text.length) {
      out.push({ ...span, text: span.text.slice(so) });
    }
    si += 1;
    so = 0;
  }

  return out.length > 0 ? out : [{ text: "" }];
}

/**
 * Syntax-highlights diff lines using separate old (`context` + `remove`) and new (`context` + `add`)
 * streams so multi-line constructs (e.g. block comments) do not leak across deletions and additions,
 * then overlays inline word-diff `segments` as non-underlined tinted highlights.
 */
export function colorizeDiffLines(
  rows: readonly DiffRowLike[],
  language?: string,
): ColoredSpan[][] {
  const canHighlight =
    rows.length > 0 && rows.length <= MAX_COLORIZED_LINES && Boolean(normalizeHighlightLanguage(language));

  let oldMap: Map<number, ColoredSpan[]> | undefined;
  let newMap: Map<number, ColoredSpan[]> | undefined;

  if (canHighlight) {
    const oldIndices: number[] = [];
    const oldLines: string[] = [];
    const newIndices: number[] = [];
    const newLines: string[] = [];

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (row.type === "context" || row.type === "remove") {
        oldIndices.push(i);
        oldLines.push(row.text);
      }
      if (row.type === "context" || row.type === "add") {
        newIndices.push(i);
        newLines.push(row.text);
      }
    }

    const oldColored = colorizeLines(oldLines, { language, mode: "code" });
    const newColored = colorizeLines(newLines, { language, mode: "code" });
    if (oldColored) {
      oldMap = new Map();
      for (let i = 0; i < oldIndices.length; i += 1) {
        oldMap.set(oldIndices[i]!, oldColored[i]!);
      }
    }
    if (newColored) {
      newMap = new Map();
      for (let i = 0; i < newIndices.length; i += 1) {
        newMap.set(newIndices[i]!, newColored[i]!);
      }
    }
  }

  return rows.map((row, i) => {
    if (row.type === "hunk") {
      return [{ text: row.text, token: "command" }];
    }
    const base =
      (row.type === "remove" ? oldMap?.get(i) : newMap?.get(i)) ?? [{ text: row.text }];
    return overlayDiffSegments(base, row.segments);
  });
}
