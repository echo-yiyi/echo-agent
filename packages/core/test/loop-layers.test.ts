// run loop 四层的判据（docs/design/run-loop-layers.md 导读「验收判据」）：run ⊃ reply ⊃ turn ⊃ attempt。
//
// 同一个栈式校验器扫每种 run 的事件流，断言五条结构规则：
//   ① 四层 start / end 严格嵌套，每层至少一对
//   ② assistant 的 message_* 与 usage 只在 attempt 内；tool_execution_* 与 toolResult 的 message_end 只在 attempt_end{landed} 之后、同一 turn 内
//   ③ retry_scheduled 只在同一 turn 的 attempt_end{failed} 与下一个 attempt_start 之间（退避被打断时其后是 turn_end{aborted}）
//   ④ turnId 在 run 内唯一，n 在每条 reply 内从 1 起、每个 turn 加 1（重试不消耗）
//   ⑤ 输入消息的 message_end 在它引发的 turn_start 之前，中间只允许 compaction_*
// 校验器只看 loop 事件；queue_update / resource_changed 不参与。
// 另有数值判据：失败 attempt 之后的请求不含那条失败消息；持续 retryable 时请求总数 = maxAttempts；reply 上限的两种收场。

import { test, expect } from "bun:test";
import { Agent } from "../src/agent.ts";
import { FAKE_MODEL, errorTurn, scriptedStreamFn, textTurn, toolTurn, type ScriptedTurn } from "../src/testing.ts";
import { toolOk, type ModelTool, type ToolExecutionContext } from "../src/tools/types.ts";
import type { AgentEvent, LifecycleEvent } from "../src/events.ts";
import { HookRuntime } from "../src/hooks/runtime.ts";
import { RunIntakeGate } from "../src/loop/intake.ts";
import { defaultConvertToLlm, userMessage, type Context } from "../src/messages.ts";
import { INVALID_TOOL_TURNS_LIMIT, MAX_TOKENS_CONTINUATION, runAgentLoop } from "../src/loop/run-loop.ts";
import { MAX_SERVER_RETRY_DELAY_MS } from "../src/loop/run-turn.ts";
import { turnNumberOf } from "../src/loop/ids.ts";
import type { AgentLoopConfig, AttemptResult } from "../src/loop/types.ts";
import { createProviderStreams, DEFAULT_RETRY_POLICY, type Dialect } from "../src/provider/dialect.ts";
import { openAiDialect } from "../src/provider/openai.ts";
import { ABORT_REASON, AbortReason, agentError } from "../src/errors.ts";
import type { ProviderEvent } from "../src/events.ts";
import { EMPTY_COMPACTION } from "../src/compaction/types.ts";
import { mountBuiltinTools } from "../src/extension/builtin.ts";
import type { Model, StreamFn } from "../src/provider/types.ts";
import { AssistantMessageEventStream } from "../src/event-stream.ts";

/* ─────────────── 校验器 ─────────────── */

type Layer = "agent" | "reply" | "turn" | "attempt";

const LOOP_EVENTS: ReadonlySet<string> = new Set([
  "agent_start", "agent_end", "reply_start", "reply_end", "turn_start", "turn_end", "attempt_start", "attempt_end",
  "message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_update", "tool_execution_end",
  "compaction_start", "compaction_end", "retry_scheduled", "usage",
]);

/** 返回违规清单；空 = 五条规则全部成立。 */
function validate(events: readonly AgentEvent[]): string[] {
  const v: string[] = [];
  const stack: Layer[] = [];
  const top = (): Layer | undefined => stack[stack.length - 1];
  const need = (e: AgentEvent, want: Layer): void => {
    if (top() !== want) v.push(`#${e.seq} ${e.type}：应在 ${want} 内，实际在 ${top() ?? "（空）"}`);
  };
  let repliesInRun = 0;
  let turnsInReply = 0;
  let attemptsInTurn = 0;
  let expectN = 1;
  const turnIds = new Set<string>();
  let lastAttempt: AttemptResult["kind"] | null = null;
  let pendingInput = false; // ⑤：刚吸收了输入，下一个 loop 事件只能是 compaction_* 或 turn_start
  let afterRetry = false; // ③：retry_scheduled 之后下一个 loop 事件必须是 attempt_start

  for (const e of events) {
    if (!LOOP_EVENTS.has(e.type)) continue;
    // 轮首硬闸（abort / deadline / max_iterations）在输入吸收之后、第一个 turn 之前命中：紧接着就是 reply_end（零 turn 的 reply）
    if (pendingInput && e.type === "reply_end") pendingInput = false;
    if (pendingInput && e.type !== "turn_start" && e.type !== "compaction_start" && e.type !== "compaction_end") {
      v.push(`#${e.seq} 输入消息之后来了 ${e.type}（只允许 compaction_* / turn_start，或轮首硬闸命中时的 reply_end）`);
      pendingInput = false;
    }
    if (afterRetry && e.type !== "attempt_start") {
      // 退避被 abort / deadline 打断：不再发起 attempt，turn 直接以 aborted 关门——这是唯一的例外
      if (!(e.type === "turn_end" && e.result.kind === "aborted")) v.push(`#${e.seq} retry_scheduled 之后来了 ${e.type}（必须是 attempt_start，或退避被打断时的 turn_end{aborted}）`);
      afterRetry = false;
    }
    switch (e.type) {
      case "agent_start":
        if (stack.length > 0) v.push(`#${e.seq} agent_start 时栈非空：${stack.join(">")}`);
        stack.push("agent");
        repliesInRun = 0;
        break;
      case "reply_start":
        need(e, "agent");
        stack.push("reply");
        repliesInRun += 1;
        turnsInReply = 0;
        expectN = 1;
        break;
      case "turn_start":
        need(e, "reply");
        stack.push("turn");
        turnsInReply += 1;
        attemptsInTurn = 0;
        lastAttempt = null;
        pendingInput = false;
        if (turnIds.has(e.turnId)) v.push(`#${e.seq} turnId 重用：${e.turnId}`);
        turnIds.add(e.turnId);
        if (!e.turnId.startsWith(`${e.replyId}#`)) v.push(`#${e.seq} turnId ${e.turnId} 不属于 reply ${e.replyId}`);
        if (turnNumberOf(e.turnId) !== expectN) v.push(`#${e.seq} turn 序号应为 ${expectN}，实际 ${turnNumberOf(e.turnId)}（${e.turnId}）`);
        expectN += 1;
        break;
      case "attempt_start":
        need(e, "turn");
        stack.push("attempt");
        attemptsInTurn += 1;
        afterRetry = false;
        if (e.attempt !== attemptsInTurn) v.push(`#${e.seq} attempt 序号应为 ${attemptsInTurn}，实际 ${e.attempt}`);
        break;
      case "attempt_end":
        need(e, "attempt");
        stack.pop();
        lastAttempt = e.result.kind;
        break;
      case "retry_scheduled":
        need(e, "turn");
        if (lastAttempt !== "failed") v.push(`#${e.seq} retry_scheduled 之前的 attempt 不是 failed（${lastAttempt}）`);
        if (e.attempt !== attemptsInTurn + 1) v.push(`#${e.seq} retry_scheduled.attempt 应是即将开始的 ${attemptsInTurn + 1}，实际 ${e.attempt}`);
        afterRetry = true;
        break;
      case "turn_end":
        need(e, "turn");
        // 允许零 attempt（§5 规则 1，2026-09-08 放宽）：turn_start 之后、发请求之前被 abort 的 turn 就是空的
        stack.pop();
        break;
      case "reply_end":
        need(e, "reply");
        // 允许零 turn：输入吸收之后轮首硬闸就命中（abort / deadline / max_iterations）
        if (e.turns !== turnsInReply) v.push(`#${e.seq} reply_end.turns=${e.turns}，实际 ${turnsInReply}`);
        stack.pop();
        break;
      case "agent_end":
        need(e, "agent");
        if (repliesInRun < 1) v.push(`#${e.seq} run 内没有 reply`);
        stack.pop();
        break;
      case "message_start":
      case "message_update":
      case "usage":
        need(e, "attempt");
        break;
      case "message_end":
        if (e.message.role === "assistant") need(e, "attempt");
        else if (e.message.role === "toolResult") {
          need(e, "turn");
          if (lastAttempt !== "landed") v.push(`#${e.seq} toolResult 出现在未落地的 attempt 之后（${lastAttempt}）`);
        } else {
          // 输入（user / harness）：在 reply 里、turn 之外
          need(e, "reply");
          pendingInput = true;
        }
        break;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        need(e, "turn");
        if (lastAttempt !== "landed") v.push(`#${e.seq} ${e.type} 出现在未落地的 attempt 之后（${lastAttempt}）`);
        break;
      case "compaction_start":
      case "compaction_end":
        // 轮首（reply 内）或撞窗应急（turn 内、两个 attempt 之间）
        if (top() !== "reply" && top() !== "turn") v.push(`#${e.seq} ${e.type} 应在 reply 或 turn 内，实际在 ${top() ?? "（空）"}`);
        break;
      default:
        break;
    }
  }
  if (stack.length > 0) v.push(`结束时还开着：${stack.join(">")}`);
  return v;
}

