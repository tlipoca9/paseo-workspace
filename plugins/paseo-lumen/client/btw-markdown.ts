function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/\n/g, "&#10;");
}

function sanitizeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function formatInline(raw: string): string {
  // Protect inline code spans first so markdown delimiters inside code stay literal.
  const codeSpans: string[] = [];
  const withPlaceholders = raw.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  let html = escapeHtml(withPlaceholders);

  // Links: [label](url)
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => {
    const safe = sanitizeHref(url);
    if (!safe) return `${label} (${url})`;
    return `<a href="${escapeAttr(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Bold, italic, strikethrough
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");
  html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");

  // Restore inline code spans
  return html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idx: string) => codeSpans[Number(idx)] ?? "");
}

function renderCodeBlock(code: string, lang: string): string {
  const cleanLang = lang.trim().replace(/[^a-zA-Z0-9_+#.-]/g, "").slice(0, 24);
  const label = cleanLang || "code";
  const trimmed = code.replace(/\n$/, "");
  return (
    `<div class="lumen-btw-codeblock">` +
    `<div class="lumen-btw-code-bar">` +
    `<span class="lumen-btw-code-lang">${escapeHtml(label)}</span>` +
    `<button type="button" class="lumen-btw-code-copy" data-lumen-copy="${escapeAttr(trimmed)}">Copy</button>` +
    `</div>` +
    `<pre><code>${escapeHtml(trimmed)}</code></pre>` +
    `</div>`
  );
}

/**
 * Lightweight, XSS-safe Markdown-to-HTML renderer tuned for concise Lumen /btw answers.
 * Handles fenced code blocks (including unclosed streaming blocks), headings,
 * unordered/ordered lists, blockquotes, horizontal rules, inline code, emphasis, and links.
 */
export function renderBtwMarkdown(source: string): string {
  if (!source) return "";
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block (```lang ... ``` or still-streaming unclosed block)
    const fenceMatch = line.match(/^\s*```([^\s`]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence
      blocks.push(renderCodeBlock(codeLines.join("\n"), lang));
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push("<hr />");
      i++;
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      blocks.push(`<h${level}>${formatInline(headingMatch[2]!)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(`<blockquote>${quoteLines.map(formatInline).join("<br />")}</blockquote>`);
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(`<li>${formatInline(lines[i]!.replace(/^\s*[-*+]\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i]!)) {
        items.push(`<li>${formatInline(lines[i]!.replace(/^\s*\d+[.)]\s+/, ""))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (coalesce consecutive non-block lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^\s*```/.test(lines[i]!) &&
      !/^(#{1,4})\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${paraLines.map(formatInline).join("<br />")}</p>`);
    }
  }

  return blocks.join("\n");
}
