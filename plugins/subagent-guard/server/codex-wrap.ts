import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const CODEX_WRAP_FILENAME = "codex-no-subagent-wrap.sh";

export const CODEX_WRAP_SCRIPT = `#!/bin/sh
# Managed by Paseo subagent-guard plugin.
# Injects Codex flags that disable native multi-agent / spawn_agent tools
# (and, when PASEO_SUBAGENT_GUARD_BLOCK_BROWSER=1, native Codex browser features)
# for Paseo-launched \`codex app-server\` sessions without modifying ~/.codex/config.toml.
set -eu
if [ "$#" -lt 1 ]; then
  exit 1
fi
cmd="$1"
shift
has_app_server=0
for arg in "$@"; do
  if [ "$arg" = "app-server" ]; then
    has_app_server=1
    break
  fi
done
if [ "$has_app_server" -eq 1 ]; then
  if [ "\${PASEO_SUBAGENT_GUARD_BLOCK_BROWSER:-1}" = "1" ]; then
    exec "$cmd" "$@" \\
      --disable multi_agent \\
      --disable multi_agent_v2 \\
      -c agents.enabled=false \\
      --disable browser_use \\
      --disable browser_use_external \\
      --disable browser_use_full_cdp_access \\
      --disable browser_annotation_api \\
      --disable in_app_browser
  fi
  exec "$cmd" "$@" --disable multi_agent --disable multi_agent_v2 -c agents.enabled=false
fi
exec "$cmd" "$@"
`;

export function defaultCodexWrapDataDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".paseo", "plugins-data", "subagent-guard");
}

/**
 * Ensures the executable POSIX wrapper script exists at a stable absolute path
 * outside the plugin bundle cache, and returns that path.
 */
export function ensureCodexNoSubagentWrapScript(dataDir = defaultCodexWrapDataDir()): string {
  mkdirSync(dataDir, { recursive: true });
  const scriptPath = path.join(dataDir, CODEX_WRAP_FILENAME);

  let needsWrite = true;
  if (existsSync(scriptPath)) {
    try {
      const existing = readFileSync(scriptPath, "utf8");
      if (existing === CODEX_WRAP_SCRIPT) {
        needsWrite = false;
      }
    } catch {
      needsWrite = true;
    }
  }

  if (needsWrite) {
    writeFileSync(scriptPath, CODEX_WRAP_SCRIPT, { encoding: "utf8", mode: 0o755 });
  }

  try {
    const mode = statSync(scriptPath).mode & 0o777;
    if ((mode & 0o111) !== 0o111) {
      chmodSync(scriptPath, 0o755);
    }
  } catch {
    chmodSync(scriptPath, 0o755);
  }

  return scriptPath;
}
