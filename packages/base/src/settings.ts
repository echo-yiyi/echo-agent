// CLI 的设置文件：`$ECHO_HOME/settings.json`（D7，2026-09-01 用户拍板「切换了之后重启还要能用」）。
//
// 三个键：上次选的模型（**显式 `--provider` / `--model` 永远赢**——设置只是「没说就用上次的」），
// 受信的工作区（2026-11-03：约定目录 `<cwd>/extensions` 只在受信的工作区里才加载），
// 安全分类器的开关（2026-11-15：使用者自己定开不开，装配层把它交给 `createEcho({ safetyClassifier })`），
// 沙箱的开关（2026-11-16：缺省不开，使用者写了 true 才把命令包进操作系统沙箱），
// 与 MCP 服务器（2026-12-07：`mcpServers`，与 Claude Code / Cursor 的同名配置同形；配了才加载 `@echo-agent/mcp`）。
// 为什么在 cli 不在 core：记住哪个模型是**壳的启动策略**（选装配入参），core 没有对应的端口；
// 凭据不同——`CredentialStore` 端口在 core，所以它的文件实现在 core。
//
// 与 credentials.json 同一套纪律：ECHO_HOME 根下（跨 agent）、`~` 展开同一条规则（core 的
// `expandHome`）、临时文件 → rename 原子写。**读不动不挡启动**（D3/D6 同一原则：配置是运行态）：
// 坏 JSON / 权限不对 → 如实带一条口信回去、当没有设置用缺省，绝不静默、也绝不因此起不来。

import { echoHome, expandHome } from "@echo-agent/core";
// 只取类型：运行时不加载 `@echo-agent/mcp`（没配服务器的启动不为它付代价，见 `cli.ts` 的 `mcpPort`）
import type { McpServerConfig } from "@echo-agent/mcp";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";

export const SETTINGS_FILE = "settings.json";

export type CliSettings = Readonly<{
  /** 上次选的模型（Ctrl+L 或首次运行引导设置里选的）。provider 存的是 `--provider` 短名。 */
  model?: Readonly<{ provider: string; id: string }>;
  /**
   * 受信的工作区：realpath 的列表。在这些目录里起来时，约定目录 `<cwd>/extensions` 交给装配、里面的代码会被执行；
   * 不在列表里的工作区不加载约定目录（交互形态问一次，信任就记进来）。显式 `--extensions` 不看它。
   */
  trustedWorkspaces?: readonly string[];
  /**
   * 安全分类器（工具执行前先让模型判一次）开不开（2026-11-15）。**不设 = 按形态**：交互形态开、管道形态关；
   * 设了两种形态都照设的来。只有手写这一个入口——没有界面替你改它。
   */
  safetyClassifier?: boolean;
  /**
   * 把 bash 的命令包进操作系统沙箱（2026-11-16）。**不设 = 不开**：常见的用法是整个 agent 已经放在容器里跑，
   * 外面那层就是边界，里面再包一层既多余、多半也起不来。设了 `true` 两种形态都包。只有手写这一个入口。
   */
  sandbox?: boolean;
  /**
   * MCP 服务器（2026-12-07）：名字 → 配置，`{ command, args?, env?, cwd? }`（stdio）或 `{ url, headers? }`（Streamable HTTP），
   * 可带 `type: "stdio" | "http"`。配了就由装配层造一个 MCP 端口交给 agent，起来之后去连。只有手写这一个入口。
   * 条目里认不出的键照原样留着（写回时不丢），只是不用。
   */
  mcpServers?: Readonly<Record<string, McpServerConfig>>;
}>;

export type SettingsReadResult = Readonly<{
  settings: CliSettings;
  /** 读不动时的口信（给壳显示 / 管道进 stderr）。有它 = settings 是空缺省，不是文件内容。 */
  problem?: string;
}>;

export function settingsPath(): string {
  return join(expandHome(echoHome()), SETTINGS_FILE);
}

let tempSeq = 0;

