export type PersonaActionKind =
  | "thinking"
  | "shell"
  | "git"
  | "read"
  | "edit"
  | "search"
  | "fetch"
  | "task"
  | "mcp"
  | "working";

const ACTION_TEMPLATES: Record<PersonaActionKind, readonly string[]> = {
  thinking: [
    "{name} 正在发动思考魔法 ...",
    "{name} 正在推演最优解 ...",
    "{name} 正在闭目冥想中 ...",
    "{name} 正在梳理逻辑回路 ...",
  ],
  shell: [
    "{name} 正在狂敲终端咒语 ...",
    "{name} 正在咏唱 Shell 咒文 ...",
    "{name} 正在驱动终端阵法 ...",
    "{name} 正在执行仪式命令 ...",
  ],
  git: [
    "{name} 正在翻看 Git 时间线 ...",
    "{name} 正在观测分支世界线 ...",
    "{name} 正在检索提交编年史 ...",
  ],
  read: [
    "{name} 正在认真翻阅卷轴 ...",
    "{name} 正在破译源码典籍 ...",
    "{name} 正在研读代码秘籍 ...",
    "{name} 正在勘察档案细节 ...",
  ],
  edit: [
    "{name} 正在挥笔改写世界线 ...",
    "{name} 正在铭刻新代码符文 ...",
    "{name} 正在锻造代码变更 ...",
    "{name} 正在修补时空裂隙 ...",
  ],
  search: [
    "{name} 正在星图里检索线索 ...",
    "{name} 正在扫描代码星域 ...",
    "{name} 正在追踪关键符文 ...",
  ],
  fetch: [
    "{name} 正在跨越星海抓取情报 ...",
    "{name} 正在读取远程卷轴 ...",
  ],
  task: [
    "{name} 正在召唤分身协同作战 ...",
    "{name} 正在委派使魔出击 ...",
    "{name} 正在展开分身协同阵 ...",
  ],
  mcp: [
    "{name} 正在发动外部召唤阵 ...",
    "{name} 正在连接异界工具 ...",
    "{name} 正在借用外援法器 ...",
  ],
  working: [
    "{name} 正在全力施法中 ...",
    "{name} 正在推进任务仪式 ...",
    "{name} 正在施展工作魔法 ...",
  ],
};

function hashSeed(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export function normalizeToolActionKind(kind: string): PersonaActionKind {
  switch (kind) {
    case "reasoning":
    case "thinking":
      return "thinking";
    case "git":
      return "git";
    case "bash":
    case "shell":
      return "shell";
    case "read":
      return "read";
    case "edit":
    case "write":
      return "edit";
    case "search":
      return "search";
    case "fetch":
      return "fetch";
    case "task":
    case "sub_agent":
      return "task";
    case "mcp":
      return "mcp";
    default:
      return "working";
  }
}

export function pickPersonaActionLine(
  actor: string,
  action: PersonaActionKind,
  seed: string,
): string {
  const pool = ACTION_TEMPLATES[action];
  const index = hashSeed(`${actor}:${action}:${seed}`) % pool.length;
  return pool[index]!.replace("{name}", actor);
}

const TRAILING_ELLIPSIS = /\s*(?:\.\.\.|…)$/;

export function splitTrailingEllipsis(text: string): { base: string; hasEllipsis: boolean } {
  if (!TRAILING_ELLIPSIS.test(text)) {
    return { base: text, hasEllipsis: false };
  }
  return { base: text.replace(TRAILING_ELLIPSIS, ""), hasEllipsis: true };
}
