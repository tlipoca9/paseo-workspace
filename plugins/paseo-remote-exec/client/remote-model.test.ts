import assert from "node:assert/strict";
import test from "node:test";
import type { DashboardHostEntry, RemoteDashboardSnapshot, RemoteJobSnapshot } from "../shared/contracts.ts";
import {
  DEFAULT_JOBS_PANE_RATIO,
  MAX_SPLIT_RATIO,
  MIN_JOBS_PANE_PX,
  MIN_SPLIT_RATIO,
  clampJobsPaneHeight,
  clampSplitRatio,
  classifyLogLineTone,
  collectAgentComposerPills,
  computeCpuUsedPct,
  computeJobDurationMs,
  computeMemoryUsedPct,
  computeSplitRatioFromDelta,
  createLogSearchPattern,
  extractShortVersion,
  filterHosts,
  filterJobs,
  filterLogLines,
  formatCommandPreview,
  formatJobNameTag,
  formatPrettyJsonLines,
  formatToolchainChips,
  getSidebarBadge,
  normalizeLogText,
  prepareLogView,
  resolveCarriageReturns,
  shouldAllowCommandExpand,
  sortToolchains,
  splitLogHighlightSegments,
  summarizeFleet,
} from "./remote-model.ts";

function makeJob(overrides: Partial<RemoteJobSnapshot> = {}): RemoteJobSnapshot {
  return {
    jobId: "rjob_0001",
    hostName: "any59",
    sshTarget: "finofliu-any59.devcloud.woa.com",
    name: "make lint",
    command: "make lint",
    syncMode: "git-patch",
    repoKey: "abcd1234",
    repoName: "sandstorm",
    cwd: null,
    slotId: 0,
    status: "running",
    queuePosition: null,
    owner: { agentId: "ag_1", agentTitle: "Fix lint", workspaceId: "wks_1" },
    notifyOnCompletion: true,
    waitMode: "background",
    enqueuedAt: "2026-12-30T08:00:00.000Z",
    startedAt: "2026-12-30T08:00:05.000Z",
    finishedAt: null,
    exitCode: null,
    error: null,
    logBytes: 1024,
    logTruncated: false,
    logEvicted: false,
    ...overrides,
  };
}

function makeHost(overrides: Partial<DashboardHostEntry> = {}): DashboardHostEntry {
  return {
    name: "any59",
    sshTarget: "finofliu-any59.devcloud.woa.com",
    status: "online",
    probedAt: "2026-12-30T08:00:00.000Z",
    error: null,
    machine: {
      hostname: "finofliu-any59",
      platform: "linux",
      arch: "amd64",
      cpus: 32,
      memoryTotalBytes: 64_000_000_000,
      memoryFreeBytes: 60_000_000_000,
      loadAvg: [1.5, 1.2, 0.9],
      diskFreeBytes: 500_000_000_000,
    },
    toolchains: [],
    capacity: { maxConcurrency: 2, maxRepoConcurrency: 2, runningCount: 0, queuedCount: 0 },
    activeJobs: [],
    quarantinedResources: [],
    ...overrides,
  };
}

test("extractShortVersion and formatToolchainChips prioritize key build tools concisely", () => {
  assert.equal(extractShortVersion("go", "go version go1.25.7 linux/amd64"), "1.25.7");
  assert.equal(
    extractShortVersion(
      "golangci-lint",
      'golangci-lint has version 2.12.2 built with go1.25.7 from (unknown)',
    ),
    "2.12.2",
  );
  assert.equal(extractShortVersion("node", "v22.19.0"), "22.19.0");
  assert.equal(extractShortVersion("git", "git version 2.41.0"), "2.41.0");

  const res = formatToolchainChips(
    [
      { name: "make", version: "GNU Make 4.4.1", path: "/usr/bin/make" },
      { name: "git", version: "git version 2.41.0", path: "/usr/bin/git" },
      { name: "golangci-lint", version: "golangci-lint has version 2.12.2", path: "/root/go/bin/golangci-lint" },
      { name: "go", version: "go version go1.25.7 linux/amd64", path: "/data/toolchains/go/bin/go" },
      { name: "docker", version: "Docker version 29.7.0", path: "/usr/bin/docker" },
      { name: "gcc", version: "gcc 12.3.1", path: "/usr/bin/gcc" },
    ],
    4,
  );
  assert.deepEqual(
    res.visible.map((c) => `${c.name}:${c.shortVersion}`),
    ["go:1.25.7", "golangci-lint:2.12.2", "git:2.41.0", "docker:29.7.0"],
  );
  assert.equal(res.hiddenCount, 2);
});