/* ─────────────── 辅助 ─────────────── */

function tool(name: string, execute: ModelTool["execute"]): ModelTool {
  return { kind: "model", name, label: name, description: name, parameters: { type: "object", properties: {} }, execute };
}

function collect(agent: Agent): AgentEvent[] {
  const events: AgentEvent[] = [];
  agent.subscribe((e) => {
    events.push(e);
  });
  return events;
}

function lifecycle(agent: Agent): LifecycleEvent[] {
  const seen: LifecycleEvent[] = [];
  agent.subscribeLifecycle((e) => {
    seen.push(e);
  });
  return seen;
}

/** 确定性判据面：去掉时序性观测事件。 */
function types(events: readonly AgentEvent[]): string[] {
  return events.map((e) => e.type).filter((t) => t !== "message_update" && t !== "tool_execution_update" && t !== "usage" && t !== "queue_update" && t !== "resource_changed");
}

/** 记录每次送模的 Context（深拷贝，之后的 push 影响不到它）。 */
function capturing(turns: ScriptedTurn[]): { fn: StreamFn; requests: Context[] } {
  const base = scriptedStreamFn(turns);
  const requests: Context[] = [];
  return {
    requests,
    fn: (m, c, o) => {
      requests.push(structuredClone(c));
      return base(m, c, o);
    },
  };
}

/** 先流出半截正文再以 retryable 错误收场：失败 attempt 的定稿有内容，才能证明它没被送回模型。 */
function partialThenError(text: string, code: string): ScriptedTurn {
  return [
    { type: "start" },
    { type: "text_start" },
    { type: "text_delta", text },
    { type: "error", error: { source: "provider", code: code as never, retryable: true, message: "限流" } },
  ];
}

const FAST_RETRY = { maxAttempts: 3, backoffMs: () => 0 };

/**
 * 循环事件外面那一层（2026-09-18，状态变化都有事件）：admission 放行时先不接活、再进 generating；
 * 收尾先回 idle、再恢复接活。四个都在 `prompt()` resolve 之前送达。
 */
const RUN_OPEN = ["availability_changed", "status_changed"] as const;
const RUN_CLOSE = ["status_changed", "availability_changed"] as const;

/* ─────────────── 场景 ─────────────── */

test("只有文本：一条 reply、一个 turn、一个 attempt，事件序列逐拍确定", async () => {
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("hi")]) });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(types(events)).toEqual([
    ...RUN_OPEN,
    "agent_start",
    "reply_start",
    "message_end", // user 输入，在 reply 里、turn 之前
    "turn_start",
    "attempt_start",
    "message_start",
    "message_end",
    "attempt_end",
    "turn_end",
    "reply_end",
    "agent_end",
    ...RUN_CLOSE,
  ]);
  const reply = events.find((e) => e.type === "reply_start");
  const turn = events.find((e) => e.type === "turn_start");
  expect(reply?.type === "reply_start" && reply.source).toBe("prompt");
  expect(turn?.type === "turn_start" && turn.cause).toBe("input");
  expect(turn?.type === "turn_start" && turn.turnId).toBe(`${r.runId}/1#1`);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.final?.stopReason).toBe("end_turn");
});

test("轮首 abort（turn 里）：turn_start 之后、发请求之前被中止 → 零 attempt 的 turn，配对仍成立（2026-09-08 放宽）", async () => {
  // 最朴素的生产路径就是用户 Ctrl-C 落在 turn_start 的 emit 期间；此前校验器要求「turn 内至少一个 attempt」，这一幕会被判红
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("hi")]) });
  const events = collect(agent);
  agent.subscribe((e) => {
    if (e.type === "turn_start") agent.abort("轮首中断");
  });
  const r = await agent.prompt("go");
  expect(r.outcome).toEqual({ kind: "aborted", reason: "轮首中断" });
  expect(validate(events)).toEqual([]);
  expect(types(events)).toEqual([...RUN_OPEN, "agent_start", "reply_start", "message_end", "turn_start", "turn_end", "reply_end", "agent_end", ...RUN_CLOSE]);
  const turnEnd = events.find((e) => e.type === "turn_end");
  expect(turnEnd?.type === "turn_end" && turnEnd.result.kind).toBe("aborted");
});

