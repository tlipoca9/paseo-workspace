import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  computeFrecencyScore,
  createFrecencyStore,
  defaultFrecencyPath,
  FRECENCY_HALF_LIFE_MS,
  MAX_FRECENCY_ENTRIES,
  rankSnippets,
  toSnippetListItem,
  type RankableSnippet,
} from "./frecency.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "paseo-frecency-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeSnippet(overrides: Partial<RankableSnippet> & { id: string }): RankableSnippet {
  return {
    title: overrides.id,
    body: `Body for ${overrides.id}`,
    keywords: [],
    scope: "global",
    mtimeMs: 1_000,
    ...overrides,
  };
}

describe("computeFrecencyScore", () => {
  it("applies exact 14-day half-life decay and clamps future timestamps", () => {
    const base = 1_700_000_000_000;
    const entry = { count: 8, lastUsedAt: base };

    assert.equal(computeFrecencyScore(entry, base), 8);
    assert.equal(computeFrecencyScore(entry, base + FRECENCY_HALF_LIFE_MS), 4);
    assert.equal(computeFrecencyScore(entry, base + 2 * FRECENCY_HALF_LIFE_MS), 2);
    // Future timestamp clamped to 0 elapsed ms
    assert.equal(computeFrecencyScore(entry, base - 10_000), 8);
  });

  it("orders fresher entries ahead of stale entries with equal count", () => {
    const now = 1_700_000_000_000;
    const recent = computeFrecencyScore({ count: 5, lastUsedAt: now - 1_000 }, now);
    const stale = computeFrecencyScore(
      { count: 5, lastUsedAt: now - FRECENCY_HALF_LIFE_MS },
      now,
    );
    assert.ok(recent > stale);
  });
});

describe("defaultFrecencyPath", () => {
  it("points to ~/.local/state/paseo-snippets/frecency.json", () => {
    assert.equal(
      defaultFrecencyPath(),
      path.join(os.homedir(), ".local", "state", "paseo-snippets", "frecency.json"),
    );
  });
});

