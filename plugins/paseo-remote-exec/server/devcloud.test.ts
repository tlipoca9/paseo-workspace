import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEVCLOUD_AUTO_REMOTE_CACHE_DIR,
  DEVCLOUD_DEFAULT_PORT,
  isDevCloudHost,
  isDevCloudTarget,
  remoteExecSettingsSchema,
} from "../shared/contracts.ts";
import {
  formatDevCloudProbeError,
  isDirectDevCloudAddress,
  parseDevCloudSshConfigText,
  resolveDevCloudLocalConfig,
} from "./devcloud.ts";
import { buildOpenSshArgs } from "./ssh-transport.ts";

test("DevCloud target/preset detection and schema validation", () => {
  assert.equal(isDevCloudTarget("finofliu-any59.devcloud.woa.com"), true);
  assert.equal(isDevCloudTarget("root@21.6.10.20.devcloud.woa.com"), true);
  assert.equal(isDevCloudTarget(".devcloud.woa.com"), false);
  assert.equal(isDevCloudTarget("dev.example.com"), false);

  assert.equal(isDevCloudHost({ sshTarget: "finofliu-any59.devcloud.woa.com" }), true);
  assert.equal(isDevCloudHost({ sshTarget: "finofliu-any59.devcloud.woa.com", preset: "ssh" }), false);
  assert.equal(isDevCloudHost({ sshTarget: "21.6.10.20", preset: "devcloud" }), true);
  assert.equal(isDevCloudHost({ sshTarget: "21.6.10.20" }), false);

  assert.equal(isDirectDevCloudAddress("finofliu-any59.devcloud.woa.com"), true);
  assert.equal(isDirectDevCloudAddress("21.6.10.20"), true);
  assert.equal(isDirectDevCloudAddress("root@21.6.10.20"), true);
  assert.equal(isDirectDevCloudAddress("dev"), false);

  const ok = remoteExecSettingsSchema.safeParse({
    hosts: [
      { name: "any59", sshTarget: "finofliu-any59.devcloud.woa.com" },
      { name: "any-ip", sshTarget: "21.6.10.20", preset: "devcloud", user: "alice" },
    ],
  });
  assert.equal(ok.success, true);

  // Reject conflicting host.user + user@sshTarget
  const conflict = remoteExecSettingsSchema.safeParse({
    hosts: [{ name: "bad", sshTarget: "root@21.6.10.20", user: "alice" }],
  });
  assert.equal(conflict.success, false);

  // Reject unsafe user
  const badUser = remoteExecSettingsSchema.safeParse({
    hosts: [{ name: "bad", sshTarget: "21.6.10.20", user: "-oProxyCommand=x" }],
  });
  assert.equal(badUser.success, false);
});