test("轮首 abort（reply 里）：输入吸收之后、第一个 turn 之前被中止 → 零 turn 的 reply，配对仍成立（2026-09-08 放宽）", async () => {
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("hi")]) });
  const events = collect(agent);
  agent.subscribe((e) => {
    if (e.type === "reply_start") agent.abort("还没开 turn 就停");
  });
  const r = await agent.prompt("go");
  expect(r.outcome).toEqual({ kind: "aborted", reason: "还没开 turn 就停" });
  expect(validate(events)).toEqual([]);
  expect(types(events)).toEqual([...RUN_OPEN, "agent_start", "reply_start", "message_end", "reply_end", "agent_end", ...RUN_CLOSE]);
  const replyEnd = events.find((e) => e.type === "reply_end");
  expect(replyEnd?.type === "reply_end" && replyEnd.turns).toBe(0);
});

test("轮首 deadline：输入吸收期间就超时 → 零 turn 的 reply，outcome error{timeout}，配对仍成立（2026-09-08 放宽）", async () => {
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("不该到")]), timeoutMs: 10 });
  const events = collect(agent);
  agent.subscribe(async (e) => {
    if (e.type === "message_end") await new Promise((r) => setTimeout(r, 40)); // 普通 listener 是被 await 的：拖过 deadline
  });
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "timeout" } });
  expect(validate(events)).toEqual([]);
  expect(types(events)).toEqual([...RUN_OPEN, "agent_start", "reply_start", "message_end", "reply_end", "agent_end", ...RUN_CLOSE]);
});

test("provider 不理会中止时，循环不等它（2026-11-18）：abort 之后这一轮照样以 aborted 收场，已经流出来的半截入账", async () => {
  let reached = (): void => {};
  const started = new Promise<void>((r) => (reached = r));
  const deaf: StreamFn = () => {
    const stream = new AssistantMessageEventStream();
    stream.push({ type: "start", partial: { role: "assistant", content: [], stopReason: "end_turn", usage: null } } as never);
    stream.push({ type: "text_delta", delta: "说到一半", partial: { role: "assistant", content: [{ type: "text", text: "说到一半" }], stopReason: "end_turn", usage: null } } as never);
    reached();
    return stream; // 之后再也不 push：不收尾、不理会 signal
  };
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: deaf });
  const running = agent.prompt("go");
  await started;
  await new Promise((r) => setTimeout(r, 10));
  agent.abort();
  const outcome = await Promise.race([running.then((r) => r.outcome.kind), new Promise((r) => setTimeout(() => r("still waiting"), 2_000))]);
  expect(outcome).toBe("aborted");
  const last = agent.state.messages.at(-1);
  expect(last?.role === "assistant" && last.stopReason).toBe("aborted");
  expect(JSON.stringify(last)).toContain("说到一半");
});

test("工具拿到所在的 run 与那一轮（2026-11-17）：ctx.runId 是这次 run 的 id、ctx.turnId 是发起调用的那一轮——业务工具拿它们给异步任务打标签，能对回观测", async () => {
  const seen: ToolExecutionContext[] = [];
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("done")]),
    tools: [
      tool("t", async (_params, ctx) => {
        seen.push(ctx);
        return toolOk("ok");
      }),
    ],
  });
  const events = collect(agent);
  const r = await agent.prompt("go");
  const turns = events.flatMap((e) => (e.type === "turn_start" ? [e.turnId] : []));
  expect(seen.map(({ runId, turnId, toolCallId }) => ({ runId, turnId, toolCallId }))).toEqual([{ runId: r.runId, turnId: turns[0]!, toolCallId: "c1" }]);
});

test("要工具：第二个 turn 的 cause 是 tool_use，工具事件与 toolResult 落在第一个 turn 里、attempt_end{landed} 之后", async () => {
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("done")]),
    tools: [tool("t", async () => toolOk("ok"))],
  });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  const causes = events.filter((e) => e.type === "turn_start").map((e) => (e.type === "turn_start" ? e.cause : ""));
  expect(causes).toEqual(["input", "tool_use"]);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.turns).toBe(2);
});

test("tool_execution_update 的订阅者抛错：不成 unhandled rejection，也不打断 run——工具结果照样入账、别的订阅者照收", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => {
    unhandled.push(e);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const t = tool("t", async (_params, ctx) => {
      ctx.onUpdate?.("half");
      return toolOk("ok");
    });
    const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("收尾")]), tools: [t] });
    agent.subscribe((e) => {
      if (e.type === "tool_execution_update") throw new Error("订阅者违约");
    });
    const events = collect(agent);
    const r = await agent.prompt("go");
    await new Promise((res) => setTimeout(res, 0));
    expect(r.outcome.kind).toBe("completed");
    expect(r.messages.some((m) => m.role === "toolResult" && m.content === "ok")).toBe(true);
    expect(events.some((e) => e.type === "tool_execution_update")).toBe(true);
    expect(validate(events)).toEqual([]);
    expect(unhandled).toEqual([]);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("transport 错误后成功：同一 turn 两个 attempt，中间恰好一个 retry_scheduled；失败 attempt 的半截正文留在 transcript、不送回模型", async () => {
  const { fn, requests } = capturing([partialThenError("半截", "rate_limit"), textTurn("ok")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, retryPolicy: FAST_RETRY });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(types(events).filter((t) => t === "turn_start")).toHaveLength(1);
  expect(types(events).filter((t) => t === "attempt_start")).toHaveLength(2);
  const retries = events.filter((e) => e.type === "retry_scheduled");
  expect(retries).toHaveLength(1);
  expect(retries[0]?.type === "retry_scheduled" && retries[0].attempt).toBe(2);
  // 账本里留着那次失败（事实要入账）……
  const failed = agent.messages.find((m) => m.role === "assistant" && m.stopReason === "error");
  expect(failed !== undefined && JSON.stringify(failed.content)).toContain("半截");
  // ……但第二次请求不含它（不是模型说过的话）
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1]!.messages)).not.toContain("半截");
});

test("运行态 idle 时归零：run 里重试过（retryCount 到过 2、iteration 到过 1），回到 idle 两者都是 0，不把上一个 run 的值带进空闲态", async () => {
  const { fn } = capturing([partialThenError("半截", "rate_limit"), textTurn("ok")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, retryPolicy: FAST_RETRY });
  const seen = { retryCount: 0, iteration: 0 };
  agent.subscribe(() => {
    seen.retryCount = Math.max(seen.retryCount, agent.state.retryCount);
    seen.iteration = Math.max(seen.iteration, agent.state.iteration);
  });
  await agent.prompt("go");
  expect(seen).toEqual({ retryCount: 2, iteration: 1 }); // 跑的时候确实非零——下面的 0 才有意义
  expect(agent.state.status).toBe("idle");
  expect(agent.state.retryCount).toBe(0);
  expect(agent.state.iteration).toBe(0);
});

