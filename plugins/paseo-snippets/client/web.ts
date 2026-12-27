import {
  dispatchAssistRequest,
  isGlobalImeKeyEvent,
  useBtwAvailable,
} from "@paseo-ws/kit/client";

export interface WebLocationContext {
  workspaceId?: string;
  agentId?: string;
}

export interface OpenShortcutOptions {
  /** Current host ID used to enforce multi-host route scoping. */
  hostId?: string;
  /** Returns the DOM element anchored inside this composer control. */
  getAnchor?: () => unknown;
  /** Optional predicate returning true when this instance should take priority (e.g. already open). */
  isPreferred?: () => boolean;
}

const BASE64_WORKSPACE_ID_PREFIX = "b64_";
const HOST_ROUTE_RE = /^\/h\/([^/]+)(?:\/|$)/;
const WORKSPACE_ROUTE_RE = /^\/h\/([^/]+)\/workspace\/([^/]+)(?:\/|$)/;
const AGENT_ROUTE_RE = /^\/h\/([^/]+)\/agent\/([^/]+)(?:\/|$)/;
const HIDDEN_ANCESTOR_SELECTOR = '[hidden], [aria-hidden="true"], [inert]';
const COMPOSER_ROOT_SELECTOR = '[data-testid="message-input-root"]';
const CHAT_SCROLL_SELECTOR = '[data-testid="agent-chat-scroll"][data-paseo-agent-id]';

const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const BASE64URL_LOOKUP: Readonly<Record<string, number>> = (() => {
  const map: Record<string, number> = Object.create(null) as Record<string, number>;
  for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
    const ch = BASE64URL_ALPHABET[i];
    if (ch !== undefined) {
      map[ch] = i;
    }
  }
  return map;
})();

function stripQueryAndHash(pathname: string): string {
  const queryIndex = pathname.indexOf("?");
  const hashIndex = pathname.indexOf("#");
  let end = pathname.length;
  if (queryIndex >= 0 && queryIndex < end) {
    end = queryIndex;
  }
  if (hashIndex >= 0 && hashIndex < end) {
    end = hashIndex;
  }
  return pathname.slice(0, end);
}

