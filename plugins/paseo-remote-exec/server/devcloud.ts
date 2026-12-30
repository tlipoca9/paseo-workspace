import { readdirSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractSshHostname,
  isDevCloudHost,
  isDevCloudTarget,
  isSafePathInput,
  isSafeSshUser,
  type HostConfig,
  type HostProbeStatus,
} from "../shared/contracts.ts";

export interface DevCloudLocalConfig {
  user: string | null;
  identityFile: string | null;
}

export function expandLocalHomePath(p: string, homeDir = os.homedir()): string {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

export function isRawIpAddress(hostname: string): boolean {
  if (!hostname) return false;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
    return hostname.split(".").every((octet) => {
      const n = Number(octet);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  return hostname.includes(":") && /^[0-9a-fA-F:]+$/.test(hostname);
}

/**
 * Returns true when the SSH target directly identifies a DevCloud hostname (`*.devcloud.woa.com`)
 * or raw IPv4/IPv6 address (as opposed to a custom `~/.ssh/config` alias like `dev`).
 * Only direct addresses receive automatic DevCloud `User` / `IdentityFile` defaults so
 * custom `~/.ssh/config` aliases keep their own configured `User` and default SSH keys.
 */
export function isDirectDevCloudAddress(sshTarget: string): boolean {
  if (isDevCloudTarget(sshTarget)) return true;
  return isRawIpAddress(extractSshHostname(sshTarget));
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function hostPatternMatchesDevCloud(patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    const pat = raw.toLowerCase();
    if (pat.startsWith("!")) continue;
    if (pat === "*" || pat === "*.devcloud.woa.com" || pat.endsWith(".devcloud.woa.com")) {
      return true;
    }
  }
  return false;
}

/**
 * Parse iOA's `~/.ssh/devcloud_config` for the `*.devcloud.woa.com` `User` and `IdentityFile`.
 */
export function parseDevCloudSshConfigText(raw: string): DevCloudLocalConfig {
  let active = true;
  let user: string | null = null;
  let identityFile: string | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Support both `Key Value` and `Key=Value` OpenSSH config syntax
    const match = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const rawVal = match[2]!.trim();

    if (key === "host") {
      const patterns = rawVal.split(/\s+/).filter(Boolean);
      active = hostPatternMatchesDevCloud(patterns);
      continue;
    }
    if (key === "match") {
      active = false;
      continue;
    }
    if (!active) continue;

    if (key === "user" && user === null) {
      const candidate = stripOptionalQuotes(rawVal.split(/\s+/)[0] ?? "");
      if (isSafeSshUser(candidate)) {
        user = candidate;
      }
    } else if (key === "identityfile" && identityFile === null) {
      const candidate = stripOptionalQuotes(rawVal);
      if (isSafePathInput(candidate)) {
        identityFile = candidate;
      }
    }
  }

  return { user, identityFile };
}

function isReadableRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Dynamically resolve iOA's local DevCloud SSH defaults (`~/.ssh/devcloud_config` + fallback
 * `~/.ssh/codev_*` key scan). Runs fresh per invocation so iOA key rotations take effect
 * without restarting the plugin. Never reads private key contents.
 */
export function resolveDevCloudLocalConfig(options?: {
  sshDir?: string;
  homeDir?: string;
}): DevCloudLocalConfig {
  const homeDir = options?.homeDir ?? os.homedir();
  const sshDir = options?.sshDir ?? path.join(homeDir, ".ssh");

  let parsed: DevCloudLocalConfig = { user: null, identityFile: null };
  try {
    const raw = readFileSync(path.join(sshDir, "devcloud_config"), "utf8");
    parsed = parseDevCloudSshConfigText(raw);
  } catch {
    // devcloud_config not present; fall through to ~/.ssh/codev_* scan
  }

  let resolvedIdentity: string | null = null;
  if (parsed.identityFile) {
    const expanded = expandLocalHomePath(parsed.identityFile, homeDir);
    if (isSafePathInput(expanded) && isReadableRegularFile(expanded)) {
      resolvedIdentity = expanded;
    }
  }

  if (!resolvedIdentity) {
    try {
      const entries = readdirSync(sshDir);
      const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
      for (const name of entries) {
        if (!name.startsWith("codev_") || name.endsWith(".pub")) continue;
        const full = path.join(sshDir, name);
        if (!isSafePathInput(full)) continue;
        try {
          const st = statSync(full);
          if (st.isFile()) {
            candidates.push({ filePath: full, mtimeMs: st.mtimeMs });
          }
        } catch {
          // ignore unreadable entry
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filePath.localeCompare(b.filePath));
      if (candidates.length > 0) {
        resolvedIdentity = candidates[0]!.filePath;
      }
    } catch {
      // ~/.ssh missing or unreadable
    }
  }

  return {
    user: parsed.user,
    identityFile: resolvedIdentity,
  };
}

export function formatDevCloudProbeError(
  host: HostConfig,
  status: HostProbeStatus,
  baseError: string,
): string {
  if (!isDevCloudHost(host)) return baseError;
  if (status === "auth_failed") {
    return `${baseError} [DevCloud hint: check iOA ~/.ssh/codev_* key via iOA "自助诊断工具", or set host.user for non-root templates]`;
  }
  if (status === "timeout" || status === "offline") {
    return `${baseError} [DevCloud hint: environment may be hibernated/stopped in iOA (auto-sleeps after 7d idle) or office network disconnected]`;
  }
  return baseError;
}