test("持续 retryable 错误：一个 run 的请求总数 = maxAttempts，outcome 是那个错误", async () => {
  const { fn, requests } = capturing([errorTurn("rate_limit", "限流", true), errorTurn("rate_limit", "限流", true), errorTurn("rate_limit", "限流", true), textTurn("不该到")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, retryPolicy: FAST_RETRY });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "rate_limit" } });
  expect(validate(events)).toEqual([]);
  expect(requests).toHaveLength(FAST_RETRY.maxAttempts);
  expect(types(events).filter((t) => t === "attempt_start")).toHaveLength(3);
  expect(types(events).filter((t) => t === "retry_scheduled")).toHaveLength(2);
  const turnEnd = events.find((e) => e.type === "turn_end");
  expect(turnEnd?.type === "turn_end" && turnEnd.result.kind).toBe("failed");
});

test("backoff 中 abort：retryable 失败进入退避后 abort，run 在远小于 backoff 的时间内以 aborted 收场，不再发起 attempt", async () => {
  const { fn, requests } = capturing([errorTurn("rate_limit", "限流", true), textTurn("不该到")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, retryPolicy: { maxAttempts: 3, backoffMs: () => 5_000 } });
  const events = collect(agent);
  agent.subscribe((e) => {
    if (e.type === "retry_scheduled") agent.abort("测试");
  });
  const started = Date.now();
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("aborted");
  expect(Date.now() - started).toBeLessThan(500);
  expect(validate(events)).toEqual([]);
  expect(requests).toHaveLength(1); // 退避被打断，第二个 attempt 没有发起
  const turnEnd = events.find((e) => e.type === "turn_end");
  expect(turnEnd?.type === "turn_end" && turnEnd.result.kind).toBe("aborted");
  expect(agent.status).toBe("idle");
});

test("backoff 中 deadline：退避期间 run 超时，以 error{timeout} 收场，不等 backoff 走完", async () => {
  const { fn, requests } = capturing([errorTurn("rate_limit", "限流", true), textTurn("不该到")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, retryPolicy: { maxAttempts: 3, backoffMs: () => 5_000 }, timeoutMs: 20 });
  const events = collect(agent);
  const started = Date.now();
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "timeout" } });
  expect(Date.now() - started).toBeLessThan(500);
  expect(validate(events)).toEqual([]);
  expect(requests).toHaveLength(1);
});

test("abort 的 reason 一路带到 outcome：宿主传的字符串原样透传；裸 abort() 没有 reason；工具阶段与退避阶段两条路都带", async () => {
  // 工具阶段 abort
  let agent!: Agent;
  const t = tool("t", async () => {
    agent.abort("用户中断");
    return toolOk("ok");
  });
  agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("不该到")]), tools: [t] });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toEqual({ kind: "aborted", reason: "用户中断" });
  expect(validate(events)).toEqual([]);
  const end = events.find((e) => e.type === "agent_end");
  expect(end?.type === "agent_end" && end.outcome).toEqual({ kind: "aborted", reason: "用户中断" });
  const replyEnd = events.find((e) => e.type === "reply_end");
  expect(replyEnd?.type === "reply_end" && replyEnd.outcome).toEqual({ kind: "aborted", reason: "用户中断" });

  // 退避阶段 abort
  const { fn } = capturing([errorTurn("rate_limit", "限流", true), textTurn("不该到")]);
  const backing = new Agent({ model: FAKE_MODEL, streamFunction: fn, retryPolicy: { maxAttempts: 3, backoffMs: () => 5_000 } });
  backing.subscribe((e) => {
    if (e.type === "retry_scheduled") backing.abort("收到停止信号");
  });
  expect((await backing.prompt("go")).outcome).toEqual({ kind: "aborted", reason: "收到停止信号" });

  // 没给理由：outcome 不带 reason 字段
  let bare!: Agent;
  const t2 = tool("t", async () => {
    bare.abort();
    return toolOk("ok");
  });
  bare = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("不该到")]), tools: [t2] });
  expect((await bare.prompt("go")).outcome).toEqual({ kind: "aborted" });
});

test("agent_end 不是 idle barrier：监听器里 status 仍是 generating，prompt() resolve 才是 idle", async () => {
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("hi")]) });
  const seen = { statusAtEnd: null as string | null }; // 对象字段：闭包里的赋值不会被 TS 的控制流收窄吃掉
  agent.subscribe((e) => {
    if (e.type === "agent_end") seen.statusAtEnd = agent.status;
  });
  await agent.prompt("go");
  expect(seen.statusAtEnd).toBe("generating");
  expect(agent.status).toBe("idle");
});

test("撞窗应急后成功：同一 turn 的第二个 attempt，compaction_* 夹在两个 attempt 之间，不发 retry_scheduled", async () => {
  const big: Model = { ...FAKE_MODEL, capabilities: { contextWindow: 1_000_000 } };
  const { fn } = capturing([textTurn("first"), errorTurn("context_overflow", "prompt too long", false), textTurn("<summary>RECOVERED</summary>"), textTurn("ok")]);
  const agent = new Agent({ model: big, streamFunction: fn, compaction: { keepRecentTokens: 8_000 } });
  await mountBuiltinTools(agent);
  await agent.prompt("x".repeat(12_000));
  const events = collect(agent);
  const r = await agent.prompt("second");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(types(events).filter((t) => t === "turn_start")).toHaveLength(1);
  expect(types(events).filter((t) => t === "attempt_start")).toHaveLength(2);
  expect(types(events).filter((t) => t === "retry_scheduled")).toHaveLength(0);
  const seq = types(events);
  const firstEnd = seq.indexOf("attempt_end");
  const secondStart = seq.lastIndexOf("attempt_start");
  expect(seq.slice(firstEnd + 1, secondStart)).toEqual(["compaction_start", "compaction_end"]);
});

test("contextBeforeBuild block：attempt_end{blocked} → turn_end → reply_end → agent_end{aborted, reason}，配对由结构成立", async () => {
  const h = new HookRuntime();
  h.on("contextBeforeBuild", () => ({ decision: "block", reason: "DO_NOT_CALL_MODEL" }));
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("x")]), hooks: h });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toEqual({ kind: "aborted", reason: "DO_NOT_CALL_MODEL" });
  expect(validate(events)).toEqual([]);
  expect(types(events)).toEqual([...RUN_OPEN, "agent_start", "reply_start", "message_end", "turn_start", "attempt_start", "attempt_end", "turn_end", "reply_end", "agent_end", ...RUN_CLOSE]);
  const attemptEnd = events.find((e) => e.type === "attempt_end");
  expect(attemptEnd?.type === "attempt_end" && attemptEnd.result).toEqual({ kind: "blocked", reason: "DO_NOT_CALL_MODEL" });
});

