// CapabilityFactSink：执行节点上的探针。内建能力（Memory / Task / Schedule …）、循环、压缩、Agent 自身在自己的
// 唯一 decision / commit / settle 点调 `sink.offer(fact)`。
//
//   · 每个 Capability 自己拥有窄 fact union 与 descriptor（descriptor 与语义 owner 共址，不住中央 switch）；
//   · sink 同步、**永不抛**、没有 Promise；Capability 不 import 观测线程，也不知道它长什么样；
//   · **探针在主线程上只做三件事**：读一次 scope 供给、按 policy 投影（descriptor 的有界取字段，不算摘要）、交给观测线程。
//     normalize、摘要、seq、落盘全在观测线程（thread-host.ts）；主循环不为观测等任何东西
//     （决策：docs/decisions/implemented/2026-09-14-observation-off-main-loop.md）。
//
// 它不是 public AgentEvent、不是 Extension ABI、不是第二套状态机。

import type { ObservationCapturePolicy, ObservationLink, ObservationRecordKind } from "./types.ts";
import type { DecisionMemo } from "./decision.ts";

/** descriptor 投影出的 scope：envelope scope 的子集（`runtimeId` 由观测线程盖，不由 producer 给）。 */
export type ObservationFactScope = Readonly<{
  agentId?: string;
  agentInstanceId?: string;
  sessionId?: string;
  runId?: string;
  turnId?: string;
  activityId?: string;
  toolCallId?: string;
}>;

/**
 * descriptor 的产出：**body 尚未 normalize**——原 body 交给观测线程里的 Sequencer 做唯一一次 normalize
 * （失败 → hole + gap）。identity 字段（name / scope / subject）同样由它再物化一次。
 */
export type ObservationFactProjection = Readonly<{
  kind: ObservationRecordKind;
  name: string;
  occurredAt: number;
  scope: ObservationFactScope;
  attributes: Readonly<Record<string, string | number | boolean>>;
  body: unknown;
  subject?: Readonly<{ kind: string; id: string }>;
  /**
   * 这条记录在 span 树上的位置与「由谁引起」（2026-12-08）。**span 的 owner 声明**自己 span 记录的 `spanId` / `parentSpanId`
   * （拼法在 `loop/ids.ts`，从现成的分层 id 推出）；记录级的「由谁引起」写 `links`。`traceId` 与没声明 span 的记录所在的
   * span 由 Sequencer 按 scope 补（`enclosingSpanIdOf`），这里不给。
   */
  correlation?: Readonly<{ spanId?: string; parentSpanId?: string; links?: readonly ObservationLink[] }>;
  /**
   * 要在观测线程里算的摘要：`body[字段] = SHA-256(text)` 的十六进制；`keyed: true` 用这个状态根的路径摘要 key 做 HMAC-SHA256。
   * 摘要是观测自己的活，不在节点上算；原文只在进程内过一次线程，不进记录。有它时 `body` 必须是普通对象。
   */
  digests?: Readonly<Record<string, Readonly<{ text: string; keyed?: true }>>>;
  /**
   * 要存成 blob 的正文（blobs.ts）：观测线程把文本写成 `observability/blobs/<digest>.json`，写完才把记录交给 Sequencer，
   * `body[字段]` 换成 `ObservationBlobRef`。**只在 `content` 档给**——别的档观测线程不写、直接去掉这些字段。
   * 有它时 `body` 必须是普通对象。
   */
  blobs?: Readonly<Record<string, string>>;
  /**
   * 要存成 JSON 正文 blob 的**结构化值**（2026-12-08）：观测线程里 `JSON.stringify` 写成 blob，`body[字段]` 换成引用——
   * 主线程不序列化，交出去的是现成的值（例如一条被摘要截断的回答的整份内容块）。规则与 `blobs` 相同：只在 `content` 档给。
   */
  jsonBlobs?: Readonly<Record<string, unknown>>;
}>;

export interface CapabilityFactSink<T> {
  /** 同步、永不抛、没有 Promise。 */
  offer(fact: T): void;
}