describe("createFrecencyStore", () => {
  it("cold-starts silently on missing file and creates parent dirs on first write", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "nested", "state", "frecency.json");
    const warnings: string[] = [];
    const now = 1_700_000_000_000;

    const store = createFrecencyStore({
      filePath,
      now: () => now,
      warn: (msg) => warnings.push(msg),
    });

    assert.equal(await store.getScore("missing"), 0);
    assert.equal((await store.getScores()).size, 0);
    assert.equal(warnings.length, 0);

    await store.recordUse("hello");
    assert.equal(await store.getScore("hello"), 1);

    const raw = JSON.parse(await readFile(filePath, "utf8")) as {
      version: number;
      entries: Record<string, { count: number; lastUsedAt: number }>;
    };
    assert.equal(raw.version, 1);
    assert.deepEqual(raw.entries.hello, { count: 1, lastUsedAt: now });
  });

  it("updates with decay-preserving score(prev, now) + 1", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "frecency.json");
    let currentNow = 1_700_000_000_000;

    const store = createFrecencyStore({
      filePath,
      now: () => currentNow,
    });

    // Build up count = 8 at t0
    for (let i = 0; i < 8; i += 1) {
      await store.recordUse("deploy");
    }
    assert.equal(await store.getScore("deploy"), 8);

    // Advance 28 days (2 half-lives): 8 decays to 2, then +1 = 3
    currentNow += 2 * FRECENCY_HALF_LIFE_MS;
    await store.recordUse("deploy");
    assert.equal(await store.getScore("deploy"), 3);

    // Verify persisted value matches
    const raw = JSON.parse(await readFile(filePath, "utf8")) as {
      entries: Record<string, { count: number; lastUsedAt: number }>;
    };
    assert.deepEqual(raw.entries.deploy, { count: 3, lastUsedAt: currentNow });
  });

  it("normalizes ids to lowercase trimmed and reloads across fresh store instances", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "frecency.json");
    const now = 1_700_000_000_000;

    const store1 = createFrecencyStore({ filePath, now: () => now });
    await store1.recordUse("  My-Snippet  ");
    await store1.recordUse("MY-SNIPPET");
    await store1.recordUse("   "); // no-op

    const store2 = createFrecencyStore({ filePath, now: () => now });
    assert.equal(await store2.getScore("my-snippet"), 2);
    assert.equal(await store2.getScore("MY-SNIPPET"), 2);
    const allScores = await store2.getScores();
    assert.equal(allScores.size, 1);
    assert.equal(allScores.get("my-snippet"), 2);
  });

  it("recovers cleanly from corrupt JSON and wrong schema version", async () => {
    const dir = await makeTempDir();
    const now = 1_700_000_000_000;

    // 1. Corrupt JSON
    const corruptPath = path.join(dir, "corrupt.json");
    await writeFile(corruptPath, "{not valid json", "utf8");
    const corruptWarnings: string[] = [];
    const corruptStore = createFrecencyStore({
      filePath: corruptPath,
      now: () => now,
      warn: (msg) => corruptWarnings.push(msg),
    });

    assert.equal(await corruptStore.getScore("alpha"), 0);
    assert.equal(corruptWarnings.length, 1);

    await corruptStore.recordUse("alpha");
    const reloadedCorrupt = createFrecencyStore({ filePath: corruptPath, now: () => now });
    assert.equal(await reloadedCorrupt.getScore("alpha"), 1);

    // 2. Wrong version
    const wrongVersionPath = path.join(dir, "wrong-version.json");
    await writeFile(
      wrongVersionPath,
      JSON.stringify({ version: 2, entries: { beta: { count: 5, lastUsedAt: now } } }),
      "utf8",
    );
    const versionWarnings: string[] = [];
    const versionStore = createFrecencyStore({
      filePath: wrongVersionPath,
      now: () => now,
      warn: (msg) => versionWarnings.push(msg),
    });

    assert.equal(await versionStore.getScore("beta"), 0);
    assert.equal(versionWarnings.length, 1);

    await versionStore.recordUse("beta");
    const reloadedVersion = createFrecencyStore({ filePath: wrongVersionPath, now: () => now });
    assert.equal(await reloadedVersion.getScore("beta"), 1);
  });

  it("skips invalid individual entries while preserving valid ones", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "partial.json");
    const now = 1_700_000_000_000;

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        entries: {
          valid: { count: 3, lastUsedAt: now },
          negativeCount: { count: -1, lastUsedAt: now },
          zeroCount: { count: 0, lastUsedAt: now },
          missingTime: { count: 2 },
          notAnObject: "bad",
        },
      }),
      "utf8",
    );

    const store = createFrecencyStore({ filePath, now: () => now });
    const scores = await store.getScores();
    assert.equal(scores.size, 1);
    assert.equal(scores.get("valid"), 3);
  });

  it("serializes concurrent recordUse calls without lost updates", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "concurrent.json");
    const now = 1_700_000_000_000;

    const store = createFrecencyStore({ filePath, now: () => now });

    const sameIdOps = Array.from({ length: 20 }, () => store.recordUse("hot-key"));
    const distinctOps = Array.from({ length: 15 }, (_, idx) => store.recordUse(`item-${idx}`));

    await Promise.all([...sameIdOps, ...distinctOps]);
    await store.flush();

    assert.equal(await store.getScore("hot-key"), 20);

    const reloaded = createFrecencyStore({ filePath, now: () => now });
    assert.equal(await reloaded.getScore("hot-key"), 20);
    const scores = await reloaded.getScores();
    assert.equal(scores.size, 16);
    for (let i = 0; i < 15; i += 1) {
      assert.equal(scores.get(`item-${i}`), 1);
    }
  });

  it("evicts lowest-score entries when exceeding MAX_FRECENCY_ENTRIES (500)", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, "evict.json");
    const now = 1_700_000_000_000;

    // Seed 509 entries on disk: 10 very stale (3 half-lives old, count 1 => score 0.125)
    // and 499 fresh (count 2 => score 2.0)
    const initialEntries: Record<string, { count: number; lastUsedAt: number }> = {};
    for (let i = 0; i < 10; i += 1) {
      initialEntries[`stale-${i}`] = {
        count: 1,
        lastUsedAt: now - 3 * FRECENCY_HALF_LIFE_MS,
      };
    }
    for (let i = 0; i < 499; i += 1) {
      initialEntries[`fresh-${String(i).padStart(3, "0")}`] = {
        count: 2,
        lastUsedAt: now,
      };
    }

    await writeFile(
      filePath,
      JSON.stringify({ version: 1, entries: initialEntries }),
      "utf8",
    );

    const store = createFrecencyStore({ filePath, now: () => now });
    // Adding 1 new entry (score 1.0) brings total to 510 -> must evict the 10 stale entries
    await store.recordUse("brand-new", now);

    const persisted = JSON.parse(await readFile(filePath, "utf8")) as {
      entries: Record<string, { count: number; lastUsedAt: number }>;
    };
    const keys = Object.keys(persisted.entries);
    assert.equal(keys.length, MAX_FRECENCY_ENTRIES);
    assert.ok("brand-new" in persisted.entries);
    assert.ok("fresh-000" in persisted.entries);
    for (let i = 0; i < 10; i += 1) {
      assert.equal(`stale-${i}` in persisted.entries, false);
    }
  });
});