test("summarizeFleet, getSidebarBadge, and filterHosts reflect live occupancy and quarantine priority", () => {
  const runningJob = makeJob({ jobId: "rjob_1", hostName: "any61", status: "running" });
  const queuedJob = makeJob({ jobId: "rjob_2", hostName: "any61", status: "queued", queuePosition: 1 });
  const snap: RemoteDashboardSnapshot = {
    updatedAt: "2026-12-30T08:01:00.000Z",
    runnerAvailable: true,
    settingsError: null,
    hosts: [
      makeHost({ name: "any59", status: "online" }),
      makeHost({
        name: "any61",
        status: "online",
        capacity: { maxConcurrency: 2, maxRepoConcurrency: 2, runningCount: 1, queuedCount: 1 },
        activeJobs: [
          {
            jobId: "rjob_1",
            name: "make lint",
            command: "make lint",
            syncMode: "git-patch",
            cwd: null,
            status: "running",
            queuePosition: null,
            repoName: "sandstorm",
            slotId: 0,
            owner: runningJob.owner,
            notifyOnCompletion: runningJob.notifyOnCompletion,
            waitMode: runningJob.waitMode,
            enqueuedAt: runningJob.enqueuedAt,
            startedAt: runningJob.startedAt,
          },
        ],
      }),
      makeHost({ name: "any64", status: "offline", machine: null, error: "Connection closed" }),
    ],
    activeJobs: [runningJob, queuedJob],
    historyJobs: [],
    quarantined: [],
  };

  const sum = summarizeFleet(snap);
  assert.equal(sum.totalHosts, 3);
  assert.equal(sum.onlineHosts, 2);
  assert.equal(sum.offlineHosts, 1);
  assert.equal(sum.occupiedHosts, 1);
  assert.equal(sum.runningJobs, 1);
  assert.equal(sum.queuedJobs, 1);
  assert.equal(sum.totalCpus, 64);
  assert.equal(sum.usedSlots, 1);
  assert.equal(sum.totalSlots, 6);

  // Active jobs produce accent sidebar badge
  assert.deepEqual(getSidebarBadge(snap), { count: 2, tone: "accent" });

  // Busy hosts sort before issue hosts, which sort before idle online hosts
  assert.deepEqual(
    filterHosts(snap.hosts, "all").map((h) => h.name),
    ["any61", "any64", "any59"],
  );
  assert.deepEqual(
    filterHosts(snap.hosts, "busy").map((h) => h.name),
    ["any61"],
  );
  assert.deepEqual(
    filterHosts(snap.hosts, "issues").map((h) => h.name),
    ["any64"],
  );

  // Quarantine upgrades badge tone to warning
  const qSnap: RemoteDashboardSnapshot = {
    ...snap,
    activeJobs: [],
    quarantined: [
      {
        hostName: "any59",
        resourceKey: "repo:abcd",
        slotId: 0,
        jobId: "rjob_old",
        remoteCacheDir: "@devcloud-auto",
        reason: "ssh_connection_lost",
        quarantinedAt: "2026-12-30T08:00:00.000Z",
      },
    ],
  };
  assert.deepEqual(getSidebarBadge(qSnap), { count: 1, tone: "warning" });
  assert.equal(getSidebarBadge({ ...qSnap, quarantined: [] }), null);
});

