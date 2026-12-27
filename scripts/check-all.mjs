#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PLUGINS_ROOT = path.join(REPO_ROOT, "plugins");

const KIT_ROOT = path.join(REPO_ROOT, "packages/plugin-kit");
const PROMPT_ALLOWLIST = new Set(["paseo-present", "paseo-workspace-snapshot"]);
const STATIC_PRESENT_PROMPT_MAX_CHARS = 200;

// Exact set of `--paseo-*` custom properties emitted by host apply-theme-vars/apply-root-font/apply-motion.
const HOST_PASEO_CSS_VARS = new Set([
  "--paseo-surface-sidebar", "--paseo-surface-code",
  "--paseo-surface-0", "--paseo-surface-1", "--paseo-surface-2", "--paseo-surface-3",
  "--paseo-surface-disabled", "--paseo-surface-hover", "--paseo-surface-active", "--paseo-surface-selected",
  "--paseo-border", "--paseo-border-strong", "--paseo-border-disabled", "--paseo-ring", "--paseo-top-edge",
  "--paseo-fg", "--paseo-fg-muted", "--paseo-fg-subtle", "--paseo-fg-disabled",
  "--paseo-accent", "--paseo-accent-hover", "--paseo-accent-active", "--paseo-accent-text",
  "--paseo-accent-fg", "--paseo-accent-tint",
  "--paseo-danger", "--paseo-danger-hover", "--paseo-danger-fg",
  "--paseo-status-success", "--paseo-status-warning", "--paseo-status-danger", "--paseo-status-info",
  "--paseo-status-success-tint", "--paseo-status-warning-tint", "--paseo-status-danger-tint", "--paseo-status-info-tint",
  "--paseo-dot-success", "--paseo-dot-warning", "--paseo-dot-danger", "--paseo-dot-running",
  "--paseo-radius-sm", "--paseo-radius-control", "--paseo-radius-panel", "--paseo-radius-sheet", "--paseo-radius-pill",
  "--paseo-spacing-1", "--paseo-spacing-2", "--paseo-spacing-3", "--paseo-spacing-4", "--paseo-spacing-6",
  "--paseo-font-size-xs", "--paseo-font-size-sm", "--paseo-font-size-ui", "--paseo-font-size-base", "--paseo-font-size-code",
  "--paseo-ui-font", "--paseo-mono-font", "--paseo-optical-y",
  "--paseo-shadow-sm", "--paseo-shadow-md", "--paseo-shadow-lg",
  "--paseo-dur-instant", "--paseo-dur-fast", "--paseo-dur-normal", "--paseo-dur-sheet", "--paseo-dur-spring",
  "--paseo-ease-silk", "--paseo-ease-exit", "--paseo-ease-sheet", "--paseo-ease-spring", "--paseo-ease-pop",
]);

