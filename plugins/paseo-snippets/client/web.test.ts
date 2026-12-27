import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  doesRouteAllowHost,
  isElementVisible,
  readWebLocationContext,
  resolveWebComposerAgentId,
  subscribeOpenShortcut,
  triggerRewrite,
} from "./web.ts";

function toBase64Url(value: string, padded = false): string {
  const b64 = Buffer.from(value, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
  return padded ? b64 : b64.replace(/=+$/g, "");
}

function bytesToBase64Url(bytes: number[]): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

describe("readWebLocationContext", () => {
  it("returns {} for non-web platforms even with pathnameOverride or globalThis.location", () => {
    const g = globalThis as { location?: { pathname?: string } };
    const prev = g.location;
    g.location = { pathname: "/h/srv_1/workspace/ws-123" };
    try {
      assert.deepEqual(
        readWebLocationContext("srv_1", "ios", "/h/srv_1/workspace/ws-123"),
        {},
      );
      assert.deepEqual(
        readWebLocationContext("srv_1", "android", "/h/srv_1/agent/ag-42"),
        {},
      );
      assert.deepEqual(readWebLocationContext("srv_1", "ios"), {});
      assert.deepEqual(readWebLocationContext("srv_1", "android"), {});
    } finally {
      if (prev === undefined) {
        delete g.location;
      } else {
        g.location = prev;
      }
    }
  });

  it("parses plain workspace routes with optional trailing slash, query, and hash", () => {
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/ws-123"),
      { workspaceId: "ws-123" },
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/ws-123/"),
      { workspaceId: "ws-123" },
    );
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        "/h/srv_1/workspace/ws-123?open=agent:a1#top",
      ),
      { workspaceId: "ws-123" },
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/ws-123#section?x=1"),
      { workspaceId: "ws-123" },
    );
  });

  it("decodes percent-encoded serverId and workspaceId", () => {
    assert.deepEqual(
      readWebLocationContext("srv/1", "web", "/h/srv%2F1/workspace/ws%20abc"),
      { workspaceId: "ws abc" },
    );
  });

  it("decodes b64_ base64url UTF-8 workspace IDs (ASCII, CJK, emoji, padded, percent-encoded)", () => {
    const asciiPath = "/Users/me/repo";
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${toBase64Url(asciiPath)}`,
      ),
      { workspaceId: asciiPath },
    );

    // Padded base64url
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${toBase64Url(asciiPath, true)}`,
      ),
      { workspaceId: asciiPath },
    );

    // 3-byte UTF-8 (CJK)
    const cjkPath = "/Users/me/中文项目";
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${toBase64Url(cjkPath)}`,
      ),
      { workspaceId: cjkPath },
    );

    // 4-byte UTF-8 (emoji surrogate pair)
    const emojiPath = "/Users/me/🚀-proj";
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${toBase64Url(emojiPath)}`,
      ),
      { workspaceId: emojiPath },
    );

    // 2-byte UTF-8 (Latin/accented)
    const latinPath = "/Users/me/café";
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${toBase64Url(latinPath)}`,
      ),
      { workspaceId: latinPath },
    );

    // Percent-encoded b64_ segment
    const encodedSegment = encodeURIComponent(`b64_${toBase64Url(cjkPath)}`);
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", `/h/srv_1/workspace/${encodedSegment}`),
      { workspaceId: cjkPath },
    );
  });

  it("returns {} for invalid b64_ payloads", () => {
    // Empty payload
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/b64_"),
      {},
    );
    // Invalid base64url chars
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/b64_abc!def"),
      {},
    );
    // Invalid length (length % 4 === 1)
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/b64_a"),
      {},
    );
    // Whitespace-only decoded UTF-8
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${toBase64Url("   ")}`,
      ),
      {},
    );
    // Truncated 2-byte UTF-8
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xc3])}`,
      ),
      {},
    );
    // Truncated 3-byte UTF-8
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xe4, 0xb8])}`,
      ),
      {},
    );
    // Truncated 4-byte UTF-8
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xf0, 0x9f, 0x9a])}`,
      ),
      {},
    );
    // Overlong 2-byte UTF-8 (0xC0 0xAF for '/')
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xc0, 0xaf])}`,
      ),
      {},
    );
    // Overlong 3-byte UTF-8 (0xE0 0x80 0xAF)
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xe0, 0x80, 0xaf])}`,
      ),
      {},
    );
    // UTF-16 surrogate in UTF-8 (U+D800: 0xED 0xA0 0x80)
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xed, 0xa0, 0x80])}`,
      ),
      {},
    );
    // Out-of-range code point (> U+10FFFF: 0xF4 0x90 0x80 0x80)
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0xf4, 0x90, 0x80, 0x80])}`,
      ),
      {},
    );
    // Stray continuation byte (0x80)
    assert.deepEqual(
      readWebLocationContext(
        "srv_1",
        "web",
        `/h/srv_1/workspace/b64_${bytesToBase64Url([0x80])}`,
      ),
      {},
    );
  });

  it("parses agent routes with percent-encoding, trailing slash, query, and hash", () => {
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/agent/ag-42"),
      { agentId: "ag-42" },
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/agent/ag%2F42/"),
      { agentId: "ag/42" },
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/agent/ag-42?tab=log#bottom"),
      { agentId: "ag-42" },
    );
  });

  it("enforces multi-host boundary check for workspace and agent routes", () => {
    assert.deepEqual(
      readWebLocationContext("srv_2", "web", "/h/srv_1/workspace/ws-123"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_2", "web", "/h/srv_1/agent/ag-42"),
      {},
    );
  });

  it("handles malformed percent-encoding safely without throwing", () => {
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/%E0%A4%A/workspace/ws-123"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/%E0%A4%A"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/%ZZ"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/agent/%ZZ"),
      {},
    );
  });

  it("returns {} for unrelated or empty routes", () => {
    assert.deepEqual(readWebLocationContext("srv_1", "web", ""), {});
    assert.deepEqual(readWebLocationContext("srv_1", "web", "/"), {});
    assert.deepEqual(readWebLocationContext("srv_1", "web", "/new"), {});
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/settings/hosts/srv_1"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/sessions"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/workspace/%20%20"),
      {},
    );
    assert.deepEqual(
      readWebLocationContext("srv_1", "web", "/h/srv_1/agent/%20%20"),
      {},
    );
  });

  it("reads from globalThis.location.pathname when pathnameOverride is omitted", () => {
    const g = globalThis as { location?: { pathname?: string } };
    const prev = g.location;
    try {
      g.location = { pathname: "/h/srv_1/workspace/ws-from-global" };
      assert.deepEqual(readWebLocationContext("srv_1", "web"), {
        workspaceId: "ws-from-global",
      });

      g.location = { pathname: "/h/srv_1/agent/ag-from-global" };
      assert.deepEqual(readWebLocationContext("srv_1", "web"), {
        agentId: "ag-from-global",
      });

      delete g.location;
      assert.deepEqual(readWebLocationContext("srv_1", "web"), {});
    } finally {
      if (prev === undefined) {
        delete g.location;
      } else {
        g.location = prev;
      }
    }
  });
});

interface MockKeydownEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  isComposing: boolean;
  keyCode: number;
  preventDefaultCalls: number;
  preventDefault: () => void;
}

function createMockKeydownEvent(
  overrides: Partial<Omit<MockKeydownEvent, "preventDefault" | "preventDefaultCalls">> = {},
): MockKeydownEvent {
  const evt: MockKeydownEvent = {
    key: "s",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    isComposing: false,
    keyCode: 83,
    preventDefaultCalls: 0,
    preventDefault() {
      evt.preventDefaultCalls += 1;
      evt.defaultPrevented = true;
    },
    ...overrides,
  };
  return evt;
}

interface MockElementOptions {
  attrs?: Record<string, string | boolean>;
  style?: { display?: string; visibility?: string };
  rect?: { width: number; height: number };
  isConnected?: boolean;
}

class MockElement {
  readonly nodeType = 1;
  isConnected: boolean;
  parentElement: MockElement | null = null;
  readonly children: MockElement[] = [];
  readonly attrs: Record<string, string | boolean>;
  readonly style: { display: string; visibility: string };
  rect: { width: number; height: number };

  constructor(options: MockElementOptions = {}) {
    this.isConnected = options.isConnected ?? true;
    this.attrs = { ...(options.attrs ?? {}) };
    this.style = {
      display: options.style?.display ?? "flex",
      visibility: options.style?.visibility ?? "visible",
    };
    this.rect = options.rect ?? { width: 32, height: 24 };
  }

  append(...nodes: MockElement[]): this {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
    return this;
  }

  getAttribute(name: string): string | null {
    const val = this.attrs[name];
    if (val === undefined || val === false) {
      return null;
    }
    return val === true ? "" : val;
  }

  hasAttribute(name: string): boolean {
    const val = this.attrs[name];
    return val !== undefined && val !== false;
  }

  matchesSingleSelector(selector: string): boolean {
    const trimmed = selector.trim();
    if (trimmed === "[hidden]") {
      return this.hasAttribute("hidden");
    }
    if (trimmed === '[aria-hidden="true"]') {
      return this.getAttribute("aria-hidden") === "true";
    }
    if (trimmed === "[inert]") {
      return this.hasAttribute("inert");
    }
    if (trimmed === '[data-testid="message-input-root"]') {
      return this.getAttribute("data-testid") === "message-input-root";
    }
    if (trimmed === '[data-testid="agent-chat-scroll"]') {
      return this.getAttribute("data-testid") === "agent-chat-scroll";
    }
    if (trimmed === '[data-testid="agent-chat-scroll"][data-paseo-agent-id]') {
      return (
        this.getAttribute("data-testid") === "agent-chat-scroll" &&
        this.hasAttribute("data-paseo-agent-id")
      );
    }
    return false;
  }

  matches(selector: string): boolean {
    return selector
      .split(",")
      .some((part) => this.matchesSingleSelector(part));
  }

  closest(selector: string): MockElement | null {
    for (let cur: MockElement | null = this; cur; cur = cur.parentElement) {
      if (cur.matches(selector)) {
        return cur;
      }
    }
    return null;
  }

  contains(other: unknown): boolean {
    for (
      let cur: MockElement | null = other instanceof MockElement ? other : null;
      cur;
      cur = cur.parentElement
    ) {
      if (cur === this) {
        return true;
      }
    }
    return false;
  }

  querySelectorAll(selector: string): MockElement[] {
    const out: MockElement[] = [];
    const visit = (node: MockElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) {
          out.push(child);
        }
        visit(child);
      }
    };
    visit(this);
    return out;
  }

  getBoundingClientRect(): { width: number; height: number } {
    for (let cur: MockElement | null = this; cur; cur = cur.parentElement) {
      if (cur.style.display === "none") {
        return { width: 0, height: 0 };
      }
    }
    return this.rect;
  }
}

function createMockWindow(pathname = "/h/srv_1/workspace/ws-1") {
  const listeners = new Map<string, Set<EventListener>>();
  const docBody = new MockElement();
  const docElement = new MockElement().append(docBody);
  const doc = {
    body: docBody,
    documentElement: docElement,
    activeElement: docBody as MockElement | null,
  };
  return {
    addCount: 0,
    removeCount: 0,
    location: { pathname },
    document: doc,
    getComputedStyle(el: unknown) {
      if (el instanceof MockElement) {
        return el.style;
      }
      return { display: "block", visibility: "visible" };
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
    addEventListener(type: string, listener: EventListener) {
      this.addCount += 1;
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      this.removeCount += 1;
      listeners.get(type)?.delete(listener);
    },
    dispatchKeydown(event: MockKeydownEvent) {
      for (const listener of [...(listeners.get("keydown") ?? [])]) {
        listener(event as unknown as Event);
      }
    },
  };
}

function withMockBrowserEnv(
  win: ReturnType<typeof createMockWindow>,
  fn: () => void,
): void {
  const g = globalThis as {
    window?: unknown;
    document?: unknown;
    location?: unknown;
  };
  const prevWin = g.window;
  const prevDoc = g.document;
  const prevLoc = g.location;
  g.window = win;
  g.document = win.document;
  g.location = win.location;
  try {
    fn();
  } finally {
    if (prevWin === undefined) delete g.window;
    else g.window = prevWin;
    if (prevDoc === undefined) delete g.document;
    else g.document = prevDoc;
    if (prevLoc === undefined) delete g.location;
    else g.location = prevLoc;
  }
}

describe("isElementVisible", () => {
  it("accepts connected visible elements and rejects hidden, detached, zero-rect, or non-element values", () => {
    const win = createMockWindow();
    withMockBrowserEnv(win, () => {
      const visible = new MockElement();
      assert.equal(isElementVisible(visible), true);
      assert.equal(isElementVisible(null), false);
      assert.equal(isElementVisible(undefined), false);
      assert.equal(isElementVisible({ nodeType: 3 }), false);

      assert.equal(isElementVisible(new MockElement({ isConnected: false })), false);
      assert.equal(isElementVisible(new MockElement({ rect: { width: 0, height: 20 } })), false);
      assert.equal(isElementVisible(new MockElement({ rect: { width: 20, height: 0 } })), false);
      assert.equal(
        isElementVisible(new MockElement({ style: { visibility: "hidden" } })),
        false,
      );
      assert.equal(
        isElementVisible(new MockElement({ style: { display: "none" } })),
        false,
      );

      const hiddenAncestors = [
        new MockElement({ attrs: { hidden: true } }),
        new MockElement({ attrs: { "aria-hidden": "true" } }),
        new MockElement({ attrs: { inert: true } }),
        new MockElement({ style: { display: "none" } }),
      ];
      for (const ancestor of hiddenAncestors) {
        const child = new MockElement();
        ancestor.append(child);
        assert.equal(isElementVisible(child), false);
      }
    });
  });
});

describe("doesRouteAllowHost", () => {
  it("enforces host match on /h/<serverId> routes and allows non-host routes like /new", () => {
    assert.equal(doesRouteAllowHost("srv_1", "/h/srv_1/workspace/ws-1"), true);
    assert.equal(doesRouteAllowHost("srv/1", "/h/srv%2F1/agent/ag-1?x=1"), true);
    assert.equal(doesRouteAllowHost("srv_1", "/h/srv_2/workspace/ws-2"), false);
    assert.equal(doesRouteAllowHost("srv_1", "/h/%ZZ/workspace/ws-1"), false);
    assert.equal(doesRouteAllowHost("srv_1", "/new"), true);
    assert.equal(doesRouteAllowHost("srv_1", "/settings"), true);
  });
});

describe("subscribeOpenShortcut", () => {
  it("handles Cmd+Shift+S and Ctrl+Shift+S with lowercase and uppercase S when anchor is visible", () => {
    const win = createMockWindow("/h/srv_1/workspace/ws-1");
    withMockBrowserEnv(win, () => {
      const anchor = new MockElement();
      win.document.body.append(anchor);
      let calls = 0;
      const dispose = subscribeOpenShortcut(
        "web",
        () => {
          calls += 1;
        },
        { hostId: "srv_1", getAnchor: () => anchor },
      );
      try {
        const cmdLower = createMockKeydownEvent({
          metaKey: true,
          shiftKey: true,
          key: "s",
        });
        win.dispatchKeydown(cmdLower);
        assert.equal(calls, 1);
        assert.equal(cmdLower.preventDefaultCalls, 1);

        const ctrlUpper = createMockKeydownEvent({
          ctrlKey: true,
          shiftKey: true,
          key: "S",
        });
        win.dispatchKeydown(ctrlUpper);
        assert.equal(calls, 2);
        assert.equal(ctrlUpper.preventDefaultCalls, 1);
      } finally {
        dispose();
      }
    });
  });

  it("ignores non-matching modifiers, wrong key, defaultPrevented, and IME composing events", () => {
    const win = createMockWindow("/h/srv_1/workspace/ws-1");
    withMockBrowserEnv(win, () => {
      const anchor = new MockElement();
      win.document.body.append(anchor);
      let calls = 0;
      const dispose = subscribeOpenShortcut(
        "web",
        () => {
          calls += 1;
        },
        { hostId: "srv_1", getAnchor: () => anchor },
      );
      try {
        const ignoredEvents = [
          // Alt+Cmd+Shift+S
          createMockKeydownEvent({ metaKey: true, shiftKey: true, altKey: true, key: "s" }),
          // Missing Shift
          createMockKeydownEvent({ metaKey: true, shiftKey: false, key: "s" }),
          // Missing Cmd/Ctrl
          createMockKeydownEvent({ shiftKey: true, key: "s" }),
          // Wrong key
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "k" }),
          // Already prevented
          createMockKeydownEvent({
            metaKey: true,
            shiftKey: true,
            key: "s",
            defaultPrevented: true,
          }),
          // IME isComposing
          createMockKeydownEvent({
            metaKey: true,
            shiftKey: true,
            key: "s",
            isComposing: true,
          }),
          // IME keyCode 229
          createMockKeydownEvent({
            metaKey: true,
            shiftKey: true,
            key: "s",
            keyCode: 229,
          }),
          // IME key Process
          createMockKeydownEvent({
            metaKey: true,
            shiftKey: true,
            key: "Process",
          }),
        ];

        for (const evt of ignoredEvents) {
          win.dispatchKeydown(evt);
          assert.equal(evt.preventDefaultCalls, 0);
        }
        assert.equal(calls, 0);
      } finally {
        dispose();
      }
    });
  });

  it("returns no-op on native platforms without touching window", () => {
    const g = globalThis as { window?: unknown };
    const prevDescriptor = Object.getOwnPropertyDescriptor(g, "window");
    let windowAccessed = false;
    Object.defineProperty(g, "window", {
      configurable: true,
      get() {
        windowAccessed = true;
        throw new Error("window must not be touched on native");
      },
    });
    try {
      const disposeIos = subscribeOpenShortcut("ios", () => {
        throw new Error("should not fire");
      });
      const disposeAndroid = subscribeOpenShortcut("android", () => {
        throw new Error("should not fire");
      });
      disposeIos();
      disposeAndroid();
      assert.equal(windowAccessed, false);
    } finally {
      if (prevDescriptor) {
        Object.defineProperty(g, "window", prevDescriptor);
      } else {
        delete g.window;
      }
    }
  });

  it("prevents hidden RetainedPanel tab B (display: none / zero rect) from stealing Cmd+Shift+S from visible Tab A", () => {
    const win = createMockWindow("/h/srv_1/workspace/ws-1");
    withMockBrowserEnv(win, () => {
      const tabA = new MockElement();
      const anchorA = new MockElement();
      tabA.append(anchorA);

      // RetainedPanel Tab B mounted later and hidden via display: none (zero rect)
      const tabB = new MockElement({ style: { display: "none" } });
      const anchorB = new MockElement();
      tabB.append(anchorB);

      win.document.body.append(tabA, tabB);

      const fired: string[] = [];
      const disposeA = subscribeOpenShortcut("web", () => fired.push("tab-a"), {
        hostId: "srv_1",
        getAnchor: () => anchorA,
      });
      const disposeB = subscribeOpenShortcut("web", () => fired.push("tab-b"), {
        hostId: "srv_1",
        getAnchor: () => anchorB,
      });

      try {
        const evt = createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" });
        win.dispatchKeydown(evt);
        assert.deepEqual(fired, ["tab-a"]);
        assert.equal(evt.preventDefaultCalls, 1);
      } finally {
        disposeB();
        disposeA();
      }
    });
  });

  it("does not call preventDefault or open Modal for Host 1 when Host 2 route is active or Host 1 anchor is hidden", () => {
    const win = createMockWindow("/h/srv_2/workspace/ws-2");
    withMockBrowserEnv(win, () => {
      const anchorHost1 = new MockElement();
      win.document.body.append(anchorHost1);
      let opened = 0;

      const dispose = subscribeOpenShortcut("web", () => {
        opened += 1;
      }, {
        hostId: "srv_1",
        getAnchor: () => anchorHost1,
      });

      try {
        // Host 2 route active -> Host 1 must stay hands-off (no preventDefault!)
        const evtOtherHost = createMockKeydownEvent({
          metaKey: true,
          shiftKey: true,
          key: "s",
        });
        win.dispatchKeydown(evtOtherHost);
        assert.equal(opened, 0);
        assert.equal(evtOtherHost.preventDefaultCalls, 0);

        // Even if route switches to /new, a hidden Host 1 anchor must NOT call preventDefault
        win.location.pathname = "/new";
        anchorHost1.style.display = "none";
        const evtHidden = createMockKeydownEvent({
          metaKey: true,
          shiftKey: true,
          key: "s",
        });
        win.dispatchKeydown(evtHidden);
        assert.equal(opened, 0);
        assert.equal(evtHidden.preventDefaultCalls, 0);
      } finally {
        dispose();
      }
    });
  });

  it("does not call preventDefault on non-composer pages when no visible anchor exists", () => {
    const win = createMockWindow("/settings");
    withMockBrowserEnv(win, () => {
      const hiddenRetained = new MockElement({ style: { display: "none" } });
      const hiddenAnchor = new MockElement();
      hiddenRetained.append(hiddenAnchor);
      win.document.body.append(hiddenRetained);

      let opened = 0;
      const disposeHidden = subscribeOpenShortcut("web", () => {
        opened += 1;
      }, {
        hostId: "srv_1",
        getAnchor: () => hiddenAnchor,
      });
      const disposeMissing = subscribeOpenShortcut("web", () => {
        opened += 1;
      }, {
        hostId: "srv_1",
        getAnchor: () => null,
      });

      try {
        for (const route of ["/settings", "/sessions", "/h/srv_1/plugin/board"]) {
          win.location.pathname = route;
          const evt = createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" });
          win.dispatchKeydown(evt);
          assert.equal(evt.preventDefaultCalls, 0);
        }
        assert.equal(opened, 0);
      } finally {
        disposeMissing();
        disposeHidden();
      }
    });
  });

  it("targets the split pane containing document.activeElement, honors isPreferred, and falls back to first visible pane", () => {
    const win = createMockWindow("/h/srv_1/workspace/ws-1");
    withMockBrowserEnv(win, () => {
      const splitRoot = new MockElement();

      // Pane 1
      const pane1 = new MockElement();
      const chat1 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "ag-1" },
      });
      const composer1 = new MockElement({
        attrs: { "data-testid": "message-input-root" },
      });
      const textarea1 = new MockElement();
      const anchor1 = new MockElement();
      composer1.append(textarea1, anchor1);
      pane1.append(chat1, composer1);

      // Pane 2
      const pane2 = new MockElement();
      const chat2 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "ag-2" },
      });
      const chat2Child = new MockElement();
      chat2.append(chat2Child);
      const composer2 = new MockElement({
        attrs: { "data-testid": "message-input-root" },
      });
      const textarea2 = new MockElement();
      const anchor2 = new MockElement();
      composer2.append(textarea2, anchor2);
      pane2.append(chat2, composer2);

      splitRoot.append(pane1, pane2);
      win.document.body.append(splitRoot);

      const fired: string[] = [];
      let pane1Preferred = false;
      let pane2Preferred = false;

      const dispose1 = subscribeOpenShortcut("web", () => fired.push("pane-1"), {
        hostId: "srv_1",
        getAnchor: () => anchor1,
        isPreferred: () => pane1Preferred,
      });
      const dispose2 = subscribeOpenShortcut("web", () => fired.push("pane-2"), {
        hostId: "srv_1",
        getAnchor: () => anchor2,
        isPreferred: () => pane2Preferred,
      });

      try {
        // Singleton listener attached only once
        assert.equal(win.addCount, 1);
        assert.equal(win.listenerCount("keydown"), 1);

        // Focus in Pane 2 composer -> Pane 2 wins
        win.document.activeElement = textarea2;
        win.dispatchKeydown(
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
        );
        assert.deepEqual(fired, ["pane-2"]);

        // Focus in Pane 2 chat scroll -> Pane 2 still wins
        win.document.activeElement = chat2Child;
        win.dispatchKeydown(
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
        );
        assert.deepEqual(fired, ["pane-2", "pane-2"]);

        // Focus in Pane 1 composer -> Pane 1 wins
        win.document.activeElement = textarea1;
        win.dispatchKeydown(
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
        );
        assert.deepEqual(fired, ["pane-2", "pane-2", "pane-1"]);

        // Modal already open in Pane 2 (isPreferred) overrides activeElement in Pane 1
        pane2Preferred = true;
        win.dispatchKeydown(
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
        );
        assert.deepEqual(fired, ["pane-2", "pane-2", "pane-1", "pane-2"]);
        pane2Preferred = false;

        // Focus outside both panes -> falls back to first visible pane (Pane 1)
        win.document.activeElement = win.document.body;
        win.dispatchKeydown(
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
        );
        assert.deepEqual(fired, ["pane-2", "pane-2", "pane-1", "pane-2", "pane-1"]);

        // Preferred Pane 1 wins even with focus on body
        pane1Preferred = true;
        win.dispatchKeydown(
          createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
        );
        assert.deepEqual(fired, [
          "pane-2",
          "pane-2",
          "pane-1",
          "pane-2",
          "pane-1",
          "pane-1",
        ]);
      } finally {
        dispose2();
        dispose1();
      }
    });
  });

  it("handles narrow/asymmetric split panes where PluginToolbarSlot overflows to aria-hidden measuring state", () => {
    const win = createMockWindow("/h/srv_1/workspace/ws-1");
    withMockBrowserEnv(win, () => {
      const splitRoot = new MockElement();

      // Pane 1: wide toolbar (inline anchor visible)
      const pane1 = new MockElement();
      const chat1 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "agent-wide" },
      });
      const composer1 = new MockElement({ attrs: { "data-testid": "message-input-root" } });
      const textarea1 = new MockElement();
      const slot1 = new MockElement({ attrs: { "data-testid": "plugin-toolbar-items" } });
      const anchor1 = new MockElement();
      slot1.append(anchor1);
      composer1.append(textarea1, slot1);
      pane1.append(chat1, composer1);

      // Pane 2: narrow toolbar (PluginToolbarSlot measuring state: aria-hidden + visibility: hidden)
      const pane2 = new MockElement();
      const chat2 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "agent-narrow" },
      });
      const composer2 = new MockElement({ attrs: { "data-testid": "message-input-root" } });
      const textarea2 = new MockElement();
      const slot2 = new MockElement({
        attrs: { "data-testid": "plugin-toolbar-items", "aria-hidden": "true" },
        style: { visibility: "hidden" },
      });
      const anchor2 = new MockElement();
      slot2.append(anchor2);
      composer2.append(textarea2, slot2);
      pane2.append(chat2, composer2);

      // Hidden RetainedPanel Pane 3 (display: none above message-input-root) must still stay excluded
      const hiddenTab = new MockElement({ style: { display: "none" } });
      const chat3 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "agent-hidden" },
      });
      const composer3 = new MockElement({ attrs: { "data-testid": "message-input-root" } });
      const anchor3 = new MockElement();
      composer3.append(anchor3);
      hiddenTab.append(chat3, composer3);

      splitRoot.append(pane1, pane2, hiddenTab);
      win.document.body.append(splitRoot);

      const fired: string[] = [];
      const dispose1 = subscribeOpenShortcut("web", () => fired.push("wide"), {
        hostId: "srv_1",
        getAnchor: () => anchor1,
      });
      const dispose2 = subscribeOpenShortcut("web", () => fired.push("narrow"), {
        hostId: "srv_1",
        getAnchor: () => anchor2,
      });
      const dispose3 = subscribeOpenShortcut("web", () => fired.push("hidden"), {
        hostId: "srv_1",
        getAnchor: () => anchor3,
      });

      try {
        // Focus in narrow Pane 2 -> MUST open Pane 2, NOT hijack Pane 1!
        win.document.activeElement = textarea2;
        const ev = createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" });
        win.dispatchKeydown(ev);
        assert.equal(ev.defaultPrevented, true);
        assert.deepEqual(fired, ["narrow"]);

        // resolveWebComposerAgentId inside measuring slot still resolves Pane 2's agentId
        assert.equal(resolveWebComposerAgentId("web", anchor2, "srv_1"), "agent-narrow");
        // Hidden RetainedPanel still resolves undefined
        assert.equal(resolveWebComposerAgentId("web", anchor3, "srv_1"), undefined);
      } finally {
        dispose3();
        dispose2();
        dispose1();
      }
    });
  });

  it("supports idempotent cleanup, fallback to earlier handler, and detaches from exact original target", () => {
    const win1 = createMockWindow("/h/srv_1/workspace/ws-1");
    const win2 = createMockWindow("/h/srv_1/workspace/ws-1");
    const g = globalThis as { window?: unknown; document?: unknown; location?: unknown };
    const prevWin = g.window;
    const prevDoc = g.document;
    const prevLoc = g.location;
    g.window = win1;
    g.document = win1.document;
    g.location = win1.location;

    try {
      const anchor1 = new MockElement();
      const anchor2 = new MockElement();
      win1.document.body.append(anchor1, anchor2);

      const fired: string[] = [];
      const dispose1 = subscribeOpenShortcut("web", () => fired.push("first"), {
        hostId: "srv_1",
        getAnchor: () => anchor1,
      });
      const dispose2 = subscribeOpenShortcut("web", () => fired.push("second"), {
        hostId: "srv_1",
        getAnchor: () => anchor2,
      });

      // Dispose second twice (idempotent) -> falls back to first
      dispose2();
      dispose2();
      assert.equal(win1.listenerCount("keydown"), 1);

      win1.dispatchKeydown(
        createMockKeydownEvent({ metaKey: true, shiftKey: true, key: "s" }),
      );
      assert.deepEqual(fired, ["first"]);

      // Swap globalThis.window before final cleanup; cleanup must still detach from win1
      g.window = win2;
      dispose1();
      dispose1();

      assert.equal(win1.listenerCount("keydown"), 0);
      assert.equal(win1.removeCount, 1);
      assert.equal(win2.removeCount, 0);
    } finally {
      if (prevWin === undefined) delete g.window;
      else g.window = prevWin;
      if (prevDoc === undefined) delete g.document;
      else g.document = prevDoc;
      if (prevLoc === undefined) delete g.location;
      else g.location = prevLoc;
    }
  });
});

describe("resolveWebComposerAgentId", () => {
  it("resolves exact split-pane agentId from anchor, rejects hidden panes, and falls back to standalone agent route", () => {
    const win = createMockWindow("/h/srv_1/workspace/ws-1");
    withMockBrowserEnv(win, () => {
      const splitRoot = new MockElement();

      const pane1 = new MockElement();
      const chat1 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "ag-1" },
      });
      const anchor1 = new MockElement();
      pane1.append(chat1, new MockElement().append(anchor1));

      const pane2 = new MockElement();
      const chat2 = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "ag-2" },
      });
      const anchor2 = new MockElement();
      pane2.append(chat2, new MockElement().append(anchor2));

      const hiddenPane = new MockElement({ style: { display: "none" } });
      const hiddenChat = new MockElement({
        attrs: { "data-testid": "agent-chat-scroll", "data-paseo-agent-id": "ag-hidden" },
      });
      const hiddenAnchor = new MockElement();
      hiddenPane.append(hiddenChat, hiddenAnchor);

      const outsideAnchor = new MockElement();
      splitRoot.append(pane1, pane2, hiddenPane, outsideAnchor);
      win.document.body.append(splitRoot);

      assert.equal(resolveWebComposerAgentId("web", anchor1), "ag-1");
      assert.equal(resolveWebComposerAgentId("web", anchor2), "ag-2");
      assert.equal(resolveWebComposerAgentId("web", hiddenAnchor), undefined);
      // Outside both split panes -> 2 visible chats, must NOT guess on workspace route
      assert.equal(resolveWebComposerAgentId("web", outsideAnchor), undefined);
      // Native platforms return undefined
      assert.equal(resolveWebComposerAgentId("ios", anchor1), undefined);
      assert.equal(resolveWebComposerAgentId("android", anchor1), undefined);

      // Standalone agent route fallback when anchor has no chat pane in DOM
      win.location.pathname = "/h/srv_1/agent/ag-standalone";
      const standaloneAnchor = new MockElement();
      assert.equal(resolveWebComposerAgentId("web", standaloneAnchor), "ag-standalone");
      assert.equal(
        resolveWebComposerAgentId("web", standaloneAnchor, "srv_1"),
        "ag-standalone",
      );
      // Multi-host boundary enforced when hostId is provided
      assert.equal(
        resolveWebComposerAgentId("web", standaloneAnchor, "srv_2"),
        undefined,
      );
    });
  });
});

describe("triggerRewrite", () => {
  it("dispatches paseo:btw:assist CustomEvent on web with and without agentId", () => {
    const g = globalThis as { document?: unknown };
    const prevDoc = g.document;
    const target = new EventTarget();
    const received: Array<{ agentId?: string | null; draft: string }> = [];

    target.addEventListener("paseo:btw:assist", (event) => {
      received.push(
        (event as CustomEvent<{ agentId?: string | null; draft: string }>).detail,
      );
    });

    g.document = target;
    try {
      triggerRewrite("web", "draft without agent");
      triggerRewrite("web", "draft with null", null);
      triggerRewrite("web", "draft with empty", "");
      triggerRewrite("web", "draft with agent", "ag-99");

      assert.deepEqual(received, [
        { draft: "draft without agent" },
        { draft: "draft with null" },
        { draft: "draft with empty" },
        { agentId: "ag-99", draft: "draft with agent" },
      ]);
    } finally {
      if (prevDoc === undefined) {
        delete g.document;
      } else {
        g.document = prevDoc;
      }
    }
  });

  it("is a no-op on native platforms (ios and android)", () => {
    const g = globalThis as { document?: unknown };
    const prevDoc = g.document;
    const target = new EventTarget();
    let count = 0;

    target.addEventListener("paseo:btw:assist", () => {
      count += 1;
    });

    g.document = target;
    try {
      triggerRewrite("ios", "draft", "ag-1");
      triggerRewrite("android", "draft", "ag-1");
      assert.equal(count, 0);
    } finally {
      if (prevDoc === undefined) {
        delete g.document;
      } else {
        g.document = prevDoc;
      }
    }
  });
});