function safeDecodeURIComponent(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function decodeBase64UrlBytes(input: string): Uint8Array | null {
  if (input.length === 0) {
    return null;
  }

  let unpadded = input;
  const eqIndex = input.indexOf("=");
  if (eqIndex >= 0) {
    if (input.length % 4 !== 0) {
      return null;
    }
    const padLen = input.length - eqIndex;
    if (padLen > 2 || input.slice(eqIndex) !== "=".repeat(padLen)) {
      return null;
    }
    unpadded = input.slice(0, eqIndex);
  }

  if (unpadded.length === 0 || unpadded.length % 4 === 1) {
    return null;
  }

  if (!/^[A-Za-z0-9_-]+$/.test(unpadded)) {
    return null;
  }

  const fullGroups = Math.floor(unpadded.length / 4);
  const remainder = unpadded.length % 4;
  const outputLength = fullGroups * 3 + (remainder === 2 ? 1 : remainder === 3 ? 2 : 0);
  const bytes = new Uint8Array(outputLength);

  let inOffset = 0;
  let outOffset = 0;

  for (let g = 0; g < fullGroups; g++) {
    const c0 = unpadded[inOffset++];
    const c1 = unpadded[inOffset++];
    const c2 = unpadded[inOffset++];
    const c3 = unpadded[inOffset++];
    const v0 = c0 !== undefined ? BASE64URL_LOOKUP[c0] : undefined;
    const v1 = c1 !== undefined ? BASE64URL_LOOKUP[c1] : undefined;
    const v2 = c2 !== undefined ? BASE64URL_LOOKUP[c2] : undefined;
    const v3 = c3 !== undefined ? BASE64URL_LOOKUP[c3] : undefined;
    if (v0 === undefined || v1 === undefined || v2 === undefined || v3 === undefined) {
      return null;
    }
    bytes[outOffset++] = ((v0 << 2) | (v1 >> 4)) & 0xff;
    bytes[outOffset++] = ((v1 << 4) | (v2 >> 2)) & 0xff;
    bytes[outOffset++] = ((v2 << 6) | v3) & 0xff;
  }

  if (remainder === 2) {
    const c0 = unpadded[inOffset++];
    const c1 = unpadded[inOffset++];
    const v0 = c0 !== undefined ? BASE64URL_LOOKUP[c0] : undefined;
    const v1 = c1 !== undefined ? BASE64URL_LOOKUP[c1] : undefined;
    if (v0 === undefined || v1 === undefined) {
      return null;
    }
    bytes[outOffset++] = ((v0 << 2) | (v1 >> 4)) & 0xff;
  } else if (remainder === 3) {
    const c0 = unpadded[inOffset++];
    const c1 = unpadded[inOffset++];
    const c2 = unpadded[inOffset++];
    const v0 = c0 !== undefined ? BASE64URL_LOOKUP[c0] : undefined;
    const v1 = c1 !== undefined ? BASE64URL_LOOKUP[c1] : undefined;
    const v2 = c2 !== undefined ? BASE64URL_LOOKUP[c2] : undefined;
    if (v0 === undefined || v1 === undefined || v2 === undefined) {
      return null;
    }
    bytes[outOffset++] = ((v0 << 2) | (v1 >> 4)) & 0xff;
    bytes[outOffset++] = ((v1 << 4) | (v2 >> 2)) & 0xff;
  }

  return bytes;
}

function isContinuationByte(byte: number | undefined): byte is number {
  return byte !== undefined && (byte & 0xc0) === 0x80;
}

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  let result = "";
  let i = 0;

  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 === undefined) {
      return null;
    }

    if (b0 <= 0x7f) {
      result += String.fromCharCode(b0);
      i += 1;
      continue;
    }

    if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[i + 1];
      if (!isContinuationByte(b1)) {
        return null;
      }
      const codePoint = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      result += String.fromCharCode(codePoint);
      i += 2;
      continue;
    }

    if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if (!isContinuationByte(b1) || !isContinuationByte(b2)) {
        return null;
      }
      // Reject overlong 3-byte sequences (< U+0800) and UTF-16 surrogates (U+D800..U+DFFF).
      if (b0 === 0xe0 && b1 < 0xa0) {
        return null;
      }
      if (b0 === 0xed && b1 >= 0xa0) {
        return null;
      }
      const codePoint = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      result += String.fromCharCode(codePoint);
      i += 3;
      continue;
    }

    if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if (!isContinuationByte(b1) || !isContinuationByte(b2) || !isContinuationByte(b3)) {
        return null;
      }
      // Reject overlong 4-byte sequences (< U+10000) and code points > U+10FFFF.
      if (b0 === 0xf0 && b1 < 0x90) {
        return null;
      }
      if (b0 === 0xf4 && b1 >= 0x90) {
        return null;
      }
      const codePoint =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      result += String.fromCodePoint(codePoint);
      i += 4;
      continue;
    }

    return null;
  }

  return result;
}

function decodeBase64UrlUtf8(input: string): string | null {
  const bytes = decodeBase64UrlBytes(input);
  if (!bytes) {
    return null;
  }
  return decodeUtf8Strict(bytes);
}

