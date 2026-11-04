import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

export function markdownImages(text: string) {
  const nodes: Nodes[] = [];
  const visit = (node: Nodes) => {
    nodes.push(node);
    if ("children" in node) node.children.forEach(visit);
  };
  visit(fromMarkdown(text));
  const definitions = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  }
  return nodes.flatMap((node) => {
    const source =
      node.type === "image"
        ? node.url
        : node.type === "imageReference"
          ? definitions.get(node.identifier)
          : undefined;
    if (source === undefined || !node.position) return [];
    return [
      {
        source,
        alt: "alt" in node ? node.alt || "图片" : "图片",
        start: node.position.start.offset!,
        end: node.position.end.offset!,
      },
    ];
  });
}

export function escapeMarkdown(value: string) {
  return value.replace(/[\\`*_[\]<>!]/g, "\\$&").replace(/[\r\n]/g, " ");
}

export function imageIndex(source: string): number | undefined {
  const match = /^paseo-share-image:(\d+)$/.exec(source);
  return match ? Number(match[1]) : undefined;
}
