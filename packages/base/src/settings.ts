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
// `expandHome`）、临时文件 → rename 原子写。**偏好坏了不挡启动**（D3/D6 同一原则：配置是运行态）：
// 哪条写坏了丢哪条、如实带一条口信回去，其余照用。**沙箱与安全分类器例外**：那两条读不出来（整份不是合法 JSON，
// 或就是它们写坏了）时，没人在场的形态不启动——边界的开关当成没写，等于悄悄把它关了（`safetyUnread`）。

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
  /** 有没用上的内容时的口信（给壳显示 / 管道进 stderr）：说出是哪几条，或整份为什么读不动。`settings` 里是其余认得出的。 */
  problem?: string;
}>;

export function settingsPath(): string {
  return join(expandHome(echoHome()), SETTINGS_FILE);
}

let tempSeq = 0;

/** 读一次设置文件的全部结果，本包自用（包入口只转出 {@link readSettings}）。 */
export type SettingsFile = SettingsReadResult &
  Readonly<{
    /** 文件里原样的键值，写回时以它为底（认不出的、写坏的都不丢）。没有文件 = `{}`；整份读不动 = `null`。 */
    raw: Readonly<Record<string, unknown>> | null;
    /**
     * 沙箱或安全分类器这次该开还是该关不知道：整份读不动，或就是那两条写坏了。使用者可能明写过要开，
     * 所以没人在场的形态不照缺省（关）跑，见 `cli.ts` 的启动逻辑。
     */
    safetyUnread: boolean;
  }>;

export async function readSettings(): Promise<SettingsReadResult> {
  const { settings, problem } = await readSettingsFile();
  return problem === undefined ? { settings } : { settings, problem };
}

/** 逐条认：哪条坏丢哪条，其余照用。整份读不动（读不了、不是合法 JSON、顶层不是对象）才是一条都没有。 */
export async function readSettingsFile(): Promise<SettingsFile> {
  const path = settingsPath();
  const unreadable = (problem: string): SettingsFile => ({ settings: {}, problem, raw: null, safetyUnread: true });
  let text: string;
  try {
    text = await fs.readFile(path, "utf8");
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return { settings: {}, raw: {}, safetyUnread: false }; // 没有设置是常态
    return unreadable(`读不了设置文件 ${path}（${(e as Error).message}）`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unreadable(`设置文件不是合法 JSON：${path}`);
  }
  if (!isPlainObject(parsed)) return unreadable(`设置文件的顶层应当是一个对象：${path}`);

  const raw = parsed;
  const settings: { -readonly [K in keyof CliSettings]: CliSettings[K] } = {};
  const bad: string[] = [];
  let safetyUnread = false;
  if (raw["model"] !== undefined) {
    const m = raw["model"];
    if (isPlainObject(m) && typeof m["provider"] === "string" && typeof m["id"] === "string") settings.model = { provider: m["provider"], id: m["id"] };
    else bad.push('model（应是 { "provider": …, "id": … }）');
  }
  if (raw["trustedWorkspaces"] !== undefined) {
    const t = raw["trustedWorkspaces"];
    if (Array.isArray(t) && t.every((w): w is string => typeof w === "string")) settings.trustedWorkspaces = t;
    else bad.push("trustedWorkspaces（应是路径字符串的列表）");
  }
  for (const key of ["safetyClassifier", "sandbox"] as const) {
    const v = raw[key];
    if (v === undefined) continue;
    if (typeof v === "boolean") settings[key] = v;
    else {
      bad.push(`${key}（应是 true 或 false）`);
      safetyUnread = true;
    }
  }
  if (raw["mcpServers"] !== undefined) {
    const { servers, why } = checkMcpServers(raw["mcpServers"]);
    if (servers !== undefined) settings.mcpServers = servers;
    bad.push(...why.map((w) => `mcpServers（${w}）`));
  }
  return { settings, raw, safetyUnread, ...(bad.length === 0 ? {} : { problem: `设置文件里有认不出来的，这几条没用上、其余照用：${bad.join("；")}——${path}` }) };
}

/**
 * `mcpServers` 的形状判据：对的那几台原样交回（条目里认不出的键也留着），不对的各给一句说哪台、哪里不对。
 * 每台按有 `command`（stdio）还是有 `url`（Streamable HTTP）分；`type` 可省，写了要与之相符。SSE 传输不支持。
 */
function checkMcpServers(value: unknown): { servers?: Readonly<Record<string, McpServerConfig>>; why: readonly string[] } {
  if (!isPlainObject(value)) return { why: ["应是「名字 → 配置」的对象"] };
  const why: string[] = [];
  const good: [string, unknown][] = [];
  for (const [name, entry] of Object.entries(value)) {
    const wrong = name === "" ? "服务器名不能是空串" : checkMcpServer(entry);
    if (wrong === undefined) good.push([name, entry]);
    else why.push(name === "" ? wrong : `'${name}'：${wrong}`);
  }
  return { servers: Object.fromEntries(good) as Record<string, McpServerConfig>, why };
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
 * 合并写回（读-改-写整份）：只换 `patch` 里的键，文件里其余的——认不出的、写坏的——原样留着。
 * **整份读不动就不写**：那是使用者手写的内容，多一个逗号不该换来被整份覆盖。
 * **失败不抛**：记住上次选择是便利不是承诺，写不进去不该打断正在切换模型的用户——返回口信让壳如实说一句。
 */
export async function writeSettings(patch: CliSettings): Promise<{ problem?: string }> {
  const path = settingsPath();
  try {
    const current = await readSettingsFile();
    if (current.raw === null) return { problem: `设置没存上（下次启动记不住这次的选择）：${current.problem}，没有动它` };
    const next = { ...current.raw, ...patch };
    await fs.mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${(++tempSeq).toString(36)}.tmp`;
    await fs.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await fs.rename(temp, path); // 原子替换：读者永远看到完整文件
    return {};
  } catch (e) {
    return { problem: `设置没存上（下次启动记不住这次的选择）：${(e as Error).message}` };
  }
}