test("filterJobs, formatCommandPreview, computeJobDurationMs, and filterLogLines handle edge cases", () => {
  const j1 = makeJob({ jobId: "rjob_a", status: "running", command: "# comment\nkroos test ./...\necho done" });
  const j2 = makeJob({
    jobId: "rjob_b",
    hostName: "any62",
    status: "failed",
    command: "golangci-lint run",
    finishedAt: "2026-12-30T08:01:05.000Z",
    owner: { agentId: "ag_2", agentTitle: "Refactor auth", workspaceId: "wks_2" },
  });

  assert.deepEqual(formatCommandPreview(j1.command), { firstLine: "kroos test ./...", extraLines: 1 });
  assert.deepEqual(
    formatCommandPreview("set -euo pipefail\nset -x\ngolangci-lint run ./...\necho ok"),
    { firstLine: "golangci-lint run ./...", extraLines: 3 },
  );
  assert.deepEqual(formatCommandPreview("set -e"), { firstLine: "set -e", extraLines: 0 });
  assert.equal(formatJobNameTag("verify0", "set -e\ngo test ./..."), "verify0");
  assert.equal(formatJobNameTag("go test ./...", "go test ./... -v"), null);
  assert.equal(formatJobNameTag("   ", "go test ./..."), null);

  assert.equal(computeCpuUsedPct({ cpus: 32, cpuUsedCores: 8 }), 25);
  assert.equal(computeCpuUsedPct({ cpus: 32, cpuUsedCores: 44.75 }), 100);
  assert.equal(computeCpuUsedPct({ cpus: 32, cpuUsedCores: 0 }), 0);
  assert.equal(computeCpuUsedPct({ cpus: 32, cpuUsedCores: null }), null);
  assert.equal(computeCpuUsedPct({ cpus: 32 }), null);
  assert.equal(computeCpuUsedPct({ cpus: 0, cpuUsedCores: 2 }), null);
  assert.equal(computeCpuUsedPct(null), null);

  assert.equal(
    computeMemoryUsedPct({ memoryTotalBytes: 64_000_000_000, memoryFreeBytes: 48_000_000_000 }),
    25,
  );
  assert.equal(computeMemoryUsedPct(null), null);
  assert.equal(
    sortToolchains([
      { name: "docker", path: "/usr/bin/docker", version: "29" },
      { name: "kroos", path: "/root/go/bin/kroos", version: "kroos v0.0.0-20261216194951-6ab06d9d4b0d linux/amd64" },
      { name: "go", path: "/data/toolchains/go/bin/go", version: "go1.25.7" },
    ])[0]!.name,
    "go",
  );
  assert.equal(
    extractShortVersion("kroos", "kroos v0.0.0-20261216194951-6ab06d9d4b0d linux/amd64"),
    "6ab06d9",
  );
  assert.equal(
    extractShortVersion("kroos", "kroos v2.0.0-20261216194951-6ab06d9d4b0d linux/amd64"),
    "6ab06d9",
  );
  assert.equal(
    extractShortVersion("kroos", "kroos v1.2.4-0.20261216194951-6ab06d9d4b0d linux/amd64"),
    "6ab06d9",
  );
  assert.equal(
    extractShortVersion("kroos", "kroos v1.2.4-rc.1.0.20261216194951-6ab06d9d4b0d linux/amd64"),
    "6ab06d9",
  );
  // Non-pseudo-versions (missing .0. or non-X.0.0 base without 0.) must NOT be misclassified as pseudo-versions
  assert.notEqual(
    extractShortVersion("tool", "v1.2.3-nightly.20261216194951-6ab06d9d4b0d"),
    "6ab06d9",
  );
  assert.notEqual(
    extractShortVersion("tool", "v1.2.3-20261216194951-6ab06d9d4b0d"),
    "6ab06d9",
  );
  assert.equal(extractShortVersion("task", "Task version: v3.45.5 (h1:abc)"), "3.45.5");
  assert.equal(extractShortVersion("rossi", "git.woa.com/finofliu/rossi v0.8.1"), "0.8.1");
  assert.equal(extractShortVersion("rossi", "git.woa.com/finofliu/rossi rev-beeffac"), "beeffac");
  assert.deepEqual(
    sortToolchains([
      { name: "git", path: "/usr/bin/git", version: "2.41.0" },
      { name: "rossi", path: "/root/go/bin/rossi", version: "git.woa.com/finofliu/rossi v0.8.1" },
      { name: "kroos", path: "/root/go/bin/kroos", version: "v0.0.0-20261216194951-6ab06d9d4b0d" },
    ]).map((t) => t.name),
    ["kroos", "rossi", "git"],
  );

  assert.equal(clampSplitRatio(Number.NaN), DEFAULT_JOBS_PANE_RATIO);
  assert.equal(clampSplitRatio(0.05), MIN_SPLIT_RATIO);
  assert.equal(clampSplitRatio(0.95), MAX_SPLIT_RATIO);
  assert.equal(clampJobsPaneHeight(50, 900), MIN_JOBS_PANE_PX);
  assert.equal(clampJobsPaneHeight(850, 900), 900 - 180 - 12);
  assert.equal(computeSplitRatioFromDelta(300, 150, 1000), 0.45);
  assert.equal(computeSplitRatioFromDelta(300, -500, 1000), MIN_SPLIT_RATIO);
  assert.equal(computeJobDurationMs(j2, Date.parse("2026-12-30T09:00:00.000Z")), 60_000);
  assert.equal(computeJobDurationMs(j1, Date.parse("2026-12-30T08:00:20.000Z")), 15_000);

  assert.equal(filterJobs([j1], [j2], "active", "").length, 1);
  assert.equal(filterJobs([j1], [j2], "failed", "").length, 1);
  assert.equal(filterJobs([j1], [j2], "all", "refactor").length, 1);
  assert.equal(filterJobs([j1], [j2], "all", "any62").length, 1);

  const logs = filterLogLines("\x1b[32mPASS\x1b[0m pkg/a\n\x1b[31mFAIL\x1b[0m pkg/b\n", "fail");
  assert.equal(logs.totalLines, 2);
  assert.deepEqual(logs.lines, [{ num: 2, text: "FAIL pkg/b" }]);
});