test("工具执行中 abort：已跑完的工具结果保留，reply 以 aborted 收场，层层关门", async () => {
  let agent!: Agent;
  const t = tool("t", async () => {
    agent.abort("测试");
    return toolOk("ok");
  });
  agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("不该到")]), tools: [t] });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("aborted");
  expect(validate(events)).toEqual([]);
  expect(types(events).filter((t) => t === "turn_start")).toHaveLength(1);
});

test("run 超时：deadline 在工具阶段到了，reply 以 error{timeout} 收场，层层关门", async () => {
  const t = tool("t", async () => {
    await new Promise((r) => setTimeout(r, 40));
    return toolOk("ok");
  });
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("不该到")]), tools: [t], timeoutMs: 15 });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "timeout" } });
  expect(validate(events)).toEqual([]);
});

test("followUp：同一 run 两条 reply，第二条 source=follow_up、turn 序号从 1 重数", async () => {
  let agent!: Agent;
  const t = tool("t", async () => {
    await agent.followUp("跟进");
    return toolOk("ok");
  });
  agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("b"), textTurn("c")]), tools: [t] });
  const events = collect(agent);
  const r = await agent.prompt("开始");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  const sources = events.filter((e) => e.type === "reply_start").map((e) => (e.type === "reply_start" ? e.source : ""));
  expect(sources).toEqual(["prompt", "follow_up"]);
  const ids = events.filter((e) => e.type === "turn_start").map((e) => (e.type === "turn_start" ? e.turnId : ""));
  expect(ids).toEqual([`${r.runId}/1#1`, `${r.runId}/1#2`, `${r.runId}/2#1`]);
});

test("stop hook 注入：第二条 reply source=stop_hook，注入的 harness 消息在 reply_start 之后、turn_start 之前", async () => {
  const h = new HookRuntime();
  let asked = 0;
  h.on("stop", () => {
    asked += 1;
    return asked === 1 ? { decision: "block", reason: "还没完" } : undefined;
  });
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("a"), textTurn("b")]), hooks: h });
  const events = collect(agent);
  const r = await agent.prompt("开始");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  const sources = events.filter((e) => e.type === "reply_start").map((e) => (e.type === "reply_start" ? e.source : ""));
  expect(sources).toEqual(["prompt", "stop_hook"]);
  const seq = types(events);
  const second = seq.lastIndexOf("reply_start");
  expect(seq.slice(second, second + 3)).toEqual(["reply_start", "message_end", "turn_start"]);
});

test("中途说明的标记从流里带到 message_end 与 reply_end；stop hook 的 finalText 不含它；厂商没给标记的，带不带工具调用都不补", async () => {
  const labelled: ScriptedTurn = [
    { type: "start" },
    { type: "text_start", phase: "commentary" }, { type: "text_delta", text: "先查日志" }, { type: "text_end" },
    { type: "text_start", phase: "final_answer" }, { type: "text_delta", text: "是配置错了" }, { type: "text_end" },
    { type: "done", message: { role: "assistant", content: [{ type: "text", text: "先查日志", phase: "commentary" }, { type: "text", text: "是配置错了", phase: "final_answer" }], stopReason: "end_turn", usage: null } },
  ];
  const seen: string[] = [];
  const h = new HookRuntime();
  h.on("stop", (e) => void seen.push(e.finalText));
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([labelled]), hooks: h });
  const events = collect(agent);
  await agent.prompt("开始");
  expect(seen).toEqual(["是配置错了"]);
  expect(events.flatMap((e) => (e.type === "message_update" && e.delta.type === "text_start" ? [e.delta.phase] : []))).toEqual(["commentary", "final_answer"]);
  const end = events.find((e): e is Extract<AgentEvent, { type: "reply_end" }> => e.type === "reply_end")!;
  expect(end.final!.content).toEqual(labelled.at(-1)!.type === "done" ? (labelled.at(-1) as Extract<ProviderEvent, { type: "done" }>).message.content : []);

  const said: ScriptedTurn = [
    { type: "start" },
    { type: "done", message: { role: "assistant", content: [{ type: "text", text: "我查一下" }, { type: "tool_use", id: "c1", name: "nope", input: {} }], stopReason: "tool_use", usage: null } },
  ];
  const plain = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([said, textTurn("好了")]) });
  await plain.prompt("开始");
  const blocks = plain.state.messages.flatMap((m) => (m.role === "assistant" ? m.content.filter((b) => b.type === "text") : []));
  expect(blocks).toEqual([{ type: "text", text: "我查一下" }, { type: "text", text: "好了" }]);
});

test("steer：turn 还开着时插话 → 下一个 turn 的 cause 是 steer，插话的 message_end 在上一个 turn_end 之后", async () => {
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("第一轮"), textTurn("第二轮")]) });
  agent.subscribe((e) => {
    if (e.type === "message_end" && e.message.role === "assistant" && agent.state.iteration === 1) agent.steer("补充一句");
  });
  const events = collect(agent);
  const r = await agent.prompt("开始");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  const causes = events.filter((e) => e.type === "turn_start").map((e) => (e.type === "turn_start" ? e.cause : ""));
  expect(causes).toEqual(["input", "steer"]);
  expect(types(events).filter((t) => t === "reply_start")).toHaveLength(1);
});

