import { spawn, type ChildProcess } from "node:child_process";
import {
  DEVCLOUD_DEFAULT_PORT,
  isDevCloudHost,
  isSafePathInput,
  isSafeSshTarget,
  isSafeSshUser,
  type HostConfig,
  type HostProbeStatus,
} from "../shared/contracts.ts";
import {
  expandLocalHomePath,
  isDirectDevCloudAddress,
  resolveDevCloudLocalConfig,
  type DevCloudLocalConfig,
} from "./devcloud.ts";
import { buildUstarTar, type TarEntryInput } from "./tar.ts";

export { expandLocalHomePath };

/**
 * Single-line, newline-free, internal-single-quote-free bootstrap compatible with
 * /bin/sh, /bin/dash, /bin/bash, /bin/zsh, and /bin/tcsh.
 * Unpacks the flat USTAR tar on stdin (containing `run.sh`) and execs `sh "$d/run.sh" "$d"`.
 */
export const SSH_TAR_BOOTSTRAP_CMD =
  'sh -c \'d=$(mktemp -d "${TMPDIR:-/tmp}/paseo-re.XXXXXX") && chmod 700 "$d" && tar -xf - -C "$d" && exec sh "$d/run.sh" "$d"\'';

export interface SshSpawnOptions {
  connectTimeoutSec?: number;
  tarEntries: readonly TarEntryInput[];
}

export interface SshDriverCommand {
  binary: string;
  argv: string[];
}

export interface SshTransport {
  spawnRemote(host: HostConfig, options: SshSpawnOptions): ChildProcess;
  /**
   * Optional command builder for detached local driver execution so running SSH jobs
   * survive Paseo plugin reloads and daemon restarts uninterrupted.
   */
  buildDetachedExec?(host: HostConfig, options?: { connectTimeoutSec?: number }): SshDriverCommand;
}

export function buildOpenSshArgs(
  host: HostConfig,
  options?: {
    connectTimeoutSec?: number;
    devcloudLocalConfig?: DevCloudLocalConfig;
    sshDir?: string;
    homeDir?: string;
  },
): string[] {
  if (!isSafeSshTarget(host.sshTarget)) {
    throw new Error(`Unsafe sshTarget: ${host.sshTarget}`);
  }
  if (host.user !== undefined && !isSafeSshUser(host.user)) {
    throw new Error(`Unsafe SSH user: ${host.user}`);
  }
  if (host.user !== undefined && host.sshTarget.includes("@")) {
    throw new Error("Specify either host.user or user@host in sshTarget, not both");
  }
  const devcloud = isDevCloudHost(host);
  const directDevCloud = devcloud && isDirectDevCloudAddress(host.sshTarget);
  const localDevCloud =
    directDevCloud && (host.user === undefined || host.identityFile === undefined)
      ? (options?.devcloudLocalConfig ??
        resolveDevCloudLocalConfig({ sshDir: options?.sshDir, homeDir: options?.homeDir }))
      : null;

  const connectTimeoutSec = Math.max(1, Math.min(60, Math.trunc(options?.connectTimeoutSec ?? 10)));
  const args: string[] = [
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    `ForwardAgent=${host.forwardAgent ? "yes" : "no"}`,
    "-o",
    "ForwardX11=no",
    "-o",
    "RequestTTY=no",
  ];

  if (devcloud) {
    args.push(
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "LogLevel=ERROR",
    );
  }

  const effectivePort = host.port ?? (devcloud ? DEVCLOUD_DEFAULT_PORT : undefined);
  if (effectivePort !== undefined) {
    if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535) {
      throw new Error(`Invalid SSH port: ${effectivePort}`);
    }
    args.push("-p", String(effectivePort));
  }

  const hasTargetUser = host.sshTarget.includes("@");
  const effectiveUser =
    host.user !== undefined
      ? hasTargetUser
        ? undefined
        : host.user
      : !hasTargetUser && directDevCloud
        ? (localDevCloud?.user ?? "root")
        : undefined;
  if (effectiveUser !== undefined) {
    if (!isSafeSshUser(effectiveUser)) {
      throw new Error(`Invalid resolved SSH user: ${effectiveUser}`);
    }
    args.push("-l", effectiveUser);
  }

  if (host.identityFile !== undefined) {
    if (!isSafePathInput(host.identityFile)) {
      throw new Error("Invalid identityFile path");
    }
    const expanded = expandLocalHomePath(host.identityFile, options?.homeDir);
    if (!isSafePathInput(expanded)) {
      throw new Error("Expanded identityFile path is unsafe");
    }
    args.push("-i", expanded);
  } else if (directDevCloud && localDevCloud?.identityFile) {
    if (!isSafePathInput(localDevCloud.identityFile)) {
      throw new Error("Resolved DevCloud identityFile path is unsafe");
    }
    args.push("-i", localDevCloud.identityFile);
  }

  args.push("--", host.sshTarget, SSH_TAR_BOOTSTRAP_CMD);
  return args;
}

export function classifySshFailure(
  exitCode: number | null,
  stderrText: string,
  timedOut: boolean,
): HostProbeStatus {
  if (timedOut) return "timeout";
  if (
    /Permission denied|Host key verification failed|Authentication failed|No such identity|Too many authentication failures/i.test(
      stderrText,
    )
  ) {
    return "auth_failed";
  }
  if (exitCode === 255) return "offline";
  return "offline";
}

export class OpenSshTransport implements SshTransport {
  private readonly sshBinary: string;

  constructor(sshBinary = "ssh") {
    this.sshBinary = sshBinary;
  }

  buildDetachedExec(host: HostConfig, options?: { connectTimeoutSec?: number }): SshDriverCommand {
    return {
      binary: this.sshBinary,
      argv: buildOpenSshArgs(host, { connectTimeoutSec: options?.connectTimeoutSec }),
    };
  }

  spawnRemote(host: HostConfig, options: SshSpawnOptions): ChildProcess {
    const argv = buildOpenSshArgs(host, { connectTimeoutSec: options.connectTimeoutSec });
    const tarBuf = buildUstarTar(options.tarEntries);
    const child = spawn(this.sshBinary, argv, {
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when remote ssh closes early (e.g., auth failure)
      });
      child.stdin.end(tarBuf);
    }
    return child;
  }
}
