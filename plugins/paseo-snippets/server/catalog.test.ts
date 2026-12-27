import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { PluginServerPaseoApi } from "@getpaseo/plugin/server";
import {
  createCatalogService,
  MAX_PARSE_CACHE_ENTRIES,
  MAX_SNIPPETS_PER_DIR,
} from "./catalog.ts";
import { MAX_SNIPPET_BYTES } from "./parser.ts";
import {
  createWorkspaceDirResolver,
  MAX_WORKSPACE_DIR_CACHE_ENTRIES,
  WORKSPACE_DIR_CACHE_TTL_MS,
} from "./workspace-dir.ts";

interface MockPaseoConfig {
  workspaces?: Record<string, { directory: string | null; throwError?: Error }>;
  agents?: Record<
    string,
    { cwd: string | null; archivedAt?: string | null; missing?: boolean; throwError?: Error }
  >;
}

function createMockPaseo(config: MockPaseoConfig) {
  const workspaceRefreshCalls: string[] = [];
  const agentRefreshCalls: string[] = [];

  const api = {
    workspaces: {
      ref(workspaceId: string) {
        let directory: string | null = null;
        return {
          id: workspaceId,
          get directory() {
            return directory;
          },
          async refresh() {
            workspaceRefreshCalls.push(workspaceId);
            const entry = config.workspaces?.[workspaceId];
            if (entry?.throwError) throw entry.throwError;
            directory = entry?.directory ?? null;
            return directory ? { id: workspaceId, workspaceDirectory: directory } : null;
          },
        };
      },
    },
    agents: {
      ref(agentId: string) {
        return {
          id: agentId,
          async refresh() {
            agentRefreshCalls.push(agentId);
            const entry = config.agents?.[agentId];
            if (entry?.throwError) throw entry.throwError;
            if (!entry || entry.missing) return null;
            return {
              agent: {
                id: agentId,
                cwd: entry.cwd,
                archivedAt: entry.archivedAt ?? null,
              },
              project: null,
            };
          },
        };
      },
    },
  } as unknown as PluginServerPaseoApi;

  return { api, workspaceRefreshCalls, agentRefreshCalls };
}

describe("createWorkspaceDirResolver", () => {
  it("resolves workspaceId and caches within 60s TTL, refreshing after expiry", async () => {
    let nowMs = 1_000_000;
    const mock = createMockPaseo({
      workspaces: { ws1: { directory: "/tmp/ws-one" } },
    });
    const resolver = createWorkspaceDirResolver({ now: () => nowMs });

    assert.equal(await resolver.resolve({ workspaceId: "ws1" }, mock.api), "/tmp/ws-one");
    assert.equal(mock.workspaceRefreshCalls.length, 1);

    nowMs += WORKSPACE_DIR_CACHE_TTL_MS - 1;
    assert.equal(await resolver.resolve({ workspaceId: "ws1" }, mock.api), "/tmp/ws-one");
    assert.equal(mock.workspaceRefreshCalls.length, 1);

    nowMs += 2;
    assert.equal(await resolver.resolve({ workspaceId: "ws1" }, mock.api), "/tmp/ws-one");
    assert.equal(mock.workspaceRefreshCalls.length, 2);
  });

  it("resolves active agentId cwd and degrades cleanly for archived, missing, or throwing lookups", async () => {
    const mock = createMockPaseo({
      workspaces: {
        broken: { directory: null, throwError: new Error("rpc failed") },
      },
      agents: {
        active: { cwd: "/tmp/agent-cwd", archivedAt: null },
        archived: { cwd: "/tmp/archived-cwd", archivedAt: "2026-01-01T00:00:00.000Z" },
        missing: { cwd: null, missing: true },
        failing: { cwd: null, throwError: new Error("timeout") },
      },
    });
    const resolver = createWorkspaceDirResolver();

    assert.equal(await resolver.resolve({ agentId: "active" }, mock.api), "/tmp/agent-cwd");
    assert.equal(await resolver.resolve({ agentId: "archived" }, mock.api), undefined);
    assert.equal(await resolver.resolve({ agentId: "missing" }, mock.api), undefined);
    assert.equal(await resolver.resolve({ agentId: "failing" }, mock.api), undefined);
    assert.equal(await resolver.resolve({ workspaceId: "broken" }, mock.api), undefined);
    assert.equal(await resolver.resolve({ workspaceId: "any" }, undefined), undefined);
  });

  it("bounds cache at 200 entries with LRU eviction", async () => {
    const workspaces: Record<string, { directory: string }> = {};
    for (let i = 0; i < MAX_WORKSPACE_DIR_CACHE_ENTRIES + 5; i += 1) {
      workspaces[`ws-${i}`] = { directory: `/tmp/ws-${i}` };
    }
    const mock = createMockPaseo({ workspaces });
    const resolver = createWorkspaceDirResolver({ now: () => 5000 });

    for (let i = 0; i < MAX_WORKSPACE_DIR_CACHE_ENTRIES + 5; i += 1) {
      await resolver.resolve({ workspaceId: `ws-${i}` }, mock.api);
    }

    assert.equal(resolver.size, MAX_WORKSPACE_DIR_CACHE_ENTRIES);
    const callsBefore = mock.workspaceRefreshCalls.length;

    await resolver.resolve({ workspaceId: `ws-${MAX_WORKSPACE_DIR_CACHE_ENTRIES + 4}` }, mock.api);
    assert.equal(mock.workspaceRefreshCalls.length, callsBefore);

    await resolver.resolve({ workspaceId: "ws-0" }, mock.api);
    assert.equal(mock.workspaceRefreshCalls.length, callsBefore + 1);
  });
});

