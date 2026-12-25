// 「产品」：一个具体产品交给 `echo-agent` 启动逻辑的全部东西（2026-09-01）。
//
// `echo-agent` 是通用 agent 产品，也是展示层——它**不认识任何具体产品**。`echo-coding` 这类
// 完整产品依赖它、复用它整条启动逻辑（参数解析、凭据、引导设置、形态分叉、装配、收摊），
// 只把自己那份不同交进来：名字、版本、装配片段。不复制 `main()`——两份 `main()` 会分家，
// 实证见 `cli.ts` 文件头。
//
// **能交进来的只有名字、版本、装配片段与观测留多久这几样**。特别地，`preset` 的返回值限定为 `createEcho()` 的 `agent` 与
// `extensions` 两个字段：扩展**发现**（`extensionDirs`）归 `--extensions` 那个 flag、归用户，
// 产品层碰不到——产品自带的 Extension 走显式传入，不走扫盘，也不能被 flag 关掉。
//
// system prompt 也从这里进（2026-09-01）：产品的 identity / 纪律段以 `definePromptPack` 的 Extension
// 形态列在 `extensions` 里——没有 `systemPrompt` 字符串这条路了。workspace 不再经 preset：
// 它是 session 级事实，`mainFor()` 直接交给 `createEcho({ workspace })`。

import type { CreateEchoOptions, CredentialStore, SafetyClassifierOptions } from "@echo-agent/core";
import type { SessionExpiryRule } from "./observe/expire.ts";

/** 装配前已经定了的形态。产品层据此决定「谁答权限询问」之类；工作目录不在这里（见文件头）。 */
export type PresetForm = Readonly<{
  /** `true` = 交互形态（有人坐在终端前）；`false` = 管道 / CI。判据只有 `main()` 那一个。 */
  interactive: boolean;
  /**
   * 这次开没开安全分类器（2026-11-15）：装配层按 `settings.json` 的 `safetyClassifier` 与形态定好的结果（不写 = 交互开、管道关）。
   * 分类器本身是内核的，不归产品装；产品看它只为调自己相关的东西（如沙箱开着、分类器关着时，越界那一条改问人）。不给 = 没开。
   */
  safetyClassifier?: boolean;
  /**
   * 这次要不要把命令包进操作系统沙箱（2026-11-16）：装配层按 `settings.json` 的 `sandbox` 定好的结果，**缺省不包**——
   * 常见用法是整个 agent 已经在容器里。产品据此开工具包的沙箱、决定越出沙箱那一条谁来看、给分类器的说明带不带沙箱那一句。不给 = 不包。
   */
  sandbox?: boolean;
}>;

/**
 * 装配层借给产品的**宿主能力**（2026-09-09 从 `PresetForm` 里分出来）。
 *
 * 分开是因为它们是两件事：形态说的是「这次是哪种跑法」，这里说的是「你能用到的东西」。
 * 混在一起的时候，产品要拿凭据只能从「形态」里夹带一个资源句柄——那是没有正规通道的症状。
 * 这一格将来还会长（设置、路径之类），形态不会。
 */
export type ProductHost = Readonly<{
  /**
   * 凭据来源——**与启动逻辑同一个 store**（缺省 `$ECHO_HOME/credentials.json`，测试可注入）。
   * 产品自带的、要 key 的工具（如 `echo-coding` 的 `web_search` 读 `brave`）从这里拿，不各开各的文件：
   * 解析顺序与模型 key 一样是「环境变量 → 这个 store → 没有」。
   */
  credentials: CredentialStore;
}>;

export type Product = Readonly<{
  /** 可执行文件名：进 `--help` 的「用法：」行与欢迎头。 */
  name: string;
  /** 欢迎头里显示的版本，各产品从自己的 `package.json` 取。 */
  version: string;
  /**
   * 产品层的装配片段：权限策略、自带的 Extension（含产品自己的 prompt 段）、记忆的形状（`memory`：
   * 装哪些模块、分哪几层）。形态定了之后调一次，
   * 返回值原样展开进 `createEcho()`。不给 = 通用 agent，只有 core 的 `echo:*` builtin
   * 加 `echo-agent` 恒挂的纪律 / 项目指令段。
   *
   * 与 `--extensions` 的关系：**正交**。那个 flag 决定去哪些目录**发现**扩展；这里的
   * `extensions` 是显式传入的。两者在 `createEcho()` 里同一代 mount，顺序是发现的在前、
   * 显式的在后（`create-echo.ts`）；工具撞名整组失败，不静默覆盖。
   *
   * 与 `--no-memory` 的关系同一条分界：**开关归用户**（`withoutMemory`），**形状归产品**（`memory`）。
   * 产品能换掉内建的记忆模块（`memory.builtin: false`），但关不掉用户要的记忆，也打不开用户关掉的。
   * 安全分类器同理（2026-11-15）：产品交**形状**（`safetyClassifier`：自己哪些工具不用判、给分类器的说明），开不开归使用者
   * （`PresetForm.safetyClassifier`）。
   */
  preset?: (form: PresetForm, host: ProductHost) => Pick<CreateEchoOptions, "agent" | "extensions" | "memory"> & {
    safetyClassifier?: SafetyClassifierOptions;
  };
  /**
   * 观测留多久（2026-09-15 用户拍板）。**规则归产品，core 一条都不删**：不给这个字段 = 这个产品不清理，
   * 观测文档只增不减（`listRuns` / `lastRun` 读全部概要，会越来越慢——设计文档 §8 的第 2 条）。
   *
   * 给了的话，`mainFor()` 在启动时**不等地**跑一遍会话根下每一段（`expireSessionObservations`）：
   * 观测的任何功能都不许让主流程多等一拍，所以它不 await、失败不报。清理只凭盘上的事实，
   * 不取锁、不问写入端，别的会话正跑着也照样能清。
   *
   * 为什么按会话根扫而不是只扫这一段：缺省每次启动都新建一段，新目录里没有旧 run。
   * 规则带 `onlyOlderThanMs`（`retainRecentDays` 带着）时，建得比它还晚的会话整段跳过。
   */
  observationExpiry?: SessionExpiryRule;
}>;
