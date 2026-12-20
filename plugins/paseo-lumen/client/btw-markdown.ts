import { parseInline, type MdInline } from "./present-markdown.ts";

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

function renderInlineNodes(nodes: MdInline[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeHtml(node.text);
        case "code":
          return `<code>${escapeHtml(node.code)}</code>`;
        case "strong":
          return `<strong>${renderInlineNodes(node.children)}</strong>`;
        case "em":
          return `<em>${renderInlineNodes(node.children)}</em>`;
        case "del":
          return `<del>${renderInlineNodes(node.children)}</del>`;
        case "link": {
          const safe = sanitizeHref(node.href);
          const labelHtml = node.children
            ? renderInlineNodes(node.children)
            : escapeHtml(node.label);
          if (!safe) return `${labelHtml} (${escapeHtml(node.href)})`;
          return `<a href="${escapeAttr(safe)}" target="_blank" rel="noopener noreferrer">${labelHtml}</a>`;
        }
        case "fileLink":
          return node.children ? renderInlineNodes(node.children) : escapeHtml(node.label);
        case "math":
          return escapeHtml(`$${node.tex}$`);
        case "image":
          return escapeHtml(node.alt);
      }
    })
    .join("");
}

function formatInline(raw: string): string {
  return renderInlineNodes(parseInline(raw, { math: false, images: false, fileLinks: false }));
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

const FENCE_OPEN_RE = /^\s*(`{3,})([^`]*)$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const HEADING_RE = /^(#{1,4})\s+(\S.*?)\s*#*\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?/;
const UL_RE = /^\s*[-*+]\s+/;
const OL_RE = /^\s*\d+[.)]\s+/;

function isBlockStart(line: string): boolean {
  return (
    line.trim() === "" ||
    FENCE_OPEN_RE.test(line) ||
    HR_RE.test(line) ||
    HEADING_RE.test(line) ||
    BLOCKQUOTE_RE.test(line) ||
    UL_RE.test(line) ||
    OL_RE.test(line)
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
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch) {
      const fenceLen = fenceMatch[1]!.length;
      const closeRe = new RegExp(`^\\s*\`{${fenceLen},}\\s*$`);
      const lang = (fenceMatch[2] ?? "").trim().split(/\s+/)[0] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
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
    if (HR_RE.test(line)) {
      blocks.push("<hr />");
      i++;
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.match(HEADING_RE);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      blocks.push(`<h${level}>${formatInline(headingMatch[2]!)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(BLOCKQUOTE_RE, ""));
        i++;
      }
      blocks.push(`<blockquote>${quoteLines.map(formatInline).join("<br />")}</blockquote>`);
      continue;
    }

    // Unordered list
    if (UL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && UL_RE.test(lines[i]!)) {
        items.push(`<li>${formatInline(lines[i]!.replace(UL_RE, ""))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (OL_RE.test(line)) {
      const items: string[] = [];
      while (i < lines.length && OL_RE.test(lines[i]!)) {
        items.push(`<li>${formatInline(lines[i]!.replace(OL_RE, ""))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph (coalesce consecutive non-block lines; always consume at least one line)
    const paraLines: string[] = [];
    do {
      paraLines.push(lines[i]!);
      i++;
    } while (i < lines.length && !isBlockStart(lines[i]!));
    blocks.push(`<p>${paraLines.map(formatInline).join("<br />")}</p>`);
  }

  return blocks.join("\n");
}
