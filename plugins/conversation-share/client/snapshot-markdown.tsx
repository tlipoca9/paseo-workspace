import { useMemo } from "react";
import { Markdown } from "@getpaseo/plugin/client/ui";
import type { Entry } from "../shared/contracts";
import {
  escapeMarkdown,
  imageIndex,
  markdownImages,
} from "../shared/markdown-images";

export function SnapshotMarkdown({ item }: { item: Entry }) {
  const text = useMemo(() => {
    const original = item.text || "";
    if (!item.images?.length) return original;
    let result = original;
    for (const occurrence of markdownImages(original).reverse()) {
      const index = imageIndex(occurrence.source);
      if (index === undefined) continue;
      const image = item.images[index];
      const replacement =
        image && "data" in image
          ? `![${escapeMarkdown(occurrence.alt)}](data:${image.mimeType};base64,${image.data})`
          : `**图片未保存**：${escapeMarkdown(image && "error" in image ? image.error : "图片不存在")}`;
      result =
        result.slice(0, occurrence.start) +
        replacement +
        result.slice(occurrence.end);
    }
    return result;
  }, [item]);
  return <Markdown>{text}</Markdown>;
}