export type CapabilityFactDescriptor<T> = Readonly<{
  instrumentation: Readonly<{ name: string; version: string }>;
  /**
   * 按 capture policy 把领域事实投成固定 name/kind/attributes/body；返回 null = 该 policy 下不生成记录。
   * `memo`：这个 sink 自己的决定点去重状态（`repeat: "on_change"`），有决定点的 descriptor 原样交给 `projectDecision`。
   */
  project(fact: T, policy: ObservationCapturePolicy, memo?: DecisionMemo): ObservationFactProjection | null;
  /**
   * 这条事实是不是**后台自己判出来的**（定时器、轮询那一拍），与此刻在跑的那个 run 无关、只是恰好同时发生（2026-12-08）。
   * 是的话它走 `backgroundScope`（只有「哪个 agent、哪段会话」），记成 run 之外的活动；不给 = 都不是。
   * 主线程上只读事实已有的判别字段，不算别的。
   */
  background?(fact: T): boolean;
}>;

const NOOP: CapabilityFactSink<unknown> = Object.freeze({ offer(): void {} });

export function noopFactSink<T>(): CapabilityFactSink<T> {
  return NOOP as CapabilityFactSink<T>;
}

/** 探针把东西交给观测线程的那一步（thread.ts 的 runtime 连接实现它）。两个方法都同步、永不抛。 */
export type FactHandoff = Readonly<{
  /** 交出一条投影。过不了线程（比如 body 里有函数）时自己转成 `failed`。 */
  fact(at: number, scope: unknown, projection: ObservationFactProjection): void;
  /** 探针在这一侧就失败了：观测线程补 hole + gap。 */
  failed(at: number, runId: string | undefined): void;
}>;

export type ThreadFactSinkContext = Readonly<{
  capturePolicy: ObservationCapturePolicy;
  /** 事实到达的时刻（记录的 observedAt）。 */
  now: () => number;
  /** 调用时刻补的 scope（agentId / sessionId / runId …）；descriptor 自带的 scope 字段优先。不给 = 合法的空 scope。 */
  scope?: () => ObservationFactScope;
  /** descriptor 判为后台的事实用的 scope：只有身份，不带此刻的 run / turn。不给就和 `scope` 一样。 */
  backgroundScope?: () => ObservationFactScope;
  handoff: FactHandoff;
}>;

/** 从 scope 供给的返回值里 total 地取 runId：失败路径给 gap 挂归属用。 */
function runIdOf(raw: unknown): string | undefined {
  try {
    const id = (raw as { runId?: unknown } | undefined)?.runId;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * descriptor → 观测线程。scope 供给**在 project 之前**读一次：project 抛错时那条 gap 也得挂在正确的 runId 上。
 * **供给自己抛错 ≠ 没有 scope**：前者这条事实的 run 归属不可知，必须走失败路径；供给返回 null / undefined 同样是失败——
 * 要表达「确实没有 scope」，供给必须显式返回 `{}`。
 */
export function factSinkToThread<T>(descriptor: CapabilityFactDescriptor<T>, ctx: ThreadFactSinkContext): CapabilityFactSink<T> {
  const project = descriptor.project;
  const background = descriptor.background;
  const { capturePolicy, now, scope: runSupply, backgroundScope, handoff } = ctx;
  // 决定点的去重状态（`repeat: "on_change"`）：每个 sink 一份，跟着 sink 活
  const memo: DecisionMemo = new Map();
  return {
    offer(fact: T): void {
      const at = now();
      // 后台判出来的事实不挂此刻在跑的 run：换成只有身份的 scope（descriptor 判，只读事实已有的字段）
      let isBackground = false;
      if (background !== undefined && backgroundScope !== undefined) {
        try {
          isBackground = background(fact);
        } catch {
          isBackground = false;
        }
      }
      const supply = isBackground ? backgroundScope : runSupply;
      let raw: unknown;
      if (supply !== undefined) {
        try {
          raw = supply();
        } catch {
          handoff.failed(at, undefined);
          return;
        }
        if (raw === undefined || raw === null) {
          handoff.failed(at, undefined);
          return;
        }
      }
      let p: ObservationFactProjection | null;
      try {
        p = project(fact, capturePolicy, memo);
      } catch {
        handoff.failed(at, runIdOf(raw));
        return;
      }
      if (p === null) return;
      handoff.fact(at, raw, p);
    },
  };
}