test("shouldStopAfterTurn：reply 以 completed 收场、run 直接关门，不再 drain", async () => {
  const gate = new RunIntakeGate("a@1");
  gate.openRun("run:x");
  const events: AgentEvent[] = [];
  let seq = 0;
  const config: AgentLoopConfig = {
    model: FAKE_MODEL,
    runId: "run:x",
    convertToLlm: defaultConvertToLlm,
    getTools: () => [],
    knownToolNames: () => [],
    resolveTool: () => ({ ok: false, reason: "not_found" }),
    hooks: new HookRuntime(),
    hookContext: { origin: "model", hookId: "test" },
    permission: {
      authorize: () => ({ kind: "allow" }),
      ask: () => {
        throw new Error("不该 ask");
      },
    },
    maxIterations: 5,
    maxReplies: 10,
    retryPolicy: DEFAULT_RETRY_POLICY,
    compaction: { getStages: () => [] },
    workspace: process.cwd(),
    shouldStopAfterTurn: () => true,
    intake: {
      openTurn: (id) => gate.openTurn(id),
      closeTurn: async () => gate.closeTurn(),
      drainFollowUps: async () => gate.drainFollowUps(),
      tryCloseRun: async () => gate.tryCloseRun(),
      closeRun: () => void gate.closeRun(),
    },
  };
  const result = await runAgentLoop(
    [userMessage("go", "human")],
    { systemPrompt: null, promptMessages: [], messages: [], compaction: EMPTY_COMPACTION },
    config,
    async (e) => {
      events.push({ ...e, seq: seq++, at: 0 } as AgentEvent);
    },
    new AbortController().signal,
    scriptedStreamFn([textTurn("ok")]),
  );
  expect(result.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(gate.activeRunId).toBeNull();
});

test("工具轮不问 shouldStopAfterTurn / prepareNextTurn：tool_use / max_tokens 先短路，只有 end_turn 之后才问一次（review 2026-09-07，run-loop-layers.md §2.2）", async () => {
  const gate = new RunIntakeGate("a@1");
  gate.openRun("run:t");
  const events: AgentEvent[] = [];
  let seq = 0;
  const asked: number[] = [];
  const prepared: number[] = [];
  const t = tool("t", async () => toolOk("ok"));
  const config: AgentLoopConfig = {
    model: FAKE_MODEL,
    runId: "run:t",
    convertToLlm: defaultConvertToLlm,
    getTools: () => [t],
    knownToolNames: () => ["t"],
    resolveTool: (name) => (name === "t" ? { ok: true, tool: t } : { ok: false, reason: "not_found" }),
    hooks: new HookRuntime(),
    hookContext: { origin: "model", hookId: "test" },
    permission: {
      authorize: () => ({ kind: "allow" }),
      ask: () => {
        throw new Error("不该 ask");
      },
    },
    maxIterations: 5,
    maxReplies: 10,
    retryPolicy: DEFAULT_RETRY_POLICY,
    compaction: { getStages: () => [] },
    workspace: process.cwd(),
    shouldStopAfterTurn: (ctx) => {
      asked.push(ctx.iteration);
      return true;
    },
    prepareNextTurn: (ctx) => {
      prepared.push(ctx.iteration);
      return undefined;
    },
    intake: {
      openTurn: (id) => gate.openTurn(id),
      closeTurn: async () => gate.closeTurn(),
      drainFollowUps: async () => gate.drainFollowUps(),
      tryCloseRun: async () => gate.tryCloseRun(),
      closeRun: () => void gate.closeRun(),
    },
  };
  const result = await runAgentLoop(
    [userMessage("go", "human")],
    { systemPrompt: null, promptMessages: [], messages: [], compaction: EMPTY_COMPACTION },
    config,
    async (e) => {
      events.push({ ...e, seq: seq++, at: 0 } as AgentEvent);
    },
    new AbortController().signal,
    scriptedStreamFn([toolTurn("c1", "t", {}), toolTurn("c2", "t", {}), textTurn("done")]),
  );
  expect(result.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(events.filter((e) => e.type === "turn_start").length).toBe(3);
  expect(asked).toEqual([3]); // 两个工具轮都没问；第三轮落地 end_turn 才问
  expect(prepared).toEqual([]); // 叫停了就不换装
});

test("从 transcript 续跑：reply source=resume，没有输入的 message_end，直接 turn_start{input}", async () => {
  let agent!: Agent;
  const t = tool("t", async () => {
    agent.abort("先停");
    return toolOk("ok");
  });
  agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("续上了")]), tools: [t] });
  const first = await agent.prompt("开始");
  expect(first.outcome.kind).toBe("aborted");
  expect(agent.messages.at(-1)?.role).toBe("toolResult");
  const events = collect(agent);
  const r = await agent.continue();
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(types(events).slice(0, 6)).toEqual([...RUN_OPEN, "agent_start", "reply_start", "turn_start", "attempt_start"]);
  const reply = events.find((e) => e.type === "reply_start");
  expect(reply?.type === "reply_start" && reply.source).toBe("resume");
});

test("reply 数达上限且仍有待办：agent_end{error, max_replies}，待办经 [queue_returned] 交还；达上限但无待办 → completed", async () => {
  let agent!: Agent;
  const t = tool("t", async () => {
    await agent.followUp("跟进");
    return toolOk("ok");
  });
  agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), textTurn("b"), textTurn("不该到")]), tools: [t], maxReplies: 1 });
  const events = collect(agent);
  const seen = lifecycle(agent);
  const r = await agent.prompt("开始");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "max_replies" } });
  expect(validate(events)).toEqual([]);
  expect(types(events).filter((t) => t === "reply_start")).toHaveLength(1);
  const returned = seen.filter((e) => e.type === "notification" && e.message.includes("[queue_returned]"));
  expect(returned).toHaveLength(1);
  expect((returned[0] as { message: string }).message).toContain("followUp 1 条");
  expect(events.filter((e) => e.type === "input_returned")).toHaveLength(1);

  // 上限内、无待办：正常完成
  const quiet = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([textTurn("a")]), maxReplies: 1 });
  expect((await quiet.prompt("go")).outcome.kind).toBe("completed");
});

test("maxIterations 按 reply 计：第一条 reply 撞闸不影响同一 run 的下一条 reply", async () => {
  // 第一条 reply：工具循环两轮撞闸（maxIterations=2）。判据只看 outcome 与 turn 序号——撞闸的 reply 让 run 以 error 收场，这是现状语义
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([toolTurn("c1", "t", {}), toolTurn("c2", "t", {}), textTurn("不该到")]),
    tools: [tool("t", async () => toolOk("ok"))],
    maxIterations: 2,
  });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "max_iterations" } });
  expect(validate(events)).toEqual([]);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.turns).toBe(2);
});

/* ── 空转闸（2026-11-03 用户报：工具调用全被丢弃、状态还是「要工具」，循环一直转、始终没有回复） ── */

/** 参数里必须有字符串 `path`，没有就在执行前被拒（bad_params）。 */
function strictTool(name: string): ModelTool {
  return {
    ...tool(name, async () => toolOk("ok")),
    prepareArguments(raw: unknown) {
      if (typeof (raw as { path?: unknown }).path !== "string") throw new Error("path is required");
      return raw as Record<string, unknown>;
    },
  };
}

test(`工具调用连续 ${INVALID_TOOL_TURNS_LIMIT} 轮全部无效（点的都是不存在的工具）：停下、报 tool_not_found，不跑到迭代上限`, async () => {
  const script = Array.from({ length: INVALID_TOOL_TURNS_LIMIT }, (_, i) => toolTurn(`c${i}`, "nope", {}));
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([...script, textTurn("不该到")]),
    tools: [tool("t", async () => toolOk("ok"))],
  });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { source: "tool", code: "tool_not_found", retryable: false } });
  expect(validate(events)).toEqual([]);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.turns).toBe(INVALID_TOOL_TURNS_LIMIT);
});