describe("toSnippetListItem", () => {
  it("maps RankableSnippet to SnippetListItem with a fresh keywords copy", () => {
    const snippet = makeSnippet({
      id: "review",
      title: "Code Review",
      keywords: ["pr", "diff"],
      body: "Review   this\nPR",
      scope: "project",
    });

    const item = toSnippetListItem(snippet);
    assert.deepEqual(item, {
      id: "review",
      title: "Code Review",
      keywords: ["pr", "diff"],
      body: "Review   this\nPR",
      scope: "project",
    });
    assert.notEqual(item.keywords, snippet.keywords);
    item.keywords.push("mutated");
    assert.deepEqual(snippet.keywords, ["pr", "diff"]);
  });
});

describe("rankSnippets", () => {
  it("ranks manual snippets before auto on empty query with proper tie-breakers", () => {
    const snippets: RankableSnippet[] = [
      makeSnippet({ id: "auto-old", title: "Auto Old", scope: "auto", mtimeMs: 1_000 }),
      makeSnippet({ id: "auto-new", title: "Auto New", scope: "auto", mtimeMs: 5_000 }),
      makeSnippet({ id: "auto-hot", title: "Auto Hot", scope: "auto", mtimeMs: 500 }),
      makeSnippet({ id: "global-b", title: "Beta", scope: "global" }),
      makeSnippet({ id: "project-a", title: "Alpha", scope: "project" }),
      makeSnippet({ id: "global-hot", title: "Zeta Hot", scope: "global" }),
      makeSnippet({ id: "project-c", title: "Charlie", scope: "project" }),
    ];

    const scores = new Map<string, number>([
      ["global-hot", 5],
      ["auto-hot", 99], // High frecency on auto still stays below manual tier
    ]);

    const ranked = rankSnippets(snippets, "   ", scores);
    assert.deepEqual(
      ranked.map((item) => item.id),
      [
        "global-hot", // manual, highest frecency (5)
        "project-a", // manual, score 0, project before global, title Alpha
        "project-c", // manual, score 0, project before global, title Charlie
        "global-b", // manual, score 0, global
        "auto-hot", // auto, highest frecency (99)
        "auto-new", // auto, score 0, newer mtimeMs (5000)
        "auto-old", // auto, score 0, older mtimeMs (1000)
      ],
    );
  });

  it("applies multi-token AND filtering across searchable fields", () => {
    const snippets: RankableSnippet[] = [
      makeSnippet({
        id: "git-rebase",
        title: "Interactive Rebase",
        keywords: ["squash", "history"],
        body: "git rebase -i main",
      }),
      makeSnippet({
        id: "git-status",
        title: "Status Check",
        keywords: ["diff"],
        body: "git status -sb",
      }),
    ];

    const ranked = rankSnippets(snippets, "git squash", new Map());
    assert.deepEqual(
      ranked.map((item) => item.id),
      ["git-rebase"],
    );

    const none = rankSnippets(snippets, "git nonexistent", new Map());
    assert.deepEqual(none, []);
  });

  it("prioritizes field weights: id prefix (4) > title/non-prefix id (3) > keywords (2) > body (1)", () => {
    const snippets: RankableSnippet[] = [
      makeSnippet({
        id: "zz-body",
        title: "Other",
        keywords: ["misc"],
        body: "Contains deploy command",
      }),
      makeSnippet({
        id: "zz-kw",
        title: "Other",
        keywords: ["deploy-helper"],
        body: "Something else",
      }),
      makeSnippet({
        id: "zz-title",
        title: "Fast Deploy Guide",
        keywords: [],
        body: "Something else",
      }),
      makeSnippet({
        id: "my-deploy-tool",
        title: "Unrelated",
        keywords: [],
        body: "Something else",
      }),
      makeSnippet({
        id: "deploy-prod",
        title: "Unrelated",
        keywords: [],
        body: "Something else",
      }),
    ];

    const ranked = rankSnippets(snippets, "deploy", new Map());
    assert.deepEqual(
      ranked.map((item) => item.id),
      [
        "deploy-prod", // weight 4 (id prefix)
        "zz-title", // weight 3 (title), title "Fast Deploy Guide" < "Unrelated"
        "my-deploy-tool", // weight 3 (non-prefix id), title "Unrelated"
        "zz-kw", // weight 2 (keywords)
        "zz-body", // weight 1 (body)
      ],
    );
  });

  it("normalizes untrimmed and mixed-case ids for frecency score lookup and matching", () => {
    const snippets: RankableSnippet[] = [
      makeSnippet({ id: "alpha", title: "Alpha", body: "shared needle" }),
      makeSnippet({ id: "  Beta-Hot  ", title: "Beta", body: "shared needle" }),
    ];

    const scores = new Map<string, number>([["beta-hot", 10]]);

    const emptyRanked = rankSnippets(snippets, "", scores);
    assert.deepEqual(
      emptyRanked.map((item) => item.id),
      ["  Beta-Hot  ", "alpha"],
    );

    const queryRanked = rankSnippets(snippets, "needle", scores);
    assert.deepEqual(
      queryRanked.map((item) => item.id),
      ["  Beta-Hot  ", "alpha"],
    );

    const prefixRanked = rankSnippets(snippets, "beta", scores);
    assert.deepEqual(
      prefixRanked.map((item) => item.id),
      ["  Beta-Hot  "],
    );
  });

  it("breaks ties by frecency, scope priority (project > global > auto), then title", () => {
    const snippets: RankableSnippet[] = [
      makeSnippet({ id: "s-auto", title: "Alpha", scope: "auto", body: "needle" }),
      makeSnippet({ id: "s-global-b", title: "Bravo", scope: "global", body: "needle" }),
      makeSnippet({ id: "s-global-a", title: "Alpha", scope: "global", body: "needle" }),
      makeSnippet({ id: "s-project", title: "Zulu", scope: "project", body: "needle" }),
      makeSnippet({ id: "s-hot", title: "Omega", scope: "auto", body: "needle" }),
    ];

    const scores = new Map<string, number>([["s-hot", 10]]);
    const ranked = rankSnippets(snippets, "needle", scores);

    assert.deepEqual(
      ranked.map((item) => item.id),
      ["s-hot", "s-project", "s-global-a", "s-global-b", "s-auto"],
    );
  });
});