export function readWebLocationContext(
  hostId: string,
  platform: "ios" | "android" | "web",
  pathnameOverride?: string,
): WebLocationContext {
  if (platform !== "web") {
    return {};
  }

  const rawPathname =
    pathnameOverride ??
    (globalThis as { location?: { pathname?: string } }).location?.pathname;

  if (typeof rawPathname !== "string" || rawPathname.length === 0) {
    return {};
  }

  const pathname = stripQueryAndHash(rawPathname);

  const workspaceMatch = WORKSPACE_ROUTE_RE.exec(pathname);
  if (workspaceMatch) {
    const rawServerId = workspaceMatch[1];
    const rawWorkspaceId = workspaceMatch[2];
    if (rawServerId === undefined || rawWorkspaceId === undefined) {
      return {};
    }

    const serverId = safeDecodeURIComponent(rawServerId);
    if (serverId === null || serverId.trim().length === 0 || serverId !== hostId) {
      return {};
    }

    const decodedWorkspace = safeDecodeURIComponent(rawWorkspaceId);
    if (decodedWorkspace === null) {
      return {};
    }

    const trimmedWorkspace = decodedWorkspace.trim();
    if (trimmedWorkspace.length === 0) {
      return {};
    }

    if (trimmedWorkspace.startsWith(BASE64_WORKSPACE_ID_PREFIX)) {
      const payload = trimmedWorkspace.slice(BASE64_WORKSPACE_ID_PREFIX.length);
      const decodedUtf8 = decodeBase64UrlUtf8(payload);
      if (decodedUtf8 === null) {
        return {};
      }
      const workspaceId = decodedUtf8.trim();
      if (workspaceId.length === 0) {
        return {};
      }
      return { workspaceId };
    }

    return { workspaceId: trimmedWorkspace };
  }

  const agentMatch = AGENT_ROUTE_RE.exec(pathname);
  if (agentMatch) {
    const rawServerId = agentMatch[1];
    const rawAgentId = agentMatch[2];
    if (rawServerId === undefined || rawAgentId === undefined) {
      return {};
    }

    const serverId = safeDecodeURIComponent(rawServerId);
    if (serverId === null || serverId.trim().length === 0 || serverId !== hostId) {
      return {};
    }

    const decodedAgent = safeDecodeURIComponent(rawAgentId);
    if (decodedAgent === null) {
      return {};
    }

    const agentId = decodedAgent.trim();
    if (agentId.length === 0) {
      return {};
    }

    return { agentId };
  }

  return {};
}

function isElementNode(node: unknown): node is Element {
  return (
    typeof node === "object" &&
    node !== null &&
    (node as { nodeType?: unknown }).nodeType === 1
  );
}

function readComputedStyle(el: Element): CSSStyleDeclaration | null {
  const win = globalThis.window;
  const getStyle =
    typeof win?.getComputedStyle === "function"
      ? win.getComputedStyle.bind(win)
      : typeof globalThis.getComputedStyle === "function"
        ? globalThis.getComputedStyle
        : null;
  if (!getStyle) {
    return null;
  }
  try {
    return getStyle(el);
  } catch {
    return null;
  }
}

function isHiddenByDomState(el: Element): boolean {
  if (
    typeof el.closest === "function" &&
    el.closest(HIDDEN_ANCESTOR_SELECTOR) !== null
  ) {
    return true;
  }
  const ownStyle = readComputedStyle(el);
  if (
    ownStyle &&
    (ownStyle.visibility === "hidden" || ownStyle.display === "none")
  ) {
    return true;
  }
  // Reject elements inside an ancestor hidden via `display: none` (e.g. RetainedPanel),
  // even in synthetic DOM environments where getBoundingClientRect may be stubbed.
  for (
    let ancestor: Element | null = el.parentElement ?? null;
    ancestor;
    ancestor = ancestor.parentElement ?? null
  ) {
    const ancestorStyle = readComputedStyle(ancestor);
    if (ancestorStyle?.display === "none") {
      return true;
    }
  }
  return false;
}

function resolveComposerVisibilityTarget(el: Element): Element {
  if (typeof el.closest === "function") {
    const composerRoot = el.closest(COMPOSER_ROOT_SELECTOR);
    if (composerRoot) {
      return composerRoot;
    }
  }
  return el;
}