test("无效里混着参数不合法 → 报 tool_bad_params；中间有一轮调用有效就重新数", async () => {
  const bad = (id: string): ScriptedTurn => toolTurn(id, "strict", {}); // 缺 path：执行前被拒
  const good = (id: string): ScriptedTurn => toolTurn(id, "strict", { path: "a" });
  const missing = (id: string): ScriptedTurn => toolTurn(id, "nope", {});
  const limit = INVALID_TOOL_TURNS_LIMIT;
  // 无效 limit-1 轮、有效一轮（归零）、再无效 limit 轮（前面参数不合法、最后一轮是工具不存在）→ 停在最后一轮；
  // 错误码按这几轮合起来判，不是只看最后一轮
  const script = [
    ...Array.from({ length: limit - 1 }, (_, i) => bad(`a${i}`)),
    good("g"),
    ...Array.from({ length: limit - 1 }, (_, i) => bad(`b${i}`)),
    missing("m"),
    textTurn("不该到"),
  ];
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn(script), tools: [strictTool("strict")] });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { source: "tool", code: "tool_bad_params" } });
  expect(validate(events)).toEqual([]);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.turns).toBe(2 * limit);
});

test("执行失败的调用不算无效：工具连着报错也照常往下跑", async () => {
  const script = Array.from({ length: INVALID_TOOL_TURNS_LIMIT + 1 }, (_, i) => toolTurn(`c${i}`, "t", {}));
  const agent = new Agent({
    model: FAKE_MODEL,
    streamFunction: scriptedStreamFn([...script, textTurn("done")]),
    tools: [tool("t", async () => ({ content: "boom", isError: true, metadata: null }))],
  });
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("completed");
});

test("stopReason 是 tool_use、消息里却没有工具调用：当场报 protocol，不再开下一轮", async () => {
  const empty: ScriptedTurn = [
    { type: "start" },
    { type: "text_start" },
    { type: "text_delta", text: "我来查一下" },
    { type: "text_end" },
    { type: "done", message: { role: "assistant", content: [{ type: "text", text: "我来查一下" }], stopReason: "tool_use", usage: null } },
  ];
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([empty, textTurn("不该到")]) });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { source: "provider", code: "protocol", retryable: false } });
  expect(validate(events)).toEqual([]);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.turns).toBe(1);
});

test("streamFn 抛出（违约）：折成 attempt_end{failed, internal}，层层关门，outcome error", async () => {
  const boom = (() => {
    throw new Error("STREAM_FN_EXPLODED");
  }) as unknown as StreamFn;
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: boom, timeoutMs: 5_000 });
  const events = collect(agent);
  const started = Date.now();
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "internal", message: "STREAM_FN_EXPLODED" } });
  expect(validate(events)).toEqual([]);
  expect(types(events)).toEqual([...RUN_OPEN, "agent_start", "reply_start", "message_end", "turn_start", "attempt_start", "message_start", "message_end", "attempt_end", "turn_end", "reply_end", "agent_end", ...RUN_CLOSE]);
  // deadline timer 已清：run 立刻收场，不等 timeoutMs
  expect(Date.now() - started).toBeLessThan(1_000);
  expect(agent.status).toBe("idle");
});

/* ── 2026-11-03 主循环修复（用户拍板「按推荐修」） ── */

function causes(events: readonly AgentEvent[]): string[] {
  return events.flatMap((e) => (e.type === "turn_start" ? [e.cause] : []));
}

test("落地消息 stopReason 是 end_turn、却带着工具调用：工具执行了就续一轮，结果回给模型（续轮判据与执行判据一致）", async () => {
  let ran = 0;
  const t = tool("t", async () => {
    ran += 1;
    return toolOk("RESULT");
  });
  const endTurnWithTool: ScriptedTurn = [
    { type: "start" },
    { type: "toolcall_start", toolCallId: "c1", name: "t" },
    { type: "toolcall_delta", argsText: "{}" },
    { type: "toolcall_end" },
    { type: "done", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "t", input: {} }], stopReason: "end_turn", usage: null } },
  ];
  const { fn, requests } = capturing([endTurnWithTool, textTurn("after")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn, tools: [t] });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(ran).toBe(1);
  expect(requests).toHaveLength(2); // 此前只有 1：工具跑了、结果入了账，模型却从没看到
  expect(JSON.stringify(requests[1]!.messages)).toContain("RESULT");
  expect(causes(events)).toEqual(["input", "tool_use"]);
});

test("end_turn 却带着无效工具调用：同样计入空转闸，连续 3 轮就停（不因续轮判据放宽而转到迭代上限）", async () => {
  expect(INVALID_TOOL_TURNS_LIMIT).toBe(3);
  const bogus = (id: string): ScriptedTurn => [
    { type: "start" },
    { type: "done", message: { role: "assistant", content: [{ type: "tool_use", id, name: "nope", input: {} }], stopReason: "end_turn", usage: null } },
  ];
  const script = Array.from({ length: INVALID_TOOL_TURNS_LIMIT + 2 }, (_, i) => bogus(`c${i}`));
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn(script), tools: [tool("t", async () => toolOk("ok"))], maxIterations: INVALID_TOOL_TURNS_LIMIT + 2 });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "tool_not_found" } });
  expect(validate(events)).toEqual([]);
  const end = events.find((e) => e.type === "reply_end");
  expect(end?.type === "reply_end" && end.turns).toBe(INVALID_TOOL_TURNS_LIMIT);
});

test("max_tokens 截断：续轮前追加一条 harness 来源的 user 消息，让模型从断点接着写、截在工具调用里就重发（此前续写请求以 assistant 半句结尾，没有任何指示）", async () => {
  const { fn, requests } = capturing([textTurn("前半句被截", "max_tokens"), textTurn("后半句")]);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: fn });
  const events = collect(agent);
  const r = await agent.prompt("go");
  expect(r.outcome.kind).toBe("completed");
  expect(validate(events)).toEqual([]);
  expect(causes(events)).toEqual(["input", "max_tokens"]);
  const second = requests[1]!.messages;
  expect(second.at(-2)?.role).toBe("assistant");
  expect(second.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: MAX_TOKENS_CONTINUATION }] });
  expect(agent.messages.filter((m) => m.role === "user").map((m) => (m as { source: string }).source)).toEqual(["human", "harness"]);
  expect(MAX_TOKENS_CONTINUATION).toContain("tool call");

  // 截断的那条里还有完整的工具调用：工具照常执行，提示排在工具结果之后
  const t = tool("t", async () => toolOk("RESULT"));
  const toolThenCut: ScriptedTurn = [
    { type: "start" },
    { type: "done", message: { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "t", input: {} }], stopReason: "max_tokens", usage: null } },
  ];
  const withTool = capturing([toolThenCut, textTurn("done")]);
  const agent2 = new Agent({ model: FAKE_MODEL, streamFunction: withTool.fn, tools: [t] });
  const events2 = collect(agent2);
  expect((await agent2.prompt("go")).outcome.kind).toBe("completed");
  expect(validate(events2)).toEqual([]);
  expect(agent2.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "user", "assistant"]);
  expect(withTool.requests[1]!.messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: MAX_TOKENS_CONTINUATION }] });
});