test("parseDevCloudSshConfigText and resolveDevCloudLocalConfig handle iOA devcloud_config and codev_* key rotation", async () => {
  const parsed = parseDevCloudSshConfigText(`
# comment
Host other.example.com
    User nobody
    IdentityFile ~/.ssh/id_other

Host *.devcloud.woa.com !blocked.devcloud.woa.com
    User root
    IdentityFile ~/.ssh/codev_sk-abc123
    StrictHostKeyChecking no
    UserKnownHostsFile /dev/null
`);
  assert.deepEqual(parsed, { user: "root", identityFile: "~/.ssh/codev_sk-abc123" });

  const home = await mkdtemp(path.join(os.tmpdir(), "paseo-re-dc-"));
  const sshDir = path.join(home, ".ssh");
  await mkdir(sshDir, { recursive: true });
  try {
    const key1 = path.join(sshDir, "codev_sk-111");
    const key2 = path.join(sshDir, "codev_sk-222");
    const key2Pub = path.join(sshDir, "codev_sk-222.pub");
    await writeFile(key1, "dummy-key-1\n");
    await writeFile(key2, "dummy-key-2\n");
    await writeFile(key2Pub, "dummy-pub-2\n");
    await chmod(key1, 0o600);
    await chmod(key2, 0o600);
    await utimes(key1, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await utimes(key2, new Date(Date.now() - 1_000), new Date(Date.now() - 1_000));

    // 1. Uses devcloud_config IdentityFile when file exists
    await writeFile(
      path.join(sshDir, "devcloud_config"),
      "Host *.devcloud.woa.com\n  User root\n  IdentityFile ~/.ssh/codev_sk-111\n",
    );
    const r1 = resolveDevCloudLocalConfig({ sshDir, homeDir: home });
    assert.deepEqual(r1, { user: "root", identityFile: key1 });

    // 2. Falls back to newest codev_* private key (ignoring .pub) when devcloud_config key is stale/missing
    await writeFile(
      path.join(sshDir, "devcloud_config"),
      "Host *.devcloud.woa.com\n  User root\n  IdentityFile ~/.ssh/codev_sk-deleted\n",
    );
    const r2 = resolveDevCloudLocalConfig({ sshDir, homeDir: home });
    assert.deepEqual(r2, { user: "root", identityFile: key2 });

    // 3. Works when devcloud_config does not exist at all
    await rm(path.join(sshDir, "devcloud_config"));
    const r3 = resolveDevCloudLocalConfig({ sshDir, homeDir: home });
    assert.deepEqual(r3, { user: null, identityFile: key2 });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("buildOpenSshArgs applies DevCloud defaults safely without breaking custom SSH aliases or non-forwarding guards", () => {
  // 1. Auto-detected *.devcloud.woa.com host gets port 36000, root user, dynamic codev key, hostkey + LogLevel=ERROR
  const dcArgs = buildOpenSshArgs(
    {
      name: "any59",
      sshTarget: "finofliu-any59.devcloud.woa.com",
      forwardAgent: false,
    },
    { devcloudLocalConfig: { user: "root", identityFile: "/tmp/codev_sk-test" } },
  );
  assert.equal(dcArgs[dcArgs.indexOf("-p") + 1], String(DEVCLOUD_DEFAULT_PORT));
  assert.equal(dcArgs[dcArgs.indexOf("-l") + 1], "root");
  assert.equal(dcArgs[dcArgs.indexOf("-i") + 1], "/tmp/codev_sk-test");
  assert.equal(dcArgs.includes("StrictHostKeyChecking=no"), true);
  assert.equal(dcArgs.includes("UserKnownHostsFile=/dev/null"), true);
  assert.equal(dcArgs.includes("LogLevel=ERROR"), true);
  assert.equal(dcArgs.includes("ClearAllForwardings=yes"), true);
  assert.equal(dcArgs.includes("ControlMaster=no"), true);

  // 2. Raw IP with preset="devcloud" and explicit WXG real-name user honors host.user
  const rawIpArgs = buildOpenSshArgs(
    {
      name: "wxg-dev",
      sshTarget: "21.6.10.20",
      preset: "devcloud",
      user: "alice",
      forwardAgent: false,
    },
    { devcloudLocalConfig: { user: "root", identityFile: "/tmp/codev_sk-test" } },
  );
  assert.equal(rawIpArgs[rawIpArgs.indexOf("-p") + 1], "36000");
  assert.equal(rawIpArgs[rawIpArgs.indexOf("-l") + 1], "alice");
  assert.equal(rawIpArgs[rawIpArgs.indexOf("-i") + 1], "/tmp/codev_sk-test");

  // 3. Custom ~/.ssh/config alias with preset="devcloud" does NOT inject -l root or -i codev_* (preserves alias keys/user)
  const aliasArgs = buildOpenSshArgs(
    {
      name: "my-alias",
      sshTarget: "dev",
      preset: "devcloud",
      forwardAgent: false,
    },
    { devcloudLocalConfig: { user: "root", identityFile: "/tmp/codev_sk-test" } },
  );
  assert.equal(aliasArgs[aliasArgs.indexOf("-p") + 1], "36000");
  assert.equal(aliasArgs.includes("-l"), false);
  assert.equal(aliasArgs.includes("-i"), false);

  // 4. Explicit preset="ssh" opts out of DevCloud hostkey relaxation & auto-port
  const optOutArgs = buildOpenSshArgs({
    name: "strict-dc",
    sshTarget: "finofliu-any59.devcloud.woa.com",
    preset: "ssh",
    forwardAgent: false,
  });
  assert.equal(optOutArgs.includes("StrictHostKeyChecking=no"), false);
  assert.equal(optOutArgs.includes("-p"), false);

  // 5. DevCloud probe error hints preserve original error text and only apply to DevCloud hosts
  const authHint = formatDevCloudProbeError(
    { name: "any59", sshTarget: "finofliu-any59.devcloud.woa.com", forwardAgent: false },
    "auth_failed",
    "Permission denied",
  );
  assert.match(authHint, /Permission denied/);
  assert.match(authHint, /DevCloud hint/);
  assert.match(authHint, /codev_\*/);

  const offlineHint = formatDevCloudProbeError(
    { name: "any59", sshTarget: "finofliu-any59.devcloud.woa.com", forwardAgent: false },
    "timeout",
    "SSH probe timed out",
  );
  assert.match(offlineHint, /hibernated/i);

  const plainErr = formatDevCloudProbeError(
    { name: "plain", sshTarget: "dev-box", forwardAgent: false },
    "auth_failed",
    "Permission denied",
  );
  assert.equal(plainErr, "Permission denied");
  assert.equal(DEVCLOUD_AUTO_REMOTE_CACHE_DIR, "@devcloud-auto");
});

test("_paseo_re_resolve_root resolves @devcloud-auto deterministically and preserves explicit paths", async () => {
  const { spawnSync } = await import("node:child_process");
  const { REMOTE_LIB_SCRIPT } = await import("./remote-scripts.ts");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-re-lib-"));
  try {
    const libPath = path.join(tmp, "lib.sh");
    await writeFile(libPath, REMOTE_LIB_SCRIPT, { mode: 0o600 });
    const fakeHome = path.join(tmp, "home");
    await mkdir(fakeHome, { recursive: true });

    const res = spawnSync(
      "/bin/sh",
      [
        "-c",
        `. "$1"; printf 'AUTO=%s\\nEXP=%s\\nABS=%s\\n' "$(_paseo_re_resolve_root '@devcloud-auto')" "$(_paseo_re_resolve_root '~/.cache/custom')" "$(_paseo_re_resolve_root '/var/tmp/re')"`,
        "_",
        libPath,
      ],
      { env: { ...process.env, HOME: fakeHome }, encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    // On macOS /data does not exist -> falls back to realpath(HOME)/.cache/paseo-remote-exec
    assert.match(res.stdout, /AUTO=.*\/home\/\.cache\/paseo-remote-exec/);
    assert.match(res.stdout, new RegExp(`EXP=${fakeHome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.cache/custom`));
    assert.match(res.stdout, /ABS=\/var\/tmp\/re/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("parseProbeLines parses container CPU_USED cleanly and launcher scales GOMAXPROCS/CARGO_BUILD_JOBS without clobbering explicit env", async () => {
  const { spawnSync } = await import("node:child_process");
  const {
    parseProbeLines,
    REMOTE_CMD_LAUNCHER_SCRIPT,
    REMOTE_LIB_SCRIPT,
    REMOTE_PROBE_SCRIPT,
  } = await import("./remote-scripts.ts");

  // 1. POSIX sh -n syntax checks for updated scripts
  for (const [label, script] of [
    ["REMOTE_LIB_SCRIPT", REMOTE_LIB_SCRIPT],
    ["REMOTE_PROBE_SCRIPT", REMOTE_PROBE_SCRIPT],
    ["REMOTE_CMD_LAUNCHER_SCRIPT", REMOTE_CMD_LAUNCHER_SCRIPT],
  ] as const) {
    const chk = spawnSync("/bin/sh", ["-n"], { input: script, encoding: "utf8" });
    assert.equal(chk.status, 0, `${label} failed sh -n: ${chk.stderr}`);
  }

  // 2. parseProbeLines handles CPU_USED valid/zero/missing/invalid
  const withCpu = parseProbeLines(
    [
      "HOSTNAME=devcloud-63",
      "PLATFORM=linux",
      "ARCH=x86_64",
      "CPUS=32",
      "CPU_USED=2.678",
      "MEM_TOTAL=64000000000",
      "MEM_FREE=48000000000",
      "LOAD_AVG=50.30 49.28 41.84",
    ],
    "2026-12-31T00:00:00.000Z",
  );
  assert.ok(withCpu?.machine);
  assert.equal(withCpu.machine.cpus, 32);
  assert.equal(withCpu.machine.cpuUsedCores, 2.68);

  const withoutCpu = parseProbeLines(
    ["HOSTNAME=bare", "PLATFORM=darwin", "ARCH=arm64", "CPUS=10", "CPU_USED=not-a-number"],
    "2026-12-31T00:00:00.000Z",
  );
  assert.ok(withoutCpu?.machine);
  assert.equal(withoutCpu.machine.cpuUsedCores, null);

  // 3. Real REMOTE_CMD_LAUNCHER_SCRIPT execution scales budget by m_cpu_divisor and respects explicit env
  const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-re-cpu-budget-"));
  try {
    const workDir = path.join(tmp, "work");
    const rootDir = path.join(tmp, "root");
    await mkdir(workDir, { recursive: true });
    await mkdir(rootDir, { recursive: true });

    const runLauncher = async (
      divisor: string,
      envEntries: Array<[string, string]> = [],
    ): Promise<{ gomax: string; cargo: string }> => {
      const jobDir = await mkdtemp(path.join(tmp, "job-"));
      await writeFile(path.join(jobDir, "lib.sh"), REMOTE_LIB_SCRIPT, { mode: 0o600 });
      await writeFile(path.join(jobDir, "cmd_launcher.sh"), REMOTE_CMD_LAUNCHER_SCRIPT, { mode: 0o700 });
      await writeFile(path.join(jobDir, "m_canon_root"), rootDir);
      await writeFile(path.join(jobDir, "work_dir"), workDir);
      await writeFile(path.join(jobDir, "p_count"), "0");
      await writeFile(path.join(jobDir, "m_cpu_divisor"), divisor);
      await writeFile(path.join(jobDir, "e_count"), String(envEntries.length));
      for (let i = 0; i < envEntries.length; i++) {
        const idx = String(i).padStart(3, "0");
        await writeFile(path.join(jobDir, `e_${idx}_k`), envEntries[i]![0]);
        await writeFile(path.join(jobDir, `e_${idx}_v`), envEntries[i]![1]);
      }
      await writeFile(
        path.join(jobDir, "cmd.sh"),
        'printf "GOMAX=%s\\nCARGO=%s\\nKROOS_CACHE=%s\\n" "${GOMAXPROCS-__UNSET__}" "${CARGO_BUILD_JOBS-__UNSET__}" "${KROOS_CACHE_DIR-__UNSET__}"\n',
        { mode: 0o600 },
      );

      const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
      delete cleanEnv.GOMAXPROCS;
      delete cleanEnv.CARGO_BUILD_JOBS;
      delete cleanEnv.KROOS_CACHE_DIR;
      const res = spawnSync("/bin/sh", [path.join(jobDir, "cmd_launcher.sh"), jobDir], {
        env: cleanEnv,
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      const gomax = /GOMAX=(.*)/.exec(res.stdout)?.[1] ?? "";
      const cargo = /CARGO=(.*)/.exec(res.stdout)?.[1] ?? "";
      const kroosCache = /KROOS_CACHE=(.*)/.exec(res.stdout)?.[1] ?? "";
      assert.equal(kroosCache, path.join(rootDir, "cache", "kroos"));
      return { gomax, cargo };
    };

    const solo = await runLauncher("1");
    const soloN = Number(solo.gomax);
    assert.ok(Number.isInteger(soloN) && soloN >= 1, `expected positive GOMAXPROCS, got ${solo.gomax}`);
    assert.equal(solo.cargo, solo.gomax);

    const split2 = await runLauncher("2");
    assert.equal(Number(split2.gomax), Math.max(1, Math.ceil(soloN / 2)));
    assert.equal(split2.cargo, split2.gomax);

    const split4 = await runLauncher("4");
    assert.equal(Number(split4.gomax), Math.max(1, Math.ceil(soloN / 4)));

    // Explicit env overrides only the specified variable (including empty string opt-out)
    const explicit = await runLauncher("2", [["GOMAXPROCS", "3"]]);
    assert.equal(explicit.gomax, "3");
    assert.equal(explicit.cargo, split2.cargo);

    const optOut = await runLauncher("2", [["GOMAXPROCS", ""]]);
    assert.equal(optOut.gomax, "");
    assert.equal(optOut.cargo, split2.cargo);

    // Launcher internal variables must live in _PASEO_RE_* and never clobber legal user env vars
    const collisionDir = await mkdtemp(path.join(tmp, "job-env-collision-"));
    await writeFile(path.join(collisionDir, "lib.sh"), REMOTE_LIB_SCRIPT, { mode: 0o600 });
    await writeFile(path.join(collisionDir, "cmd_launcher.sh"), REMOTE_CMD_LAUNCHER_SCRIPT, { mode: 0o700 });
    await writeFile(path.join(collisionDir, "m_canon_root"), rootDir);
    await writeFile(path.join(collisionDir, "work_dir"), workDir);
    await writeFile(path.join(collisionDir, "p_count"), "0");
    await writeFile(path.join(collisionDir, "m_cpu_divisor"), "2");
    const collisionEnvs: Array<[string, string]> = [
      ["_cpu_div", "mine"],
      ["_eff_cpus", "also-mine"],
      ["_cpu_budget", "manual"],
      ["_ei", "keep-ei"],
      ["_k", "keep-k"],
    ];
    await writeFile(path.join(collisionDir, "e_count"), String(collisionEnvs.length));
    for (let i = 0; i < collisionEnvs.length; i++) {
      const idx = String(i).padStart(3, "0");
      await writeFile(path.join(collisionDir, `e_${idx}_k`), collisionEnvs[i]![0]);
      await writeFile(path.join(collisionDir, `e_${idx}_v`), collisionEnvs[i]![1]);
    }
    await writeFile(
      path.join(collisionDir, "cmd.sh"),
      'printf "%s|%s|%s|%s|%s\\n" "$_cpu_div" "$_eff_cpus" "$_cpu_budget" "$_ei" "$_k"\n',
      { mode: 0o600 },
    );
    const cleanEnv2: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv2.GOMAXPROCS;
    delete cleanEnv2.CARGO_BUILD_JOBS;
    const colRes = spawnSync("/bin/sh", [path.join(collisionDir, "cmd_launcher.sh"), collisionDir], {
      env: cleanEnv2,
      encoding: "utf8",
    });
    assert.equal(colRes.status, 0, colRes.stderr);
    assert.equal(colRes.stdout.trim(), "mine|also-mine|manual|keep-ei|keep-k");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("cgroup v1 separate/combined and v2 root/nested resolution, locale-safe CPU sampling, and fail-closed uptime reads", async () => {
  const { spawnSync } = await import("node:child_process");
  const { REMOTE_LIB_SCRIPT } = await import("./remote-scripts.ts");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "paseo-re-cgroup-"));
  try {
    const libPath = path.join(tmp, "lib.sh");
    await writeFile(libPath, REMOTE_LIB_SCRIPT, { mode: 0o600 });

    const fakeBin = path.join(tmp, "bin");
    await mkdir(fakeBin, { recursive: true });
    // Deterministic 16-core fake nproc so tests are independent of host core count
    await writeFile(path.join(fakeBin, "nproc"), "#!/bin/sh\necho 16\n", { mode: 0o755 });

    const runHelpers = (
      cgRoot: string,
      procCg: string,
      extraEnv: NodeJS.ProcessEnv = {},
    ): { cpus: string; cpuQuota: string; mem: string } => {
      const res = spawnSync(
        "/bin/sh",
        [
          "-c",
          `. "$1"; printf 'CPUS=%s\\nQUOTA=%s\\nMEM=%s\\n' "$(_paseo_re_effective_cpus "$2" "$3")" "$(_paseo_re_cgroup_cpu_quota "$2" "$3")" "$(_paseo_re_cgroup_mem "$2" "$3")"`,
          "_",
          libPath,
          cgRoot,
          procCg,
        ],
        {
          env: {
            ...process.env,
            PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            ...extraEnv,
          },
          encoding: "utf8",
        },
      );
      assert.equal(res.status, 0, res.stderr);
      return {
        cpus: /CPUS=(.*)/.exec(res.stdout)?.[1] ?? "",
        cpuQuota: /QUOTA=(.*)/.exec(res.stdout)?.[1] ?? "",
        mem: /MEM=(.*)/.exec(res.stdout)?.[1] ?? "",
      };
    };

    // Layout 1: cgroup v1 separate cpu/ and cpuacct/
    const v1Sep = path.join(tmp, "v1-sep");
    await mkdir(path.join(v1Sep, "cpu"), { recursive: true });
    await mkdir(path.join(v1Sep, "cpuacct"), { recursive: true });
    await mkdir(path.join(v1Sep, "memory"), { recursive: true });
    await writeFile(path.join(v1Sep, "cpu/cpu.cfs_quota_us"), "200000\n");
    await writeFile(path.join(v1Sep, "cpu/cpu.cfs_period_us"), "100000\n");
    await writeFile(path.join(v1Sep, "cpuacct/cpuacct.usage"), "1000000000\n");
    await writeFile(path.join(v1Sep, "memory/memory.limit_in_bytes"), "4294967296\n");
    await writeFile(path.join(v1Sep, "memory/memory.usage_in_bytes"), "2147483648\n");
    await writeFile(path.join(v1Sep, "memory/memory.stat"), "total_inactive_file 536870912\n");
    const v1SepProc = path.join(tmp, "proc-v1-sep");
    await writeFile(v1SepProc, "2:cpu:/\n3:cpuacct:/\n4:memory:/\n");
    const r1 = runHelpers(v1Sep, v1SepProc);
    assert.equal(r1.cpus, "2");
    assert.equal(r1.cpuQuota, `v1\t2\t${path.join(v1Sep, "cpuacct/cpuacct.usage")}`);
    // 4 GiB limit, 2 GiB usage - 0.5 GiB inactive_file = 1.5 GiB working set -> 2.5 GiB free
    assert.equal(r1.mem, `${4294967296}\t${4294967296 - (2147483648 - 536870912)}`);

    // Layout 1b: v1 separate hierarchies with distinct cpu vs cpuacct paths (must read own cpuacct/account/B, NEVER cpuacct/jobs/A!)
    const v1Indep = path.join(tmp, "v1-indep");
    await mkdir(path.join(v1Indep, "cpu/jobs/A"), { recursive: true });
    await mkdir(path.join(v1Indep, "cpuacct/jobs/A"), { recursive: true });
    await mkdir(path.join(v1Indep, "cpuacct/account/B"), { recursive: true });
    await writeFile(path.join(v1Indep, "cpu/jobs/A/cpu.cfs_quota_us"), "200000\n");
    await writeFile(path.join(v1Indep, "cpu/jobs/A/cpu.cfs_period_us"), "100000\n");
    await writeFile(path.join(v1Indep, "cpuacct/jobs/A/cpuacct.usage"), "999999999999\n");
    await writeFile(path.join(v1Indep, "cpuacct/account/B/cpuacct.usage"), "1000000000\n");
    const v1IndepProc = path.join(tmp, "proc-v1-indep");
    await writeFile(v1IndepProc, "2:cpu:/jobs/A\n3:cpuacct:/account/B\n");
    const r1b = runHelpers(v1Indep, v1IndepProc);
    assert.equal(r1b.cpus, "2");
    assert.equal(r1b.cpuQuota, `v1\t2\t${path.join(v1Indep, "cpuacct/account/B/cpuacct.usage")}`);

    // Layout 2: cgroup v1 combined cpu,cpuacct/ WITHOUT cpu/ symlink
    const v1Comb = path.join(tmp, "v1-comb");
    await mkdir(path.join(v1Comb, "cpu,cpuacct"), { recursive: true });
    await writeFile(path.join(v1Comb, "cpu,cpuacct/cpu.cfs_quota_us"), "200000\n");
    await writeFile(path.join(v1Comb, "cpu,cpuacct/cpu.cfs_period_us"), "100000\n");
    await writeFile(path.join(v1Comb, "cpu,cpuacct/cpuacct.usage"), "1000000000\n");
    const v1CombProc = path.join(tmp, "proc-v1-comb");
    await writeFile(v1CombProc, "8:cpu,cpuacct:/kubepods/pod1/c1\n");
    const r2 = runHelpers(v1Comb, v1CombProc);
    assert.equal(r2.cpus, "2");
    assert.equal(r2.cpuQuota, `v1\t2\t${path.join(v1Comb, "cpu,cpuacct/cpuacct.usage")}`);

    // Layout 3: cgroup v2 root
    const v2Root = path.join(tmp, "v2-root");
    await mkdir(v2Root, { recursive: true });
    await writeFile(path.join(v2Root, "cgroup.controllers"), "cpu memory\n");
    await writeFile(path.join(v2Root, "cpu.max"), "200000 100000\n");
    await writeFile(path.join(v2Root, "cpu.stat"), "usage_usec 1000000\n");
    await writeFile(path.join(v2Root, "memory.max"), "4294967296\n");
    await writeFile(path.join(v2Root, "memory.current"), "1073741824\n");
    await writeFile(path.join(v2Root, "memory.stat"), "inactive_file 268435456\n");
    const v2RootProc = path.join(tmp, "proc-v2-root");
    await writeFile(v2RootProc, "0::/\n");
    const r3 = runHelpers(v2Root, v2RootProc);
    assert.equal(r3.cpus, "2");
    assert.equal(r3.cpuQuota, `v2\t2\t${path.join(v2Root, "cpu.stat")}`);
    // 4 GiB limit, 1 GiB usage - 256 MiB inactive_file = 768 MiB working set -> 3.25 GiB free
    assert.equal(r3.mem, `${4294967296}\t${4294967296 - (1073741824 - 268435456)}`);

    // Layout 4: cgroup v2 nested with colon in path (`0::/pod/a:b/c1`) AND tighter parent memory headroom (8 GiB / 7.75 GiB used = 256 MiB free vs child 4 GiB / 1 GiB used = 3 GiB free)
    const v2Nested = path.join(tmp, "v2-nested");
    const v2Parent = path.join(v2Nested, "pod/a:b");
    const v2Sub = path.join(v2Parent, "c1");
    await mkdir(v2Sub, { recursive: true });
    await writeFile(path.join(v2Nested, "cgroup.controllers"), "cpu memory\n");
    await writeFile(path.join(v2Nested, "cpu.max"), "max 100000\n");
    await writeFile(path.join(v2Nested, "memory.max"), "max\n");
    // Parent: 8 GiB limit, 7.75 GiB used (only 256 MiB free!)
    await writeFile(path.join(v2Parent, "memory.max"), String(8 * 1024 ** 3) + "\n");
    await writeFile(path.join(v2Parent, "memory.current"), String(8 * 1024 ** 3 - 256 * 1024 ** 2) + "\n");
    await writeFile(path.join(v2Parent, "memory.stat"), "inactive_file 0\n");
    // Child: 2c CPU, 4 GiB limit, 1 GiB used (3 GiB local free, but bounded by parent's 256 MiB!)
    await writeFile(path.join(v2Sub, "cpu.max"), "200000 100000\n");
    await writeFile(path.join(v2Sub, "cpu.stat"), "usage_usec 1000000\n");
    await writeFile(path.join(v2Sub, "memory.max"), String(4 * 1024 ** 3) + "\n");
    await writeFile(path.join(v2Sub, "memory.current"), String(1 * 1024 ** 3) + "\n");
    await writeFile(path.join(v2Sub, "memory.stat"), "inactive_file 0\n");
    const v2NestedProc = path.join(tmp, "proc-v2-nested");
    await writeFile(v2NestedProc, "0::/pod/a:b/c1\n");
    const r4 = runHelpers(v2Nested, v2NestedProc);
    assert.equal(r4.cpus, "2");
    assert.equal(r4.cpuQuota, `v2\t2\t${path.join(v2Sub, "cpu.stat")}`);
    assert.equal(r4.mem, `${4 * 1024 ** 3}\t${256 * 1024 ** 2}`);

    // Layout 4b: v1 colon in path + parent tighter memory headroom
    const v1Colon = path.join(tmp, "v1-colon");
    const v1CpuSub = path.join(v1Colon, "cpu/pod/x:y");
    const v1MemPar = path.join(v1Colon, "memory/pod");
    const v1MemSub = path.join(v1MemPar, "x:y");
    await mkdir(v1CpuSub, { recursive: true });
    await mkdir(v1MemSub, { recursive: true });
    await writeFile(path.join(v1CpuSub, "cpu.cfs_quota_us"), "300000\n");
    await writeFile(path.join(v1CpuSub, "cpu.cfs_period_us"), "100000\n");
    await writeFile(path.join(v1MemPar, "memory.limit_in_bytes"), String(8 * 1024 ** 3) + "\n");
    await writeFile(path.join(v1MemPar, "memory.usage_in_bytes"), String(8 * 1024 ** 3 - 512 * 1024 ** 2) + "\n");
    await writeFile(path.join(v1MemSub, "memory.limit_in_bytes"), String(4 * 1024 ** 3) + "\n");
    await writeFile(path.join(v1MemSub, "memory.usage_in_bytes"), String(1 * 1024 ** 3) + "\n");
    const v1ColonProc = path.join(tmp, "proc-v1-colon");
    await writeFile(v1ColonProc, "2:cpu:/pod/x:y\n4:memory:/pod/x:y\n");
    const r4b = runHelpers(v1Colon, v1ColonProc);
    assert.equal(r4b.cpus, "3");
    assert.equal(r4b.mem, `${4 * 1024 ** 3}\t${512 * 1024 ** 2}`);

    // Sampling under LC_ALL=fr_FR.UTF-8 emits ASCII decimal "1.50" (never "1,50"), and empty first uptime fails closed (omits CPU_USED instead of "0.00")
    const sampDir = path.join(tmp, "sample");
    await mkdir(sampDir, { recursive: true });
    const uptimeFile = path.join(sampDir, "uptime");
    const statFile = path.join(sampDir, "cpu.stat");
    const sleepBin = path.join(sampDir, "bin");
    await mkdir(sleepBin, { recursive: true });
    await writeFile(
      path.join(sleepBin, "sleep"),
      `#!/bin/sh\nprintf '100.30 0.00\\n' > "${uptimeFile}"\nprintf 'usage_usec 1450000\\n' > "${statFile}"\n`,
      { mode: 0o755 },
    );

    // 5a. Valid sample under fr_FR.UTF-8 locale -> "1.50"
    await writeFile(uptimeFile, "100.00 0.00\n");
    await writeFile(statFile, "usage_usec 1000000\n");
    const frRes = spawnSync(
      "/bin/sh",
      [
        "-c",
        `. "$1"; _paseo_re_sample_cgroup_cpu v2 "$2" "$3" 0.3`,
        "_",
        libPath,
        statFile,
        uptimeFile,
      ],
      {
        env: {
          ...process.env,
          LC_ALL: "fr_FR.UTF-8",
          PATH: `${sleepBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
        encoding: "utf8",
      },
    );
    assert.equal(frRes.status, 0, frRes.stderr);
    assert.equal(frRes.stdout.trim(), "1.50");

    // 5b. Empty initial uptime read -> must return empty (NOT "0.00" false idle!)
    await writeFile(uptimeFile, "");
    await writeFile(statFile, "usage_usec 1000000\n");
    const badUptimeRes = spawnSync(
      "/bin/sh",
      [
        "-c",
        `. "$1"; _paseo_re_sample_cgroup_cpu v2 "$2" "$3" 0.3`,
        "_",
        libPath,
        statFile,
        uptimeFile,
      ],
      {
        env: {
          ...process.env,
          PATH: `${sleepBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
        encoding: "utf8",
      },
    );
    assert.equal(badUptimeRes.status, 0, badUptimeRes.stderr);
    assert.equal(badUptimeRes.stdout.trim(), "");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