function unknownPaseoVar(value) {
  for (const match of value.matchAll(/var\(\s*(--paseo-[a-z0-9-]+)/gi)) {
    const token = match[1].toLowerCase();
    if (!HOST_PASEO_CSS_VARS.has(token)) {
      return `unknown host CSS variable ${token} (check apply-theme-vars.web.ts)`;
    }
  }
}

const kitRequire = createRequire(path.join(KIT_ROOT, "package.json"));
const ts = kitRequire("typescript");
const postcss = kitRequire("postcss");

function transitionsAll(value) {
  return postcss.list.comma(value.toLowerCase()).some(item => {
    const parts = postcss.list.space(item);
    // A shorthand containing only durations, easing and behavior defaults to all.
    return parts.includes("all") || (parts.length > 0 && parts.every(part =>
      /^-?(?:\d*\.)?\d+m?s$/.test(part) ||
      /^(?:ease(?:-in-out|-in|-out)?|linear|step-start|step-end|normal|allow-discrete)$/.test(part) ||
      /^(?:linear|cubic-bezier|steps)\(/.test(part),
    ));
  });
}

function styleViolation(property, value, scope) {
  const unknownVar = unknownPaseoVar(value);
  if (unknownVar) return unknownVar;
  if (property.startsWith("--")) return;
  const prop = property.toLowerCase().replaceAll("-", "").replace(/^webkit/, "");
  const selectors = scope.replace(/:not\([^()]*\)/gi, "");
  if (prop === "backdropfilter" && /\bblur\s*\(/i.test(value)) return "avoid backdrop-filter blur";
  if (/^transition(property)?$/.test(prop) && transitionsAll(value)) {
    return "list transition properties explicitly";
  }
  if (prop === "filter" && /\bbrightness\s*\(/i.test(value)) return "use state tokens instead of brightness";
  if (prop === "willchange" && !/^(auto|initial|unset|revert)$/i.test(value)) {
    const guarded = selectors.split("\n").some(group => group && postcss.list.comma(group).every(
      selector => /prefers-reduced-motion\s*:\s*no-preference|:(hover|active|focus-visible)\b/i.test(selector),
    ));
    if (!guarded) return "guard will-change with an interaction or motion preference";
  }
  if (prop === "opacity" && /(?::disabled\b|\[aria-disabled\s*=\s*["']?true["']?\])/i.test(selectors) &&
      /^0?\.[1-6]\d*$/.test(value)) {
    return "use disabled tokens instead of opacity";
  }
  if (/^outline(color|width)?$/.test(prop) && /:focus(?![-\w])/i.test(selectors) &&
      !/^(none|0(?:px)?|unset|initial)\b|\btransparent\b|--paseo-border-strong\b/i.test(value)) {
    return "reserve focus outlines for :focus-visible";
  }
  if (/(?:color|background|border|outline|fill|stroke|shadow|caret|accent)/.test(prop) &&
      /#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b/i.test(value)) {
    return "use host color tokens instead of hardcoded hex colors";
  }
}

const cssProperties = /(?:^|[;{])\s*(?:-webkit-)?(?:backdrop-filter|filter|transition(?:-property)?|will-change|opacity|outline(?:-color|-width)?|color|background(?:-color)?|border(?:-color)?|fill|stroke)\s*:/i;

function memberName(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return node.argumentExpression.text;
  }
}

function guardedWillChange(value) {
  if (ts.isBinaryExpression(value)) return value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;
  return ts.isConditionalExpression(value) && [value.whenTrue, value.whenFalse].some(
    branch => /^(undefined|null|["'](?:auto|initial|unset|revert)?["'])$/.test(branch.getText()),
  );
}

function isStyleContext(node) {
  for (let parent = node; parent && !ts.isSourceFile(parent); parent = parent.parent) {
    if (ts.isJsxAttribute(parent) && parent.name.getText() === "style") return true;
    if (ts.isVariableDeclaration(parent) && (/style|css/i.test(parent.name.getText()) ||
        /CSSProperties/.test(parent.type?.getText() ?? ""))) return true;
    if (ts.isPropertyAssignment(parent) && /^(style|css)$|^[:&]/i.test(parent.name.text)) return true;
    if (ts.isBinaryExpression(parent) && /\.style\b/.test(parent.left.getText())) return true;
    if (ts.isCallExpression(parent) && /StyleSheet|\.style\b/.test(parent.getText())) return true;
  }
  return false;
}

export function sourceViolations(file, source) {
  const violations = [];
  function report(line, message) {
    if (message) violations.push(`${file}:${line}: ${message}`);
  }
  function normalizeHoverBase(selector) {
    return selector
      .replace(/:not\([^()]*\)/gi, "")
      .replace(/:hover\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  function checkCss(css, baseLine) {
    const root = postcss.parse(css, { from: file });
    const surface2Bases = new Set();
    root.walkDecls(/^background(?:-color)?$/i, (decl) => {
      if (!/var\(\s*--paseo-surface-2\b/i.test(decl.value)) return;
      if (decl.parent?.type !== "rule") return;
      for (const selector of decl.parent.selectors) {
        if (/:(?:hover|active|focus|focus-visible|disabled)\b/i.test(selector)) continue;
        const base = normalizeHoverBase(selector);
        if (base) surface2Bases.add(base);
      }
    });
    root.walkDecls((decl) => {
      const scopes = [];
      for (let parent = decl.parent; parent; parent = parent.parent) {
        scopes.push((parent.selector ?? parent.params ?? "").replace(/\s+/g, " "));
      }
      const lineNo = baseLine + decl.source.start.line - 1;
      report(lineNo, styleViolation(decl.prop, decl.value.trim(), scopes.join("\n")));
      if (
        /^background(?:-color)?$/i.test(decl.prop) &&
        /var\(\s*--paseo-surface-hover\b/i.test(decl.value) &&
        decl.parent?.type === "rule" &&
        decl.parent.selectors.some(
          (sel) => /:hover\b/i.test(sel) && surface2Bases.has(normalizeHoverBase(sel)),
        )
      ) {
        report(
          lineNo,
          "hovering a --paseo-surface-2 control to --paseo-surface-hover darkens it in dark themes; use --paseo-surface-3 or color-mix",
        );
      }
    });
  }

  if (file.endsWith(".css")) {
    checkCss(source, 1);
    return violations;
  }
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const line = node => tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
  function checkProperty(node, property, value, scope = "") {
    if (!property) return;
    if (value.kind === ts.SyntaxKind.FalseKeyword || value.kind === ts.SyntaxKind.TrueKeyword) return;
    if (/^will-?change$/i.test(property) && guardedWillChange(value)) return;
    // Catch JSX/style ternary disabled opacity like `opacity: disabled ? 0.4 : 1` (respecting polarity).
    if (/^opacity$/i.test(property) && ts.isConditionalExpression(value) && isStyleContext(node) &&
        /\bdisabled\b/i.test(value.condition.getText())) {
      const negated = /^\s*!/.test(value.condition.getText());
      const disabledBranch = negated ? value.whenFalse : value.whenTrue;
      if (/^0?\.[1-6]\d*$/.test(disabledBranch.getText().trim())) {
        report(line(node), "use disabled tokens instead of opacity");
        return;
      }
    }
    // A bare "all" is also a common data filter. Require a style context for this shorthand.
    if (property === "transition" && value.text === "all" && !isStyleContext(node)) return;
    if (/(?:color|background|border|outline|fill|stroke|shadow|caret|accent)/i.test(property) && !isStyleContext(node)) return;
    report(line(node), styleViolation(property, value.text ?? value.getText(), scope));
  }
  const normalizedPath = file.replaceAll("\\", "/");
  const isServerSource = /(?:^|\/)(?:index\.server\.tsx?|server\/)/.test(normalizedPath);
  const isClientSource = /(?:^|\/)(?:index\.client\.tsx?|client\/)/.test(normalizedPath);
  const isSharedSource = /(?:^|\/)shared\//.test(normalizedPath);
  function checkImportBoundary(specifier, node) {
    const isClientPkg = /^@(?:paseo-ws\/kit|getpaseo\/plugin)\/client(?:\/|$)/.test(specifier);
    const isServerPkg = /^@(?:paseo-ws\/kit|getpaseo\/plugin)\/server(?:\/|$)/.test(specifier);
    if (isClientPkg && (isServerSource || isSharedSource)) {
      report(line(node), `client-only package cannot be imported from server/shared source: ${specifier}`);
      return;
    }
    if (isServerPkg && (isClientSource || isSharedSource)) {
      report(line(node), `server-only package cannot be imported from client/shared source: ${specifier}`);
      return;
    }
    if (!specifier.startsWith(".")) return;
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(normalizedPath), specifier));
    if (isServerSource && /(?:^|\/)(?:client\/|index\.client\b)/.test(resolved)) {
      report(line(node), `client-only module cannot be imported from server source: ${specifier}`);
    } else if (isClientSource && /(?:^|\/)(?:server\/|index\.server\b)/.test(resolved)) {
      report(line(node), `server-only module cannot be imported from client source: ${specifier}`);
    } else if (isSharedSource && /(?:^|\/)(?:client\/|server\/|index\.(?:client|server)\b)/.test(resolved)) {
      report(line(node), `shared module cannot import client/server-only module: ${specifier}`);
    }
  }
  function visit(node) {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        node.tagName.getText(tree) === "Modal") {
      for (const prop of node.attributes.properties) {
        if (!ts.isJsxAttribute(prop) || prop.name.getText(tree) !== "open") continue;
        const isHardcodedTrue =
          !prop.initializer ||
          (ts.isJsxExpression(prop.initializer) &&
            prop.initializer.expression?.kind === ts.SyntaxKind.TrueKeyword);
        if (isHardcodedTrue) {
          report(
            line(prop),
            "keep <Modal open={state}> mounted instead of hardcoding open={true} so host exit transitions can play",
          );
        }
      }
    }
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      checkImportBoundary(node.moduleSpecifier.text, node);
    }
    if (ts.isIdentifier(node) && /^(parseColorRgb|withAlpha)$/.test(node.text)) {
      report(line(node), `use host color tokens instead of ${node.text}`);
    }
    if (memberName(node) === "db" && node.expression && memberName(node.expression) === "paseo") {
      report(line(node), "use the Paseo API instead of direct database access");
    }
    if (ts.isCallExpression(node) && (ts.isPropertyAccessExpression(node.expression) ||
        ts.isElementAccessExpression(node.expression))) {
      const method = memberName(node.expression);
      const [first, second] = node.arguments;
      if (method === "createElement" && memberName(node.expression.expression) === "document" &&
          first?.text?.toLowerCase() === "style") {
        report(line(node), "use client.addStylesheet instead of unmanaged style injection");
      }
      if (method === "setProperty" && first?.text && second) {
        checkProperty(node, first.text, second);
      }
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const text = ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map(span => "var(--dynamic)" + span.literal.text).join("")
        : node.text;
      if (text === "node:sqlite" || /(?:^|[/\\])paseo\.db(?:$|[?#])/i.test(text)) {
        report(line(node), "use the Paseo API instead of direct database access");
      }
      if (cssProperties.test(text.replace(/\/\*[\s\S]*?\*\//g, ""))) checkCss(text, line(node));
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      checkProperty(node, memberName(node.left), node.right);
    } else if (ts.isPropertyAssignment(node)) {
      checkProperty(node, node.name.text, node.initializer, node.parent.parent?.name?.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return violations;
}

function checkPluginSources(pluginNames) {
  console.log("==> Checking CSS/style hygiene and plugin boundaries");
  const dirs = [KIT_ROOT, ...pluginNames.map(name => path.join(PLUGINS_ROOT, name))];
  const violations = [];
  for (const dir of dirs) {
    for (const file of walkSourceFiles(dir)) {
      if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
      violations.push(...sourceViolations(path.relative(REPO_ROOT, file), readFileSync(file, "utf8")));
    }
  }
  if (violations.length) throw new Error(violations.join("\n"));
  console.log(`OK: plugin-kit and all ${dirs.length - 1} plugins passed both gates with zero exemptions`);
}

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|css)$/.test(entry.name)) {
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
      if (/\.css$|\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
      const text = readFileSync(file, "utf8");
      if (/\bappendSystemPrompt\b/.test(text) && !PROMPT_ALLOWLIST.has(name)) {
        violations.push(
          `${path.relative(REPO_ROOT, file)}: plugin "${name}" is not allowlisted for appendSystemPrompt; encode guidance in tool schemas or runtime hooks instead.`,
        );
      }
    }
  }

  const presentFile = path.join(PLUGINS_ROOT, "paseo-present", "server/present-tool.ts");
  const budgets = [];
  if (!existsSync(presentFile)) {
    violations.push("Missing paseo-present/server/present-tool.ts.");
  } else {
    const { PRESENT_SYSTEM_PROMPT: prompt } = await import(pathToFileURL(presentFile).href);
    if (typeof prompt !== "string" || !prompt.trim()) {
      violations.push("paseo-present: PRESENT_SYSTEM_PROMPT is missing or empty.");
    } else if (prompt.length > STATIC_PRESENT_PROMPT_MAX_CHARS) {
      violations.push(`paseo-present: PRESENT_SYSTEM_PROMPT is ${prompt.length} chars > budget ${STATIC_PRESENT_PROMPT_MAX_CHARS}.`);
    } else {
      budgets.push(`paseo-present=${prompt.length}/${STATIC_PRESENT_PROMPT_MAX_CHARS} chars`);
    }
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
    `OK: allowlisted plugins only (${[...PROMPT_ALLOWLIST].join(", ")}), static prompt ${budgets.join(", ")}`,
  );
}

async function main() {
  const pluginNames = readdirSync(PLUGINS_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(PLUGINS_ROOT, d.name, "package.json")))
    .map((d) => d.name)
    .sort();

  runStep("static gate tests", process.execPath, ["--test", "scripts/check-all.test.mjs"], REPO_ROOT);
  checkPluginSources(pluginNames);
  await checkAlwaysOnPromptBudget(pluginNames);

  for (const dir of [KIT_ROOT, ...pluginNames.map(name => path.join(PLUGINS_ROOT, name))]) {
    const name = path.basename(dir);
    console.log(`==> [${name}] typecheck + test`);
    runStep(`${name} typecheck`, "npm", ["run", "typecheck"], dir);
    runStep(`${name} test`, "npm", ["test"], dir);
  }

  console.log(`==> All ${pluginNames.length} plugins, plugin-kit, style, boundary and prompt contracts passed`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