/** 吐半句就卡住的真 HTTP 服务：deadline / abort 必须经 signal 掐断真 fetch。 */
function stallingServer(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    port: 0,
    fetch() {
      const enc = new TextEncoder();
      const body = new ReadableStream({
        async start(c) {
          c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "hel" } }] })}\n\n`));
          await Bun.sleep(5_000);
          c.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
}

test("timeoutMs 到点：真 fetch 被 deadline 掐断，认成中止、不当网络错误重试，run 以 error{timeout} 收场；对照：调用方 abort 照旧是 aborted{reason}", async () => {
  const server = stallingServer();
  try {
    const model: Model = { provider: "p", id: "m", api: "openai-completions", capabilities: { contextWindow: 100_000 } };
    const streams = createProviderStreams(openAiDialect({ baseUrl: `http://localhost:${server.port}` }));
    const agent = new Agent({ model, streamFunction: (m, c, o) => streams.stream(m, c, o), timeoutMs: 300, retryPolicy: FAST_RETRY });
    const events = collect(agent);
    const r = await agent.prompt("go");
    expect(r.outcome).toMatchObject({ kind: "error", error: { code: "timeout" } });
    expect(validate(events)).toEqual([]);
    expect(events.filter((e) => e.type === "retry_scheduled")).toHaveLength(0); // 此前：network 可重试，重试到上限
    expect(events.flatMap((e) => (e.type === "attempt_end" ? [e.result.kind] : []))).toEqual(["aborted"]);

    const caller = new Agent({ model, streamFunction: (m, c, o) => streams.stream(m, c, o), retryPolicy: FAST_RETRY });
    const callerEvents = collect(caller);
    setTimeout(() => caller.abort("user"), 300);
    expect((await caller.prompt("go")).outcome).toEqual({ kind: "aborted", reason: "user" });
    expect(callerEvents.filter((e) => e.type === "retry_scheduled")).toHaveLength(0);
  } finally {
    server.stop(true);
  }
});

test("deadline 的 signal 装的是 AbortReason（run-timeout）：只认 AbortError 的 provider 也认得出被中止", async () => {
  let seen: unknown;
  const waits: Dialect = {
    api: "fake",
    async *request(_m, _c, o): AsyncGenerator<ProviderEvent> {
      yield { type: "start" };
      await new Promise<void>((r) => o?.signal?.addEventListener("abort", () => r(), { once: true }));
      seen = o?.signal?.reason;
      yield { type: "error", error: agentError("provider", "aborted", "请求被中止", false) };
    },
  };
  const streams = createProviderStreams(waits);
  const agent = new Agent({ model: FAKE_MODEL, streamFunction: (m, c, o) => streams.stream(m, c, o), timeoutMs: 30 });
  const r = await agent.prompt("go");
  expect(r.outcome).toMatchObject({ kind: "error", error: { code: "timeout" } });
  expect(seen).toBeInstanceOf(AbortReason);
  expect((seen as AbortReason).reason).toBe(ABORT_REASON.runTimeout);
});

test("signal 已中止时 provider 仍报可重试错误（没认出中止）：不排重试、不发 retry_scheduled，直接按中止 / 超时收场", async () => {
  const lying = (): Dialect => ({
    api: "fake",
    async *request(_m, _c, o): AsyncGenerator<ProviderEvent> {
      yield { type: "start" };
      await new Promise<void>((r) => o?.signal?.addEventListener("abort", () => r(), { once: true }));
      yield { type: "error", error: agentError("provider", "network", "socket closed") }; // retryable
    },
  });
  const a = createProviderStreams(lying());
  const aborted = new Agent({ model: FAKE_MODEL, streamFunction: (m, c, o) => a.stream(m, c, o), retryPolicy: FAST_RETRY });
  const abortedEvents = collect(aborted);
  setTimeout(() => aborted.abort("user"), 20);
  expect((await aborted.prompt("go")).outcome).toEqual({ kind: "aborted", reason: "user" });
  expect(validate(abortedEvents)).toEqual([]);
  expect(abortedEvents.filter((e) => e.type === "retry_scheduled")).toHaveLength(0);

  const d = createProviderStreams(lying());
  const timed = new Agent({ model: FAKE_MODEL, streamFunction: (m, c, o) => d.stream(m, c, o), retryPolicy: FAST_RETRY, timeoutMs: 20 });
  const timedEvents = collect(timed);
  expect((await timed.prompt("go")).outcome).toMatchObject({ kind: "error", error: { code: "timeout" } });
  expect(validate(timedEvents)).toEqual([]);
  expect(timedEvents.filter((e) => e.type === "retry_scheduled")).toHaveLength(0);
});

test("服务端要求的等待（retryAfterMs）：退避取 max(自己的退避, 服务端要求)，服务端那份封顶 60s", async () => {
  const delayFor = async (retryAfterMs: number | undefined, backoff: number): Promise<number> => {
    const failing: ScriptedTurn = [
      { type: "start" },
      { type: "error", error: { source: "provider", code: "rate_limit", retryable: true, message: "slow down", ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } },
    ];
    const agent = new Agent({ model: FAKE_MODEL, streamFunction: scriptedStreamFn([failing, textTurn("不该到")]), retryPolicy: { maxAttempts: 2, backoffMs: () => backoff } });
    let delay = -1;
    agent.subscribe((e) => {
      if (e.type === "retry_scheduled") {
        delay = e.delayMs;
        agent.abort("看完就停"); // 不真等
      }
    });
    await agent.prompt("go");
    return delay;
  };
  expect(await delayFor(7_000, 0)).toBe(7_000);
  expect(await delayFor(50, 100)).toBe(100);
  expect(await delayFor(600_000, 0)).toBe(MAX_SERVER_RETRY_DELAY_MS);
  expect(await delayFor(undefined, 250)).toBe(250);
});
