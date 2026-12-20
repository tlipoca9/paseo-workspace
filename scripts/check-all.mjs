#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGINS_ROOT = path.join(REPO_ROOT, "plugins");

const PROMPT_ALLOWLIST = new Set(["paseo-lumen", "paseo-workspace-snapshot"]);
const STATIC_PRESENT_PROMPT_MAX_CHARS = 200;

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (
      entry.isFile() &&
      /\.[cm]?[jt]sx?$/.test(entry.name) &&
      !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function runStep(label, command, args, cwd) {
  const res = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 1}`);
  }
}

async function checkAlwaysOnPromptBudget(pluginNames) {
  console.log("==> Checking always-on appendSystemPrompt contracts");
  const violations = [];

  for (const name of pluginNames) {
    const pluginDir = path.join(PLUGINS_ROOT, name);
    for (const file of walkSourceFiles(pluginDir)) {
      const text = readFileSync(file, "utf8");
      if (/\bappendSystemPrompt\b/.test(text) && !PROMPT_ALLOWLIST.has(name)) {
        violations.push(
          `${path.relative(REPO_ROOT, file)}: plugin "${name}" is not allowlisted for appendSystemPrompt; encode guidance in tool schemas or runtime hooks instead.`,
        );
      }
    }
  }

  const presentToolPath = path.join(PLUGINS_ROOT, "paseo-lumen/server/present-tool.ts");
  const presentToolMod = await import(pathToFileURL(presentToolPath).href);
  const promptText = String(presentToolMod.PRESENT_SYSTEM_PROMPT ?? "");
  if (promptText.length === 0) {
    violations.push("paseo-lumen: PRESENT_SYSTEM_PROMPT is missing or empty.");
  } else if (promptText.length > STATIC_PRESENT_PROMPT_MAX_CHARS) {
    violations.push(
      `paseo-lumen: PRESENT_SYSTEM_PROMPT is ${promptText.length} chars > budget ${STATIC_PRESENT_PROMPT_MAX_CHARS}.`,
    );
  }

  const snapshotEntry = readFileSync(
    path.join(PLUGINS_ROOT, "paseo-workspace-snapshot/index.server.ts"),
    "utf8",
  );
  if (!/request\.reason\s*!==\s*["']create["']/.test(snapshotEntry)) {
    violations.push(
      'paseo-workspace-snapshot/index.server.ts must guard injection with `request.reason !== "create"`.',
    );
  }

  if (violations.length > 0) {
    for (const msg of violations) {
      console.error(`ERROR: ${msg}`);
    }
    throw new Error(`appendSystemPrompt contract failed with ${violations.length} violation(s)`);
  }
  console.log(
    `OK: allowlisted plugins only (${[...PROMPT_ALLOWLIST].join(", ")}), static prompt=${promptText.length}/${STATIC_PRESENT_PROMPT_MAX_CHARS} chars`,
  );
}

async function main() {
  const pluginNames = readdirSync(PLUGINS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(PLUGINS_ROOT, d.name, "package.json")))
    .map((d) => d.name)
    .sort();

  await checkAlwaysOnPromptBudget(pluginNames);

  for (const name of pluginNames) {
    const pluginDir = path.join(PLUGINS_ROOT, name);
    const pkg = JSON.parse(readFileSync(path.join(pluginDir, "package.json"), "utf8"));
    const scripts = pkg.scripts ?? {};
    console.log(`==> [${name}] typecheck + test`);
    if (scripts.typecheck) {
      runStep(`${name} typecheck`, "npm", ["run", "typecheck"], pluginDir);
    }
    if (scripts.test) {
      runStep(`${name} test`, "npm", ["test"], pluginDir);
    }
  }

  console.log(`==> All ${pluginNames.length} plugins and prompt contracts passed`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