export function isElementVisible(node: unknown): node is Element {
  if (!isElementNode(node)) {
    return false;
  }
  if ((node as { isConnected?: boolean }).isConnected === false) {
    return false;
  }
  if (isHiddenByDomState(node)) {
    return false;
  }
  if (typeof node.getBoundingClientRect !== "function") {
    return false;
  }
  const rect = node.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function readCurrentPathname(pathnameOverride?: string): string | undefined {
  const raw =
    pathnameOverride ??
    (globalThis as { location?: { pathname?: string } }).location?.pathname ??
    (globalThis.window as { location?: { pathname?: string } } | undefined)
      ?.location?.pathname;
  return typeof raw === "string" ? raw : undefined;
}

export function doesRouteAllowHost(
  hostId: string,
  pathnameOverride?: string,
): boolean {
  const rawPathname = readCurrentPathname(pathnameOverride);
  if (!rawPathname) {
    return true;
  }
  const pathname = stripQueryAndHash(rawPathname);
  const hostMatch = HOST_ROUTE_RE.exec(pathname);
  if (!hostMatch) {
    return true;
  }
  const rawServerId = hostMatch[1];
  if (rawServerId === undefined) {
    return false;
  }
  const serverId = safeDecodeURIComponent(rawServerId);
  if (serverId === null || serverId.trim().length === 0) {
    return false;
  }
  return serverId === hostId;
}

export function resolveWebComposerAgentId(
  platform: "ios" | "android" | "web",
  anchor: unknown,
  hostId?: string,
  pathnameOverride?: string,
): string | undefined {
  if (platform !== "web") {
    return undefined;
  }

  if (isElementNode(anchor)) {
    if ((anchor as { isConnected?: boolean }).isConnected === false) {
      return undefined;
    }
    const visibilityTarget = resolveComposerVisibilityTarget(anchor);
    if (isHiddenByDomState(visibilityTarget)) {
      return undefined;
    }
    // Walk up from anchor looking for the closest ancestor containing a single visible chat pane.
    for (
      let node: Element | null = anchor;
      node;
      node = node.parentElement ?? null
    ) {
      if (typeof node.querySelectorAll !== "function") {
        continue;
      }
      const visibleChats = Array.from(
        node.querySelectorAll(CHAT_SCROLL_SELECTOR),
      ).filter((chatEl) => !isHiddenByDomState(chatEl));
      if (visibleChats.length === 1) {
        const chatEl = visibleChats[0];
        const rawId =
          chatEl && typeof chatEl.getAttribute === "function"
            ? chatEl.getAttribute("data-paseo-agent-id")
            : undefined;
        const agentId = rawId?.trim();
        if (agentId && agentId.length > 0) {
          return agentId;
        }
      }
      if (visibleChats.length > 1) {
        break;
      }
    }
  }

  if (hostId !== undefined) {
    return readWebLocationContext(hostId, platform, pathnameOverride).agentId;
  }
  const rawPathname = readCurrentPathname(pathnameOverride);
  if (!rawPathname) {
    return undefined;
  }
  const pathname = stripQueryAndHash(rawPathname);
  const agentMatch = AGENT_ROUTE_RE.exec(pathname);
  if (!agentMatch?.[2]) {
    return undefined;
  }
  const decodedAgent = safeDecodeURIComponent(agentMatch[2]);
  const trimmed = decodedAgent?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

interface ShortcutEntry {
  onOpen: () => void;
  hostId?: string;
  getAnchor?: () => unknown;
  isPreferred?: () => boolean;
}

interface VisibleShortcutCandidate {
  entry: ShortcutEntry;
  anchor: Element;
}

const activeShortcutEntries: ShortcutEntry[] = [];
let attachedShortcutTarget: Pick<
  Window,
  "addEventListener" | "removeEventListener"
> | null = null;

function findEntryForActiveElement(
  candidates: readonly VisibleShortcutCandidate[],
): VisibleShortcutCandidate | undefined {
  const doc = globalThis.document;
  const active = doc?.activeElement;
  if (!isElementNode(active)) {
    return undefined;
  }
  if (active === doc?.body || active === doc?.documentElement) {
    return undefined;
  }

  // Prefer an entry sharing the exact active composer root.
  const activeComposerRoot =
    typeof active.closest === "function"
      ? active.closest(COMPOSER_ROOT_SELECTOR)
      : null;
  if (activeComposerRoot && typeof activeComposerRoot.contains === "function") {
    const inComposer = candidates.filter((candidate) =>
      activeComposerRoot.contains(candidate.anchor),
    );
    if (inComposer.length === 1) {
      return inComposer[0];
    }
  }

  // Otherwise walk up from activeElement (e.g. inside `[data-testid="agent-chat-scroll"]`
  // or a split pane) to find the closest ancestor containing exactly one visible entry.
  for (
    let ancestor: Element | null = active;
    ancestor && ancestor !== doc?.body && ancestor !== doc?.documentElement;
    ancestor = ancestor.parentElement ?? null
  ) {
    if (typeof ancestor.contains !== "function") {
      continue;
    }
    const matching = candidates.filter((candidate) =>
      ancestor.contains(candidate.anchor),
    );
    if (matching.length === 1) {
      return matching[0];
    }
    if (matching.length > 1) {
      break;
    }
  }

  return undefined;
}

function handleGlobalOpenShortcut(event: KeyboardEvent): void {
  if (activeShortcutEntries.length === 0) {
    return;
  }
  if (
    !(event.metaKey || event.ctrlKey) ||
    !event.shiftKey ||
    event.altKey ||
    typeof event.key !== "string" ||
    event.key.toLowerCase() !== "s"
  ) {
    return;
  }
  if (event.defaultPrevented || isGlobalImeKeyEvent(event)) {
    return;
  }

  const pathname = readCurrentPathname();
  const visibleCandidates: VisibleShortcutCandidate[] = [];
  for (const entry of activeShortcutEntries) {
    if (
      entry.hostId !== undefined &&
      !doesRouteAllowHost(entry.hostId, pathname)
    ) {
      continue;
    }
    const anchor = entry.getAnchor?.();
    if (
      !isElementNode(anchor) ||
      (anchor as { isConnected?: boolean }).isConnected === false
    ) {
      continue;
    }
    const visibilityTarget = resolveComposerVisibilityTarget(anchor);
    if (!isElementVisible(visibilityTarget)) {
      continue;
    }
    visibleCandidates.push({ entry, anchor });
  }
  if (visibleCandidates.length === 0) {
    return;
  }

  const winner =
    visibleCandidates.find((candidate) => candidate.entry.isPreferred?.() === true) ??
    findEntryForActiveElement(visibleCandidates) ??
    visibleCandidates[0];
  if (!winner) {
    return;
  }

  event.preventDefault();
  winner.entry.onOpen();
}

export function subscribeOpenShortcut(
  platform: "ios" | "android" | "web",
  onOpen: () => void,
  options?: OpenShortcutOptions,
): () => void {
  if (platform !== "web") {
    return () => {};
  }

  if (activeShortcutEntries.length === 0) {
    const win = globalThis.window;
    if (!win || typeof win.addEventListener !== "function") {
      return () => {};
    }
    win.addEventListener("keydown", handleGlobalOpenShortcut);
    attachedShortcutTarget = win;
  }

  const entry: ShortcutEntry = {
    onOpen,
    hostId: options?.hostId,
    getAnchor: options?.getAnchor,
    isPreferred: options?.isPreferred,
  };
  activeShortcutEntries.push(entry);

  let disposed = false;
  return () => {
    if (disposed) {
      return;
    }
    disposed = true;
    const idx = activeShortcutEntries.indexOf(entry);
    if (idx >= 0) {
      activeShortcutEntries.splice(idx, 1);
    }
    if (activeShortcutEntries.length === 0 && attachedShortcutTarget !== null) {
      attachedShortcutTarget.removeEventListener(
        "keydown",
        handleGlobalOpenShortcut,
      );
      attachedShortcutTarget = null;
    }
  };
}

export function useRewriteAvailable(
  platform: "ios" | "android" | "web",
): boolean {
  const btwAvailable = useBtwAvailable();
  return platform === "web" && btwAvailable;
}

export function triggerRewrite(
  platform: "ios" | "android" | "web",
  draft: string,
  agentId?: string | null,
): void {
  if (platform !== "web") {
    return;
  }
  dispatchAssistRequest(
    agentId != null && agentId.length > 0 ? { agentId, draft } : { draft },
  );
}