test("collectAgentComposerPills groups active jobs per agent/workspace and distinguishes wake-up waiting", () => {
  const waiting1 = makeJob({
    jobId: "rjob_aaa111",
    hostName: "any64",
    name: "pure Gate 1/2/4",
    status: "running",
    notifyOnCompletion: true,
    waitMode: "background",
    owner: { agentId: "ag_wait", agentTitle: "MR #2097", workspaceId: "wks_1" },
  });
  const waiting2 = makeJob({
    jobId: "rjob_bbb222",
    hostName: "any61",
    name: "rossi Gate 1/2/4",
    status: "running",
    notifyOnCompletion: true,
    waitMode: "background",
    owner: { agentId: "ag_wait", agentTitle: "MR #2097", workspaceId: "wks_1" },
  });
  const silentOnly = makeJob({
    jobId: "rjob_ccc333",
    hostName: "any67",
    name: "svcE",
    status: "running",
    notifyOnCompletion: false,
    waitMode: "background",
    owner: { agentId: "ag_silent", agentTitle: "Codex", workspaceId: "wks_1" },
  });
  const finished = makeJob({
    jobId: "rjob_done",
    hostName: "any59",
    status: "succeeded",
    owner: { agentId: "ag_wait", agentTitle: "MR #2097", workspaceId: "wks_1" },
  });
  const noWorkspace = makeJob({
    jobId: "rjob_nowks",
    hostName: "any59",
    status: "running",
    owner: { agentId: "ag_orphan", agentTitle: null, workspaceId: null },
  });

  const pills = collectAgentComposerPills([waiting1, waiting2, silentOnly, finished, noWorkspace]);
  assert.equal(pills.size, 2);

  const waitPill = pills.get("wks_1:ag_wait");
  assert.ok(waitPill);
  assert.equal(waitPill.label, "等待 2 个远端任务 · any64, any61");
  assert.equal(waitPill.waitingNotifyCount, 2);
  assert.equal(waitPill.jobs.length, 2);
  for (const job of waitPill.jobs) {
    const menuId = `job-${job.jobId.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
    assert.match(menuId, /^[a-z][a-z0-9-]*$/);
  }

  const silentPill = pills.get("wks_1:ag_silent");
  assert.ok(silentPill);
  assert.equal(silentPill.label, "远端任务运行中 · any67");
  assert.equal(silentPill.waitingNotifyCount, 0);
});

test("prepareLogView normalizes ANSI/CR, suppresses phantom blank logs, pretty-prints kroos JSON, and highlights matches", () => {
  // 1. ANSI + \r progress overwrite handling
  assert.equal(resolveCarriageReturns("downloading 10%\rdownloading 50%\rdownloading 100%"), "downloading 100%");
  assert.equal(resolveCarriageReturns("done\r\nnext\r"), "done\nnext");
  assert.equal(
    normalizeLogText("\x1b]0;title\x07\x1b[32m10%\x1b[0m\r\x1b[32m100%\x1b[0m\n"),
    "100%\n",
  );

  // 2. Phantom leading newlines (legacy 3 B `\n\n\n` output) treated as empty at offset 0 when NOT truncated
  const blankView = prepareLogView({
    raw: "\n\n\n",
    offset: 0,
    truncated: false,
    query: "",
    prettyJsonPref: "auto",
  });
  assert.equal(blankView.isEmpty, true);
  assert.equal(blankView.lines.length, 0);
  assert.equal(blankView.copyText, "");

  // Whitespace-only HEAD window on a TRUNCATED log must NOT be treated as empty (preserves truncation banner)
  const blankTruncatedHead = prepareLogView({
    raw: " ".repeat(1024),
    offset: 0,
    truncated: true,
    query: "",
    prettyJsonPref: "auto",
  });
  assert.equal(blankTruncatedHead.isEmpty, false);
  assert.equal(blankTruncatedHead.totalLines, 1);

  // Empty raw at non-zero offset is also safely empty
  const emptyMidView = prepareLogView({
    raw: "",
    offset: 4096,
    query: "",
    prettyJsonPref: "auto",
  });
  assert.equal(emptyMidView.isEmpty, true);
  assert.equal(emptyMidView.lines.length, 0);

  // 3. Real kroos --format agent single-line JSON + trailing make failure line
  const kroosRaw =
    '\n\n\n{"command":"test","exit_code":1,"ok":false,"summary":"1 failed","diagnostics":[{"kind":"test_failure","test":"TestVirtualIP"}]}\nmake: *** [Makefile:475: test] Error 1\n\n';
  const prettyView = prepareLogView({
    raw: kroosRaw,
    offset: 0,
    query: "",
    prettyJsonPref: "auto",
  });
  assert.equal(prettyView.isEmpty, false);
  assert.equal(prettyView.canPrettyJson, true);
  assert.equal(prettyView.isPrettyJson, true);
  assert.equal(prettyView.lines[0]?.text, "{");
  assert.equal(prettyView.lines[prettyView.lines.length - 1]?.text, "make: *** [Makefile:475: test] Error 1");
  assert.equal(prettyView.lines[prettyView.lines.length - 1]?.tone, "error");
  assert.ok(prettyView.lines.some((l) => l.text.includes('"ok": false') && l.tone === "error"));

  // Switching to raw disables formatting without losing ability to toggle back
  const rawView = prepareLogView({
    raw: kroosRaw,
    offset: 0,
    query: "",
    prettyJsonPref: "raw",
  });
  assert.equal(rawView.canPrettyJson, true);
  assert.equal(rawView.isPrettyJson, false);
  assert.ok(rawView.lines.some((l) => l.text.startsWith('{"command":"test"')));

  // Filtering on pretty-printed JSON isolates only matching fields with highlight segments
  const filteredPretty = prepareLogView({
    raw: kroosRaw,
    offset: 0,
    query: "virtualip",
    prettyJsonPref: "auto",
  });
  assert.equal(filteredPretty.hasFilter, true);
  assert.equal(filteredPretty.matchedLines, 1);
  assert.ok(filteredPretty.lines[0]?.text.includes("TestVirtualIP"));
  const segs = splitLogHighlightSegments(filteredPretty.lines[0]!.text, filteredPretty.pattern);
  assert.deepEqual(
    segs.filter((s) => s.match).map((s) => s.text),
    ["VirtualIP"],
  );

  // Lossless JSON pretty-printing preserves 64-bit integers, huge exponents, duplicate keys, and compact empty containers
  const lossless = formatPrettyJsonLines(
    '{"id":9007199254740993,"huge":1e400,"dup":1,"dup":2,"empty":{},"arr":[]}',
  );
  assert.equal(lossless.canPrettyJson, true);
  assert.ok(lossless.formatted.includes('"id": 9007199254740993'));
  assert.ok(lossless.formatted.includes('"huge": 1e400'));
  assert.ok(lossless.formatted.includes('"dup": 1,'));
  assert.ok(lossless.formatted.includes('"dup": 2,'));
  assert.ok(lossless.formatted.includes('"empty": {},'));
  assert.ok(lossless.formatted.includes('"arr": []'));

  // Deeply nested pathological JSON stays bounded within output char cap
  const deepJson = `${"[".repeat(1200)}1${"]".repeat(1200)}`;
  assert.equal(formatPrettyJsonLines(deepJson).canPrettyJson, false);

  // Oversized >128KB compact JSON safely bypasses pretty formatting
  const hugeJson = `{"pad":"${"x".repeat(140_000)}"}`;
  assert.equal(formatPrettyJsonLines(hugeJson).canPrettyJson, false);

  // Search highlight caps marks per line and escapes regex metacharacters
  const pat = createLogSearchPattern("a.b[0]");
  const escapedSegs = splitLogHighlightSegments("x aXb0 y a.b[0] z", pat);
  assert.deepEqual(
    escapedSegs.filter((s) => s.match).map((s) => s.text),
    ["a.b[0]"],
  );
  const capped = splitLogHighlightSegments("a".repeat(100), createLogSearchPattern("a"), 5);
  assert.equal(capped.filter((s) => s.match).length, 5);
  assert.equal(capped.map((s) => s.text).join(""), "a".repeat(100));

  // Line severity classification & command expand threshold
  assert.equal(classifyLogLineTone("--- FAIL: TestFoo (0.01s)"), "error");
  assert.equal(classifyLogLineTone("level=warning msg=\"skip\""), "warn");
  assert.equal(classifyLogLineTone("ok  \tpkg/foo\t0.02s"), null);
  assert.equal(shouldAllowCommandExpand("make lint"), false);
  assert.equal(shouldAllowCommandExpand("set -e\nmake lint"), true);
  assert.equal(shouldAllowCommandExpand(`kroos test ${"./pkg/".repeat(20)}`), true);
});