describe("createCatalogService", () => {
  const tempRoots: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), `paseo-snippets-${prefix}-`));
    tempRoots.push(dir);
    return dir;
  }

  after(async () => {
    await Promise.all(tempRoots.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("handles cold start with missing global and auto directories without warnings", async () => {
    const root = await makeTempDir("cold");
    const warnings: string[] = [];
    const catalog = createCatalogService({
      globalDir: path.join(root, "does-not-exist"),
      frecencyPath: path.join(root, "state", "frecency.json"),
      warn: (msg) => warnings.push(msg),
    });

    assert.deepEqual(await catalog.search({ query: "" }), []);
    assert.deepEqual(warnings, []);
    catalog.dispose();
  });

  it("overlays project > global > auto with normalized-body dedup and silently ignores legacy slash keys", async () => {
    const root = await makeTempDir("overlay");
    const globalDir = path.join(root, "global");
    const autoDir = path.join(globalDir, "_auto");
    const wsDir = path.join(root, "workspace-a");
    const projectSnippetsDir = path.join(wsDir, ".agents", "snippets");
    await mkdir(autoDir, { recursive: true });
    await mkdir(projectSnippetsDir, { recursive: true });

    await writeFile(
      path.join(globalDir, "review.md"),
      `---\ntitle: Global Review\nslash: s-review\nkeywords: [global-kw]\n---\nGlobal review body`,
      "utf8",
    );
    await writeFile(
      path.join(globalDir, "global-only.md"),
      `---\ntitle: Global Only\nslash: s-global\n---\nRun   global   check`,
      "utf8",
    );

    await writeFile(
      path.join(projectSnippetsDir, "review.md"),
      `---\ntitle: Project Review Override\nslash: s-ignored-override\nkeywords: [proj-kw]\n---\nProject review body for $0`,
      "utf8",
    );
    await writeFile(
      path.join(projectSnippetsDir, "deploy.md"),
      `---\ntitle: Project Deploy\n---\nDeploy staging now`,
      "utf8",
    );

    await writeFile(
      path.join(autoDir, "review.md"),
      `---\ntitle: Auto Review Dup ID\n---\nDifferent auto body`,
      "utf8",
    );
    await writeFile(
      path.join(autoDir, "dup-body.md"),
      `---\ntitle: Auto Dup Body\n---\n  run GLOBAL\ncheck  `,
      "utf8",
    );
    await writeFile(
      path.join(autoDir, "auto-unique.md"),
      `---\ntitle: Auto Unique\nkeywords: [recent-kw]\n---\nSummarize open PRs`,
      "utf8",
    );

    const warnings: string[] = [];
    const mock = createMockPaseo({
      workspaces: { wsA: { directory: wsDir } },
    });
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      warn: (msg) => warnings.push(msg),
    });

    const all = await catalog.search({ query: "", workspaceId: "wsA" }, mock.api);
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      all.map((s) => ({ id: s.id, scope: s.scope, keywords: s.keywords, title: s.title })),
      [
        { id: "deploy", scope: "project", keywords: [], title: "Project Deploy" },
        {
          id: "review",
          scope: "project",
          keywords: ["proj-kw"],
          title: "Project Review Override",
        },
        { id: "global-only", scope: "global", keywords: [], title: "Global Only" },
        { id: "auto-unique", scope: "auto", keywords: ["recent-kw"], title: "Auto Unique" },
      ],
    );

    catalog.dispose();
  });

  it("prevents double-loading when project snippets dir resolves to same realpath as globalDir", async () => {
    const root = await makeTempDir("same-realpath");
    const homeLikeDir = path.join(root, "home");
    const globalDir = path.join(homeLikeDir, ".agents", "snippets");
    await mkdir(globalDir, { recursive: true });
    await writeFile(path.join(globalDir, "note.md"), "Hello world", "utf8");

    const symlinkWs = path.join(root, "symlink-ws");
    await mkdir(path.join(symlinkWs, ".agents"), { recursive: true });
    await symlink(globalDir, path.join(symlinkWs, ".agents", "snippets"));

    const mock = createMockPaseo({
      workspaces: {
        home: { directory: homeLikeDir },
        linked: { directory: symlinkWs },
      },
    });
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
    });

    const fromHome = await catalog.search({ query: "", workspaceId: "home" }, mock.api);
    assert.equal(fromHome.length, 1);
    assert.equal(fromHome[0]?.scope, "global");

    const fromLinked = await catalog.search({ query: "", workspaceId: "linked" }, mock.api);
    assert.equal(fromLinked.length, 1);
    assert.equal(fromLinked[0]?.scope, "global");

    catalog.dispose();
  });

  it("follows chezmoi symlinks, reflects target edits via mtimeMs:size cache, and skips dangling symlinks", async () => {
    const root = await makeTempDir("symlinks");
    const globalDir = path.join(root, "global");
    const externalDir = path.join(root, "chezmoi-source");
    await mkdir(globalDir, { recursive: true });
    await mkdir(externalDir, { recursive: true });

    const targetFile = path.join(externalDir, "linked.md");
    await writeFile(targetFile, `---\ntitle: Linked V1\n---\nBody V1`, "utf8");
    await symlink(targetFile, path.join(globalDir, "linked.md"));
    await symlink(path.join(externalDir, "missing.md"), path.join(globalDir, "dangling.md"));
    await mkdir(path.join(globalDir, "nested.md"));
    await writeFile(path.join(globalDir, ".hidden.md"), "Hidden body", "utf8");
    await writeFile(path.join(globalDir, "ignore.txt"), "Ignored", "utf8");

    const warnings: string[] = [];
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      warn: (msg) => warnings.push(msg),
    });

    const v1 = await catalog.search({ query: "" });
    assert.equal(v1.length, 1);
    assert.equal(v1[0]?.id, "linked");
    assert.equal(v1[0]?.title, "Linked V1");
    assert.equal(v1[0]?.body, "Body V1");
    assert.ok(warnings.some((w) => w.includes("dangling.md")));

    await writeFile(targetFile, `---\ntitle: Linked V2\n---\nBody V2 updated`, "utf8");
    const future = new Date(Date.now() + 5_000);
    await utimes(targetFile, future, future);

    const v2 = await catalog.search({ query: "" });
    assert.equal(v2.length, 1);
    assert.equal(v2[0]?.title, "Linked V2");
    assert.equal(v2[0]?.body, "Body V2 updated");

    catalog.dispose();
  });

  it("uses per-file mtimeMs:size cache and prunes stale entries even with trailing-slash dir paths", async () => {
    const root = await makeTempDir("cache-trailing-slash");
    const globalDir = path.join(root, "global");
    await mkdir(globalDir, { recursive: true });

    const filePath = path.join(globalDir, "broken.md");
    const fixedTime = new Date(1_700_000_000_000);
    await writeFile(filePath, `---\ntitle: Unclosed`, "utf8");
    await utimes(filePath, fixedTime, fixedTime);

    const warnings: string[] = [];
    const catalog = createCatalogService({
      globalDir: `${globalDir}${path.sep}`,
      frecencyPath: path.join(root, "frecency.json"),
      warn: (msg) => warnings.push(msg),
    });

    await catalog.search({ query: "" });
    assert.equal(warnings.length, 1);

    // Unchanged file hits cache (no duplicate warning).
    await catalog.search({ query: "" });
    assert.equal(warnings.length, 1);

    // Deleting file + scanning must prune cache even though globalDir had a trailing separator.
    await rm(filePath);
    await catalog.search({ query: "" });
    assert.equal(warnings.length, 1);

    // Recreate with identical mtime & size -> must miss cache and warn again.
    await writeFile(filePath, `---\ntitle: Unclosed`, "utf8");
    await utimes(filePath, fixedTime, fixedTime);
    await catalog.search({ query: "" });
    assert.equal(warnings.length, 2);

    catalog.dispose();
  });

  it("bounds parseCache at MAX_PARSE_CACHE_ENTRIES (500) with LRU eviction", async () => {
    const root = await makeTempDir("parse-cache-lru");
    const globalDir = path.join(root, "global");
    const ws1 = path.join(root, "ws1");
    const ws2 = path.join(root, "ws2");
    const ws1Dir = path.join(ws1, ".agents", "snippets");
    const ws2Dir = path.join(ws2, ".agents", "snippets");
    await Promise.all([
      mkdir(globalDir, { recursive: true }),
      mkdir(ws1Dir, { recursive: true }),
      mkdir(ws2Dir, { recursive: true }),
    ]);

    assert.equal(MAX_PARSE_CACHE_ENTRIES, 500);

    // Populate 200 files in each of globalDir, ws1Dir, ws2Dir (600 total > 500 cap).
    // Place an unclosed-frontmatter sentinel as file 000 in globalDir and ws1Dir so
    // cache misses are directly observable via warnings.
    const writes: Promise<void>[] = [];
    for (let i = 0; i < MAX_SNIPPETS_PER_DIR; i += 1) {
      const padded = String(i).padStart(3, "0");
      writes.push(
        writeFile(
          path.join(globalDir, `g-${padded}.md`),
          i === 0 ? "---\ntitle: Global Sentinel" : `Global body ${padded}`,
          "utf8",
        ),
        writeFile(
          path.join(ws1Dir, `p1-${padded}.md`),
          i === 0 ? "---\ntitle: WS1 Sentinel" : `WS1 body ${padded}`,
          "utf8",
        ),
        writeFile(path.join(ws2Dir, `p2-${padded}.md`), `WS2 body ${padded}`, "utf8"),
      );
    }
    await Promise.all(writes);

    const warnings: string[] = [];
    const mock = createMockPaseo({
      workspaces: {
        ws1: { directory: ws1 },
        ws2: { directory: ws2 },
      },
    });
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      warn: (msg) => warnings.push(msg),
    });

    const countWarningsFor = (needle: string) => warnings.filter((w) => w.includes(needle)).length;

    // 1. Scan global (200) + ws1 (200) -> 400 cached entries.
    await catalog.search({ query: "", workspaceId: "ws1" }, mock.api);
    assert.equal(countWarningsFor("g-000.md"), 1);
    assert.equal(countWarningsFor("p1-000.md"), 1);

    // 2. Scan global only -> hits all 200 global entries, refreshing them to MRU ahead of ws1.
    await catalog.search({ query: "" });
    assert.equal(countWarningsFor("g-000.md"), 1);

    // 3. Scan global (200 hits -> MRU) + ws2 (200 new) -> total 600 exceeds 500,
    // evicting the 100 oldest ws1 entries (including p1-000.md) while keeping global cached.
    await catalog.search({ query: "", workspaceId: "ws2" }, mock.api);
    assert.equal(countWarningsFor("g-000.md"), 1);

    // 4. Scan ws1 again -> g-000.md is still cached (no new warning), p1-000.md was evicted and reparses!
    await catalog.search({ query: "", workspaceId: "ws1" }, mock.api);
    assert.equal(countWarningsFor("g-000.md"), 1);
    assert.equal(countWarningsFor("p1-000.md"), 2);

    catalog.dispose();
  });

  it("caps files per directory at 200 in ascending lexicographical order", async () => {
    const root = await makeTempDir("cap");
    const globalDir = path.join(root, "global");
    await mkdir(globalDir, { recursive: true });

    for (let i = 0; i < MAX_SNIPPETS_PER_DIR + 5; i += 1) {
      const padded = String(i).padStart(3, "0");
      await writeFile(
        path.join(globalDir, `snip-${padded}.md`),
        `---\ntitle: Snippet ${padded}\n---\nBody ${padded}`,
        "utf8",
      );
    }

    const warnings: string[] = [];
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      warn: (msg) => warnings.push(msg),
    });

    const items = await catalog.search({ query: "" });
    assert.equal(items.length, MAX_SNIPPETS_PER_DIR);
    assert.ok(items.some((s) => s.id === "snip-000"));
    assert.ok(!items.some((s) => s.id === "snip-200"));
    assert.ok(warnings.some((w) => w.includes("capping at 200")));

    catalog.dispose();
  });

  it("evicts cached workspace directory on ENOENT and re-resolves on next search", async () => {
    const root = await makeTempDir("enoent-evict");
    const globalDir = path.join(root, "global");
    const wsV1 = path.join(root, "ws-v1");
    const wsV2 = path.join(root, "ws-v2");
    await mkdir(globalDir, { recursive: true });
    await mkdir(path.join(wsV1, ".agents", "snippets"), { recursive: true });
    await mkdir(path.join(wsV2, ".agents", "snippets"), { recursive: true });
    await writeFile(path.join(wsV1, ".agents", "snippets", "p.md"), "From V1", "utf8");
    await writeFile(path.join(wsV2, ".agents", "snippets", "p.md"), "From V2", "utf8");

    const workspaces: Record<string, { directory: string }> = {
      ws1: { directory: wsV1 },
    };
    const mock = createMockPaseo({ workspaces });
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      now: () => 10_000,
    });

    const first = await catalog.search({ query: "", workspaceId: "ws1" }, mock.api);
    assert.equal(first[0]?.body, "From V1");
    assert.equal(mock.workspaceRefreshCalls.length, 1);

    await rm(wsV1, { recursive: true, force: true });
    workspaces.ws1 = { directory: wsV2 };

    const afterDelete = await catalog.search({ query: "", workspaceId: "ws1" }, mock.api);
    assert.deepEqual(afterDelete, []);
    assert.equal(mock.workspaceRefreshCalls.length, 1);

    const recovered = await catalog.search({ query: "", workspaceId: "ws1" }, mock.api);
    assert.equal(recovered[0]?.body, "From V2");
    assert.equal(mock.workspaceRefreshCalls.length, 2);

    catalog.dispose();
  });

  it("wires frecency recordUse into search ranking", async () => {
    const root = await makeTempDir("frecency");
    const globalDir = path.join(root, "global");
    await mkdir(globalDir, { recursive: true });
    await writeFile(path.join(globalDir, "alpha.md"), `---\ntitle: Alpha\n---\nAlpha body`, "utf8");
    await writeFile(path.join(globalDir, "zeta.md"), `---\ntitle: Zeta\n---\nZeta body`, "utf8");

    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      now: () => 1_700_000_000_000,
    });

    const before = await catalog.search({ query: "" });
    assert.deepEqual(
      before.map((s) => s.id),
      ["alpha", "zeta"],
    );

    assert.equal(await catalog.recordUse("ZETA"), true);

    const afterUse = await catalog.search({ query: "" });
    assert.deepEqual(
      afterUse.map((s) => s.id),
      ["zeta", "alpha"],
    );

    catalog.dispose();
  });

  it("save creates globalDir on cold start, slugifies titles, deduplicates collisions, supports edit, and handles concurrent creates", async () => {
    const root = await makeTempDir("crud-save");
    const globalDir = path.join(root, "nested", "global");
    const fixedNow = 1_700_000_000_000;
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      now: () => fixedNow,
    });

    // Create first snippet (missing globalDir created automatically)
    const created = await catalog.save({
      title: "Deploy Production: [EU]!",
      keywords: ["deploy", "prod:eu", "a, b"],
      body: "Run rollout in EU cluster\nCheck health",
    });
    assert.equal(created.id, "deploy-production-eu");
    assert.equal(created.title, "Deploy Production: [EU]!");
    assert.deepEqual(created.keywords, ["deploy", "prod:eu", "a, b"]);
    assert.equal(created.body, "Run rollout in EU cluster\nCheck health");
    assert.equal(created.scope, "global");

    // Create with colliding title must pick -2 and never overwrite existing file
    const dup1 = await catalog.save({
      title: "Deploy Production: [EU]!",
      body: "Second rollout body",
    });
    assert.equal(dup1.id, "deploy-production-eu-2");

    // Concurrent creates with identical title must not race or overwrite
    const [concA, concB] = await Promise.all([
      catalog.save({ title: "Deploy Production: [EU]!", body: "Third body" }),
      catalog.save({ title: "Deploy Production: [EU]!", body: "Fourth body" }),
    ]);
    assert.deepEqual([concA.id, concB.id].sort(), [
      "deploy-production-eu-3",
      "deploy-production-eu-4",
    ]);

    // Non-ASCII title falls back to deterministic snippet-<timestamp> slug (and -2 on collision)
    const expectedFallback = `snippet-${fixedNow.toString(36)}`;
    const cjk1 = await catalog.save({
      title: "中文提示词",
      keywords: ["中文"],
      body: "以第一性原理分析",
    });
    const cjk2 = await catalog.save({
      title: "另一个中文标题",
      body: "第二个内容",
    });
    assert.equal(cjk1.id, expectedFallback);
    assert.equal(cjk2.id, `${expectedFallback}-2`);

    // Edit existing snippet by id updates in-place and invalidates parseCache
    const beforeEdit = await catalog.search({ query: "deploy-production-eu" });
    assert.ok(beforeEdit.some((s) => s.id === "deploy-production-eu" && s.body.includes("EU cluster")));

    const edited = await catalog.save({
      id: "deploy-production-eu",
      title: "Deploy Production Updated",
      keywords: ["updated"],
      body: "Updated body text",
    });
    assert.equal(edited.id, "deploy-production-eu");
    assert.equal(edited.title, "Deploy Production Updated");
    assert.deepEqual(edited.keywords, ["updated"]);

    const afterEdit = await catalog.search({ query: "deploy-production-eu" });
    const foundEdited = afterEdit.find((s) => s.id === "deploy-production-eu");
    assert.equal(foundEdited?.title, "Deploy Production Updated");
    assert.equal(foundEdited?.body, "Updated body text");
    assert.deepEqual(foundEdited?.keywords, ["updated"]);

    // Verify original -2 file was untouched
    const rawDup1 = await readFile(path.join(globalDir, "deploy-production-eu-2.md"), "utf8");
    assert.ok(rawDup1.includes("Second rollout body"));

    catalog.dispose();
  });

  it("save rejects unsafe ids, empty fields, and oversized payloads", async () => {
    const root = await makeTempDir("crud-save-reject");
    const globalDir = path.join(root, "global");
    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
    });

    const badIds = [
      "",
      "   ",
      ".",
      "..",
      ".hidden",
      "../escape",
      "sub/file",
      "sub\\file",
      "bad\0id",
    ];
    for (const id of badIds) {
      await assert.rejects(
        () => catalog.save({ id, title: "Title", body: "Body" }),
        /Invalid snippet id/,
      );
    }

    await assert.rejects(
      () => catalog.save({ title: "Too Big", body: "x".repeat(MAX_SNIPPET_BYTES) }),
      /exceeds maximum size/,
    );

    catalog.dispose();
  });

  it("delete removes global and auto snippets, handles ENOENT idempotently, and blocks traversal/project scope", async () => {
    const root = await makeTempDir("crud-delete");
    const globalDir = path.join(root, "global");
    const autoDir = path.join(globalDir, "_auto");
    await mkdir(autoDir, { recursive: true });

    const outsideFile = path.join(root, "keep-me.md");
    await writeFile(outsideFile, "Do not delete", "utf8");
    await writeFile(path.join(globalDir, "g1.md"), "Global 1", "utf8");
    await writeFile(path.join(autoDir, "a1.md"), "Auto 1", "utf8");

    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
    });

    assert.equal((await catalog.search({ query: "" })).length, 2);

    assert.equal(await catalog.delete({ id: "g1", scope: "global" }), true);
    assert.equal(await catalog.delete({ id: "g1", scope: "global" }), false);

    assert.equal(await catalog.delete({ id: "a1", scope: "auto" }), true);
    assert.equal(await catalog.delete({ id: "a1", scope: "auto" }), false);

    assert.deepEqual(await catalog.search({ query: "" }), []);

    // Path traversal rejected & outside file untouched
    await assert.rejects(
      () => catalog.delete({ id: "../keep-me", scope: "global" }),
      /Invalid snippet id/,
    );
    await assert.rejects(
      () => catalog.delete({ id: "../../keep-me", scope: "auto" }),
      /Invalid snippet id/,
    );
    await assert.rejects(
      () =>
        catalog.delete({
          id: "g1",
          scope: "project" as unknown as "global",
        }),
      /Cannot delete snippet in scope/,
    );
    assert.equal(await readFile(outsideFile, "utf8"), "Do not delete");

    catalog.dispose();
  });

  it("promote moves _auto snippet to global, preserves colliding manual files with suffix, and errors on missing/invalid source", async () => {
    const root = await makeTempDir("crud-promote");
    const globalDir = path.join(root, "global");
    const autoDir = path.join(globalDir, "_auto");
    await mkdir(autoDir, { recursive: true });

    // 1. Clean promotion with no collision
    await writeFile(
      path.join(autoDir, "recent-clean.md"),
      `---\ntitle: Recent Clean\nkeywords: [auto, clean]\n---\nPromoted body text`,
      "utf8",
    );

    // 2. Collision promotion where manual `shared.md` already exists
    const manualContent = `---\ntitle: Manual Original\n---\nManual body must survive\n`;
    await writeFile(path.join(globalDir, "shared.md"), manualContent, "utf8");
    await writeFile(
      path.join(autoDir, "shared.md"),
      `---\ntitle: Auto Shared\n---\nAuto body to preserve`,
      "utf8",
    );

    // 3. Invalid auto file (empty body)
    await writeFile(path.join(autoDir, "broken.md"), `---\ntitle: Empty\n---\n   `, "utf8");

    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
      warn: () => {},
    });

    const cleanPromoted = await catalog.promote({ id: "recent-clean" });
    assert.equal(cleanPromoted.id, "recent-clean");
    assert.equal(cleanPromoted.scope, "global");
    assert.equal(cleanPromoted.title, "Recent Clean");
    assert.deepEqual(cleanPromoted.keywords, ["auto", "clean"]);
    assert.equal(cleanPromoted.body, "Promoted body text");
    await assert.rejects(() => stat(path.join(autoDir, "recent-clean.md")));

    const collisionPromoted = await catalog.promote({ id: "shared" });
    assert.equal(collisionPromoted.id, "shared-2");
    assert.equal(collisionPromoted.scope, "global");
    assert.equal(collisionPromoted.title, "Auto Shared");
    assert.equal(collisionPromoted.body, "Auto body to preserve");
    // Manual file untouched byte-for-byte
    assert.equal(await readFile(path.join(globalDir, "shared.md"), "utf8"), manualContent);
    // Source _auto file deleted
    await assert.rejects(() => stat(path.join(autoDir, "shared.md")));

    const all = await catalog.search({ query: "" });
    assert.deepEqual(
      all.map((s) => ({ id: s.id, scope: s.scope })),
      [
        { id: "shared-2", scope: "global" },
        { id: "shared", scope: "global" },
        { id: "recent-clean", scope: "global" },
      ],
    );

    // Error cases
    await assert.rejects(() => catalog.promote({ id: "does-not-exist" }), /not found/);
    await assert.rejects(() => catalog.promote({ id: "broken" }), /invalid/);
    await assert.rejects(() => catalog.promote({ id: "../shared" }), /Invalid snippet id/);

    catalog.dispose();
  });

  it("resolves mixed-case and whitespace-padded filenames cleanly across save, delete, and promote", async () => {
    const root = await makeTempDir("canonical-filename-resolution");
    const globalDir = path.join(root, "global");
    const autoDir = path.join(globalDir, "_auto");
    await mkdir(autoDir, { recursive: true });

    const reviewFile = path.join(globalDir, "Review.MD");
    const paddedFile = path.join(globalDir, " My-Note .md");
    await writeFile(reviewFile, `---\ntitle: Original Review\n---\nOriginal review body\n`, "utf8");
    await writeFile(paddedFile, `---\ntitle: Original Note\n---\nOriginal note body\n`, "utf8");

    const catalog = createCatalogService({
      globalDir,
      frecencyPath: path.join(root, "frecency.json"),
    });

    // 1. save edits mixed-case and whitespace-padded files in place without creating duplicates
    const editedReview = await catalog.save({
      id: "review",
      title: "Updated Review",
      keywords: ["pr"],
      body: "Updated review body",
    });
    assert.equal(editedReview.id, "review");
    assert.equal(editedReview.title, "Updated Review");

    const editedNote = await catalog.save({
      id: "my-note",
      title: "Updated Note",
      body: "Updated note body",
    });
    assert.equal(editedNote.id, "my-note");
    assert.equal(editedNote.title, "Updated Note");

    const filesAfterEdit = (await readdir(globalDir)).filter((f) => f !== "_auto").sort();
    assert.deepEqual(filesAfterEdit, [" My-Note .md", "Review.MD"]);
    assert.ok((await readFile(reviewFile, "utf8")).includes("Updated review body"));
    assert.ok((await readFile(paddedFile, "utf8")).includes("Updated note body"));

    const afterEditSearch = await catalog.search({ query: "" });
    assert.equal(afterEditSearch.find((s) => s.id === "review")?.body, "Updated review body");
    assert.equal(afterEditSearch.find((s) => s.id === "my-note")?.body, "Updated note body");

    // 2. create without id avoids colliding with mixed-case global file
    const createdReview = await catalog.save({
      title: "Review",
      body: "Separate review snippet",
    });
    assert.equal(createdReview.id, "review-2");
    assert.ok((await readFile(reviewFile, "utf8")).includes("Updated review body"));

    // 3. promote reads mixed-case and whitespace-padded _auto files and avoids colliding with global canonical ids
    const autoReviewFile = path.join(autoDir, "review.md");
    const autoPaddedCollision = path.join(autoDir, " My-Note .MD");
    const autoCleanMixed = path.join(autoDir, " Deploy-Step .MD");
    await writeFile(autoReviewFile, `---\ntitle: Auto Review\n---\nAuto review body\n`, "utf8");
    await writeFile(autoPaddedCollision, `---\ntitle: Auto Padded Note\n---\nAuto note body\n`, "utf8");
    await writeFile(autoCleanMixed, `---\ntitle: Auto Deploy\n---\nRun deploy step\n`, "utf8");

    const reviewContentBeforePromote = await readFile(reviewFile, "utf8");
    const paddedContentBeforePromote = await readFile(paddedFile, "utf8");

    const promotedReview = await catalog.promote({ id: "review" });
    assert.equal(promotedReview.id, "review-3");
    assert.equal(promotedReview.body, "Auto review body");
    assert.equal(await readFile(reviewFile, "utf8"), reviewContentBeforePromote);
    await assert.rejects(() => stat(autoReviewFile));

    const promotedNote = await catalog.promote({ id: "my-note" });
    assert.equal(promotedNote.id, "my-note-2");
    assert.equal(promotedNote.body, "Auto note body");
    assert.equal(await readFile(paddedFile, "utf8"), paddedContentBeforePromote);
    await assert.rejects(() => stat(autoPaddedCollision));

    const promotedClean = await catalog.promote({ id: "deploy-step" });
    assert.equal(promotedClean.id, "deploy-step");
    assert.equal(promotedClean.body, "Run deploy step");
    await assert.rejects(() => stat(autoCleanMixed));

    // 4. delete removes mixed-case and whitespace-padded files in both global and auto scopes
    const autoDeleteTarget = path.join(autoDir, " Temp-Auto .MD");
    await writeFile(autoDeleteTarget, `---\ntitle: Temp\n---\nTemp body\n`, "utf8");

    assert.equal(await catalog.delete({ id: "review", scope: "global" }), true);
    assert.equal(await catalog.delete({ id: "review", scope: "global" }), false);
    await assert.rejects(() => stat(reviewFile));

    assert.equal(await catalog.delete({ id: "my-note", scope: "global" }), true);
    assert.equal(await catalog.delete({ id: "my-note", scope: "global" }), false);
    await assert.rejects(() => stat(paddedFile));

    assert.equal(await catalog.delete({ id: "temp-auto", scope: "auto" }), true);
    assert.equal(await catalog.delete({ id: "temp-auto", scope: "auto" }), false);
    await assert.rejects(() => stat(autoDeleteTarget));

    catalog.dispose();
  });
});
