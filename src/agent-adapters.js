/**
 * src/agent-adapters.js —— 本机 Agent CLI 适配器预设
 *
 * 只描述「怎么调用本机已经安装并登录好的 CLI」，不接任何模型 API / key，不引入依赖。
 * 每个适配器给出一份预设：cli / args / statusArgs（登录探针）/ 文案标签。
 * agent.config.json 里的 cli / args / env / timeoutMs 等字段仍可覆盖预设（显式配置优先）。
 */

export const AGENT_ADAPTERS = [
  {
    id: "qoder",
    label: "Qoder CLI",
    short: "Qoder",
    loginLabel: "Qoder",
    cli: "qodercn",
    args: ["-p", "-o", "stream-json", "--permission-mode", "bypass_permissions", "--no-session-persistence"],
    modelArgs: ["--model", "{model}"],
    modelListArgs: ["--list-models"],
    statusArgs: ["status"],
    hint: "默认适配器：Qoder CLI（qodercn），stream-json 输出"
  },
  {
    id: "claude",
    label: "Claude Code",
    short: "Claude Code",
    loginLabel: "Claude Code",
    cli: "claude",
    args: ["-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"],
    modelArgs: ["--model", "{model}"],
    modelListArgs: null,
    statusArgs: null,
    hint: "Claude Code CLI：提示词走 stdin，输出 stream-json（assistant / result 事件）"
  },
  {
    id: "codex",
    label: "Codex CLI",
    short: "Codex",
    loginLabel: "Codex",
    cli: "codex",
    args: ["exec", "--json", "--full-auto", "--skip-git-repo-check", "-"],
    modelArgs: ["-m", "{model}"],
    modelListArgs: null,
    statusArgs: null,
    hint: "OpenAI Codex CLI：提示词走 stdin，输出 JSONL（item.completed / agent_message）"
  },
  {
    id: "gemini",
    label: "Gemini CLI",
    short: "Gemini",
    loginLabel: "Gemini",
    cli: "gemini",
    args: ["--output-format", "stream-json", "--yolo"],
    modelArgs: ["--model", "{model}"],
    modelListArgs: null,
    statusArgs: null,
    hint: "Gemini CLI：提示词走 stdin，输出 stream-json（message / assistant 事件）"
  },
  {
    id: "custom",
    label: "自定义 CLI",
    short: "自定义 CLI",
    loginLabel: "自定义 CLI",
    cli: "",
    args: null,
    modelArgs: [],
    modelListArgs: null,
    statusArgs: ["status"],
    hint: "完全按 agent.config.json 里的 cli / args 启动（自己接别的 Agent）"
  }
];

export function getAdapter(id) {
  if (typeof id !== "string") return null;
  const key = id.trim();
  if (!key) return null;
  return AGENT_ADAPTERS.find((a) => a.id === key) || null;
}

export function adapterIds() {
  return AGENT_ADAPTERS.map((a) => a.id);
}

export function applyModelArgs(args, adapterId, model) {
  if (!Array.isArray(args)) return [];
  const def = getAdapter(adapterId);
  const modelArgs = def && Array.isArray(def.modelArgs) ? def.modelArgs : [];
  if (!modelArgs.length || typeof model !== "string" || !model.trim()) return [...args];
  const expanded = modelArgs.map((s) => String(s).split("{model}").join(model.trim()));
  if (args.length && args[args.length - 1] === "-") {
    return [...args.slice(0, -1), ...expanded, args[args.length - 1]];
  }
  return [...args, ...expanded];
}