export async function readSettings(): Promise<SettingsReadResult> {
  const path = settingsPath();
  let text: string;
  try {
    text = await fs.readFile(path, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return { settings: {} }; // 没有设置是常态
    return { settings: {}, problem: `读不了设置文件 ${path}（${(e as Error).message}）——先用缺省` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { settings: {}, problem: `设置文件不是合法 JSON：${path}——先用缺省，修好或删掉它` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { settings: {}, problem: `设置文件的顶层应当是一个对象：${path}——先用缺省` };
  }
  const raw = parsed as { model?: unknown; trustedWorkspaces?: unknown; safetyClassifier?: unknown; sandbox?: unknown; mcpServers?: unknown };
  let model: CliSettings["model"];
  if (raw.model !== undefined) {
    const m = raw.model as { provider?: unknown; id?: unknown };
    if (typeof m === "object" && m !== null && typeof m.provider === "string" && typeof m.id === "string") {
      model = { provider: m.provider, id: m.id };
    } else {
      return { settings: {}, problem: `设置文件里 model 那条认不出来：${path}——先用缺省` };
    }
  }
  let trustedWorkspaces: CliSettings["trustedWorkspaces"];
  if (raw.trustedWorkspaces !== undefined) {
    const t = raw.trustedWorkspaces;
    if (!Array.isArray(t) || !t.every((w): w is string => typeof w === "string")) {
      return { settings: {}, problem: `设置文件里 trustedWorkspaces 那条认不出来（应是路径字符串的列表）：${path}——先用缺省` };
    }
    trustedWorkspaces = t;
  }
  if (raw.safetyClassifier !== undefined && typeof raw.safetyClassifier !== "boolean") {
    return { settings: {}, problem: `设置文件里 safetyClassifier 那条认不出来（应是 true 或 false）：${path}——先用缺省` };
  }
  const safetyClassifier = raw.safetyClassifier as boolean | undefined;
  if (raw.sandbox !== undefined && typeof raw.sandbox !== "boolean") {
    return { settings: {}, problem: `设置文件里 sandbox 那条认不出来（应是 true 或 false）：${path}——先用缺省` };
  }
  const sandbox = raw.sandbox as boolean | undefined;
  let mcpServers: CliSettings["mcpServers"];
  if (raw.mcpServers !== undefined) {
    const checked = checkMcpServers(raw.mcpServers);
    if (typeof checked === "string") {
      return { settings: {}, problem: `设置文件里 mcpServers 那条认不出来（${checked}）：${path}——先用缺省` };
    }
    mcpServers = checked;
  }
  return {
    settings: {
      ...(model === undefined ? {} : { model }),
      ...(trustedWorkspaces === undefined ? {} : { trustedWorkspaces }),
      ...(safetyClassifier === undefined ? {} : { safetyClassifier }),
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
    },
  };
}

/**
 * `mcpServers` 的形状判据：对了原样交回（条目里认不出的键也留着——写回时不丢），不对返回一句说哪台、哪里不对。
 * 每台按有 `command`（stdio）还是有 `url`（Streamable HTTP）分；`type` 可省，写了要与之相符。SSE 传输不支持。
 */
function checkMcpServers(value: unknown): Readonly<Record<string, McpServerConfig>> | string {
  if (!isPlainObject(value)) return "应是「名字 → 配置」的对象";
  for (const [name, entry] of Object.entries(value)) {
    if (name === "") return "服务器名不能是空串";
    const why = checkMcpServer(entry);
    if (why !== undefined) return `'${name}'：${why}`;
  }
  return value as Readonly<Record<string, McpServerConfig>>;
}

function checkMcpServer(entry: unknown): string | undefined {
  if (!isPlainObject(entry)) return "应是一个对象";
  const e = entry as { type?: unknown; command?: unknown; args?: unknown; env?: unknown; cwd?: unknown; url?: unknown; headers?: unknown };
  if (e.type === "sse") return "SSE 传输不支持，只认 stdio（command）与 Streamable HTTP（url）";
  if (e.type !== undefined && e.type !== "stdio" && e.type !== "http") return "type 只能是 stdio 或 http";
  if (e.command !== undefined && e.url !== undefined) return "command 与 url 只能给一个";
  if (e.command !== undefined) {
    if (e.type === "http") return "type 是 http 却给了 command";
    if (typeof e.command !== "string" || e.command === "") return "command 应是非空字符串";
    if (e.args !== undefined && !(Array.isArray(e.args) && e.args.every((a) => typeof a === "string"))) return "args 应是字符串列表";
    if (e.env !== undefined && !isStringRecord(e.env)) return "env 应是「名字 → 字符串」的对象";
    if (e.cwd !== undefined && typeof e.cwd !== "string") return "cwd 应是字符串";
    return undefined;
  }
  if (e.url !== undefined) {
    if (e.type === "stdio") return "type 是 stdio 却给了 url";
    if (typeof e.url !== "string" || !/^https?:\/\//.test(e.url) || !URL.canParse(e.url)) return "url 应是 http(s) 地址";
    if (e.headers !== undefined && !isStringRecord(e.headers)) return "headers 应是「名字 → 字符串」的对象";
    return undefined;
  }
  return "要么给 command（stdio），要么给 url（Streamable HTTP）";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringRecord(v: unknown): boolean {
  return isPlainObject(v) && Object.values(v).every((x) => typeof x === "string");
}

/**
 * 合并写回（读-改-写整份）。**失败不抛**：记住上次选择是便利不是承诺，写不进去
 * 不该打断正在切换模型的用户——返回口信让壳如实说一句。
 */
export async function writeSettings(patch: CliSettings): Promise<{ problem?: string }> {
  const path = settingsPath();
  try {
    const current = (await readSettings()).settings; // 读不动就当空：宁可丢旧设置也别把坏文件原样并进来
    const next = { ...current, ...patch };
    await fs.mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${(++tempSeq).toString(36)}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await fs.rename(temp, path); // 原子替换：读者永远看到完整文件
    return {};
  } catch (e) {
    return { problem: `设置没存上（下次启动记不住这次的选择）：${(e as Error).message}` };
  }
}
