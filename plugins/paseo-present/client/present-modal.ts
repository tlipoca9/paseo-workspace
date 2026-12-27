import type { PresentKind } from "../shared/contracts.ts";

export type PresentBodyKind = "table" | "markdown" | "image" | "html" | "file" | "link";

export interface PresentModalLayout {
  bodyKind: PresentBodyKind;
  wide: boolean;
  icon: string;
}

const MODAL_ICONS: Record<PresentBodyKind, string> = {
  table: "Table",
  markdown: "FileText",
  image: "Image",
  html: "Globe",
  file: "FileCode",
  link: "Link",
};

export function presentModalLayout(kind: PresentKind, hasTable: boolean): PresentModalLayout {
  const bodyKind: PresentBodyKind = hasTable ? "table" : kind;
  return {
    bodyKind,
    wide: bodyKind === "table" || bodyKind === "image" || bodyKind === "html",
    icon: MODAL_ICONS[bodyKind],
  };
}
