import type { PluginComposer } from "@getpaseo/plugin/client";
import type {
  SnippetListItem,
  SnippetRecordUseInput,
  SnippetSearchInput,
} from "../shared/contracts.ts";
import { type ExpandedSnippet, expandSnippet } from "../shared/placeholder.ts";
import { type WebLocationContext, readWebLocationContext } from "./web.ts";

export const MAX_SEARCH_QUERY_LENGTH = 200;

export function clampSearchQuery(query: string): string {
  return query.slice(0, MAX_SEARCH_QUERY_LENGTH);
}

export type SnippetComposerLike = Pick<
  PluginComposer,
  "prompt" | "setPrompt" | "insertText" | "focus"
>;

export type RecordUseFn = (input: SnippetRecordUseInput) => Promise<unknown>;

export interface SearchSnippetsWithContextParams {
  query: string;
  composerContext: PluginComposer["context"];
  hostId: string;
  platform: "ios" | "android" | "web";
  searchRpc: (
    input: SnippetSearchInput,
  ) => Promise<
    | { ok: true; data: SnippetListItem[]; error: null }
    | { ok: false; data: null; error: string }
  >;
  readLocation?: (
    hostId: string,
    platform: "ios" | "android" | "web",
  ) => WebLocationContext;
}

export interface InsertSnippetParams {
  snippet: Pick<SnippetListItem, "id" | "body">;
  composer: SnippetComposerLike;
  recordUse: RecordUseFn;
}

export interface InsertSnippetResult extends ExpandedSnippet {
  focused: boolean;
}

export interface InsertAndRewriteSnippetParams {
  snippet: Pick<SnippetListItem, "id" | "body">;
  composer: SnippetComposerLike;
  recordUse: RecordUseFn;
  onRewrite: (draft: string) => void;
  onClose: () => void;
  readLatestPrompt?: () => string | undefined;
}

export async function searchSnippetsWithContext({
  query,
  composerContext,
  hostId,
  platform,
  searchRpc,
  readLocation,
}: SearchSnippetsWithContextParams): Promise<SnippetListItem[]> {
  const clamped = clampSearchQuery(query);
  const input: SnippetSearchInput =
    composerContext === "new-workspace"
      ? { query: clamped }
      : {
          query: clamped,
          ...(readLocation ?? readWebLocationContext)(hostId, platform),
        };
  const res = await searchRpc(input);
  if (!res.ok) {
    throw new Error(res.error);
  }
  return res.data;
}

export async function insertSnippet({
  snippet,
  composer,
  recordUse,
}: InsertSnippetParams): Promise<InsertSnippetResult> {
  const expanded = expandSnippet(snippet.body);
  let focused = true;
  if (composer.prompt.length === 0) {
    composer.setPrompt(expanded.text);
    void recordUse({ id: snippet.id }).catch(() => {});
    try {
      await composer.focus({ selection: expanded.selection });
    } catch {
      focused = false;
    }
  } else {
    composer.insertText(expanded.text);
    void recordUse({ id: snippet.id }).catch(() => {});
    try {
      await composer.focus();
    } catch {
      focused = false;
    }
  }
  return { ...expanded, focused };
}

export function insertAndRewriteSnippet({
  snippet,
  composer,
  recordUse,
  onRewrite,
  onClose,
  readLatestPrompt,
}: InsertAndRewriteSnippetParams): string {
  const expanded = expandSnippet(snippet.body);
  const previousPrompt = composer.prompt;
  let fullPromptAfterInsert: string;

  if (previousPrompt.length === 0) {
    composer.setPrompt(expanded.text);
    fullPromptAfterInsert = expanded.text;
  } else {
    composer.insertText(expanded.text);
    const latest = readLatestPrompt?.() ?? composer.prompt;
    fullPromptAfterInsert =
      latest !== previousPrompt ? latest : `${previousPrompt}${expanded.text}`;
  }

  void recordUse({ id: snippet.id }).catch(() => {});
  onClose();
  onRewrite(fullPromptAfterInsert);
  return fullPromptAfterInsert;
}
