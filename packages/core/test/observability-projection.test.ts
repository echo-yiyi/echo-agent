import { test, expect, describe } from "bun:test";
import { FakeClock } from "../src/schedule/clock.ts";
import { MAX_PROJECTED_THINKING_BYTES, MODEL_RETRY, TOOL_PARSE, loopFactDescriptor, projectLoopFact, type LoopFact, type LoopFactBody } from "../src/loop/observe.ts";
import { decide } from "../src/observability/decision.ts";
import { MAX_PROJECTED_TEXT_BYTES, estimatePayloadBytes } from "../src/observability/projection.ts";
import { projectCompactionFact } from "../src/compaction/observe.ts";
import { INPUT_USER_PROMPT_SUBMIT, projectAgentFact } from "../src/agent-observe.ts";
import { factSinkToThread, noopFactSink, type CapabilityFactDescriptor, type CapabilityFactSink, type ObservationFactScope } from "../src/observability/fact-sink.ts";
import { freezeSinkIdentity, ingestFact, ingestFactFailure } from "../src/observability/thread-host.ts";
import { InMemoryCanonicalObservationStore } from "../src/observability/store.ts";
import { ObservationIdentityError } from "../src/observability/identity.ts";
import { ObservationSequencer, type ObservationIngest } from "../src/observability/sequencer.ts";
import { OBSERVATION_SYNC_LIMITS, type ObservationCapturePolicy, type ObservationOwner, type ObservationRecordKind } from "../src/observability/types.ts";

// 执行节点上的事实投影（循环 / 压缩 / Agent 自身），以及 descriptor → Sequencer 这条
// 唯一 adapter 的失败语义（投影抛错 / scope 失败 / 身份超长 → hole + gap 或构造期拒，绝不静默丢、绝不击穿 no-throw）。

/**
 * 循环探针在节点上交出的事实；`at` 由探针补，这里按序号给一个确定的时刻。
 * 只约束 `kind`（事实名拼错编译不过），载荷放宽：夹具里的消息是故意不完整的最小形状，载荷对不对由投影断言验。
 */
const fact = (n: number, body: { kind: LoopFactBody["kind"] } & Record<string, unknown>): LoopFact => ({ runId: "run:t", ...body, at: 1_000 + n }) as unknown as LoopFact;

/**
 * 测试里的探针：主线程那一半（`factSinkToThread`：scope 供给 + 投影）直接接观测线程那一半（`ingestFact`：物化 + 摘要 + offer），
 * 只省掉线程之间那一跳（结构化拷贝由 createEcho 的端到端测试覆盖）。身份在构造期冻结，与 `ObservationRuntime.capabilitySink` 同一个函数。
 */
function sinkInto<T>(
  seq: ObservationIngest,
  descriptor: CapabilityFactDescriptor<T>,
  opts: { runtimeId?: string; runtimeGeneration?: string; capturePolicy?: ObservationCapturePolicy; owner?: ObservationOwner; scope?: () => ObservationFactScope } = {},
): CapabilityFactSink<T> {
  const ctx = {
    runtimeId: opts.runtimeId ?? "rt",
    runtimeGeneration: opts.runtimeGeneration ?? "g",
    sink: freezeSinkIdentity(opts.owner ?? { status: "not-applicable" }, descriptor.instrumentation),
  };
  return factSinkToThread(descriptor, {
    capturePolicy: opts.capturePolicy ?? "metadata",
    now: () => 0,
    ...(opts.scope === undefined ? {} : { scope: opts.scope }),
    handoff: {
      fact: (_at, scope, projection) => ingestFact(seq, ctx, { scope, projection }),
      failed: (_at, runId) => ingestFactFailure(seq, runId),
    },
  });
}

/** gap 只有在 run.accepted 成功、RunIndex 已建立之后才挂 runId（2026-08-27 review P0），所以要先建 run。 */
async function establishRun(seq: ObservationSequencer, runId: string, runtimeId = "rt", generation = "g", capturePolicy = "metadata"): Promise<void> {
  await seq.appendBoundary({
    lane: "boundary",
    occurredAt: 1_000,
    kind: "event",
    name: "run.accepted",
    scope: { runtimeId, runId },
    correlation: {},
    generation: { runtime: generation },
    owner: { status: "not-applicable" },
    instrumentation: { name: "t", version: "1" },
    attributes: {},
    body: {
      header: {
        runId,
        source: { kind: "user" },
        runtimeId,
        agentId: "a",
        agentInstanceId: "a#1",
        sessionId: "main",
        runtimeGeneration: generation,
        capturePolicy,
        acceptedAt: 1_000,
      },
    },
  } as never);
}

function sequencerWith(capturePolicy: "metadata" | "content" = "metadata"): { seq: ObservationSequencer; clock: FakeClock } {
  const clock = new FakeClock(0);
  const seq = new ObservationSequencer({ runtimeId: "rt", runtimeGeneration: "g", capturePolicy, store: new InMemoryCanonicalObservationStore(), clock });
  return { seq, clock };
}


describe("循环事实逐 kind 固定投影（metadata 档）", () => {
  const landed = { role: "assistant", content: [], stopReason: "end_turn", usage: null, at: 1 } as never;
  const cases: [LoopFact, ObservationRecordKind, string][] = [
    [fact(1, { kind: "loop_started" }), "event", "agent.loop.started"],
    [fact(2, { kind: "reply_started", replyId: "r/1", source: "prompt" }), "span_start", "reply.execute"],
    [fact(3, { kind: "turn_started", turnId: "r/1#1", replyId: "r/1", cause: "input", tools: ["echo"], inputs: ["in-1"] }), "span_start", "turn.execute"],
    [fact(4, { kind: "attempt_started", turnId: "r/1#1", attempt: 1 }), "span_start", "attempt.execute"],
    [fact(5, { kind: "generation_started" }), "span_start", "model.generate"],
    [fact(6, { kind: "message_committed", message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "end_turn", usage: null, at: 1 } as never }), "span_end", "model.generate"],
    [fact(7, { kind: "message_committed", message: { role: "user", content: [{ type: "text", text: "q" }], at: 1 } as never }), "event", "agent.message.appended"],
    [fact(8, { kind: "tool_started", toolCallId: "c1", toolName: "echo", params: { text: "x" } }), "span_start", "tool.execute"],
    [fact(9, { kind: "tool_ended", toolCallId: "c1", toolName: "echo", result: { content: "ok", isError: false, metadata: null } }), "span_end", "tool.execute"],
    [fact(10, { kind: "attempt_ended", turnId: "r/1#1", attempt: 1, result: { kind: "landed", message: landed } }), "span_end", "attempt.execute"],
    [fact(11, { kind: "turn_ended", turnId: "r/1#1", result: { kind: "landed", message: landed }, toolResultCount: 0 }), "span_end", "turn.execute"],
    [fact(12, { kind: "decision", decision: decide({ point: MODEL_RETRY, outcome: "retry", reason: "retryable", attrs: { errorCode: "rate_limit", attempt: 2, maxAttempts: 3, delayMs: 10 } }) }), "event", "decision"],
    [fact(13, { kind: "usage", usage: { inputTokens: 3, outputTokens: 4 } }), "event", "model.usage"],
    [fact(14, { kind: "reply_ended", replyId: "r/1", outcome: { kind: "completed" }, hasFinal: true, turns: 1 }), "span_end", "reply.execute"],
    [fact(15, { kind: "loop_ended", outcome: { kind: "completed" } }), "event", "agent.loop.ended"],
  ];
  for (const [f, kind, name] of cases) {
    test(`${f.kind} → ${kind} ${name}`, () => {
      const p = projectLoopFact(f, "metadata")!;
      expect(p.kind).toBe(kind);
      expect(p.name).toBe(name);
      expect(p.occurredAt).toBe(f.at);
    });
  }

  test("压缩与 Agent 自身的事实走各自的 descriptor，产出的仍是同一套记录名", () => {
    const start = projectCompactionFact({ kind: "compaction_started", reason: "auto", startedAt: 1_009, runId: "run:t", at: 1_009 }, "metadata")!;
    expect([start.kind, start.name]).toEqual(["span_start", "context.compact"]);
    const end = projectCompactionFact(
      {
        kind: "compaction_ended",
        reason: "auto",
        startedAt: 1_009,
        compaction: { spans: [{ from: 0, to: 2, summary: "s" }], clearedBefore: 0 } as never,
        stages: ["summary"],
        results: [{ stage: "clear", result: "no_change" }, { stage: "summary", result: "applied" }],
        contextTokens: 12,
        runId: "run:t",
        at: 1_010,
      },
      "metadata",
    )!;
    expect([end.kind, end.name, end.attributes]).toEqual(["span_end", "context.compact", { reason: "auto", changed: true }]);
    // 每个阶段的结局是标识，metadata 档就带
    expect((end.body as { stageResults?: unknown }).stageResults).toEqual([{ stage: "clear", result: "no_change" }, { stage: "summary", result: "applied" }]);
    expect(JSON.stringify(end.body)).not.toContain('"summary":"s"'); // metadata 档只有摘要字数，没有正文
    const res = projectAgentFact({ kind: "resource_changed", change: { kind: "tool", action: "added", name: "x", source: "test" }, at: 1_013 }, "metadata")!;
    expect([res.kind, res.name, res.attributes, res.body]).toEqual(["event", "agent.resource.changed", { kind: "tool", action: "added", source: "test" }, { kind: "tool", action: "added", name: "x", source: "test" }]);
    const q = projectAgentFact({ kind: "queue_updated", queue: "inbox", size: 2, at: 1_014 }, "metadata")!;
    expect([q.kind, q.name, q.body]).toEqual(["event", "agent.queue.updated", { queue: "inbox", size: 2 }]);
    expect(projectCompactionFact({ kind: "compaction_started", reason: "auto", startedAt: 1, runId: "run:t", at: 1 }, "off")).toBeNull();
    expect(projectAgentFact({ kind: "queue_updated", queue: "inbox", size: 2, at: 1 }, "off")).toBeNull();
  });

  test("model.usage 带缓存命中的输入（provider 报了才有，没报不编 0）", () => {
    const hit = projectLoopFact(fact(1, { kind: "usage", usage: { inputTokens: 100, outputTokens: 5, cachedInputTokens: 80 } }), "metadata")!;
    expect(hit.body).toEqual({ inputTokens: 100, outputTokens: 5, cachedInputTokens: 80 });
    const none = projectLoopFact(fact(2, { kind: "usage", usage: { inputTokens: 100, outputTokens: 5 } }), "metadata")!;
    expect(none.body).toEqual({ inputTokens: 100, outputTokens: 5 });
  });

  test("输入与执行对得上（2026-11-05）：turn 记引出它的 inputId、输入的三种去向、方言丢掉的工具调用——标识 metadata 档就记，参数原文只在 content 档", () => {
    const turn = projectLoopFact(fact(1, { kind: "turn_started", turnId: "r/1#2", replyId: "r/1", cause: "steer", tools: [], inputs: ["in-a", "in-b"] }), "metadata")!;
    expect([turn.attributes.inputCount, (turn.body as { inputs: string[] }).inputs]).toEqual([2, ["in-a", "in-b"]]);
    const appended = projectLoopFact(fact(2, { kind: "message_committed", message: { role: "user", source: "steer", inputId: "in-a", content: [{ type: "text", text: "别删" }], at: 1 } as never }), "metadata")!;
    expect((appended.body as { inputId?: string }).inputId).toBe("in-a");

    const args = '{"path":"a.ts","content":"secret';
    const dropped = {
      kind: "decision",
      decision: decide({ point: TOOL_PARSE, outcome: "reject", reason: "bad_json", attrs: { code: "tool_call_dropped", argsChars: args.length, toolName: "write" }, links: { toolCallId: "c9" }, note: args }),
    } as const;
    const meta = projectLoopFact(fact(3, dropped), "metadata")!;
    expect([meta.kind, meta.name, meta.scope.toolCallId, meta.attributes]).toEqual([
      "event",
      "decision",
      "c9",
      { code: "tool_call_dropped", argsChars: 32, toolName: "write", point: "tool.parse", outcome: "reject", reason: "bad_json" },
    ]);
    expect(JSON.stringify(meta.body)).not.toContain("secret"); // 参数是正文：metadata 档不带
    expect((projectLoopFact(fact(3, dropped), "content")!.body as { note?: string }).note).toBe(args);

    const accepted = projectAgentFact({ kind: "input_accepted", inputId: "in-a", channel: "steer", runId: "run:t", turnId: "r/1#1", at: 1 }, "metadata")!;
    expect([accepted.name, accepted.attributes]).toEqual(["agent.input.accepted", { inputId: "in-a", channel: "steer", runId: "run:t", turnId: "r/1#1" }]);
    expect(projectAgentFact({ kind: "input_returned", inputId: "in-b", channel: "followUp", reason: "run 结束", at: 1 }, "metadata")!.name).toBe("agent.input.returned");
    // 被 userPromptSubmit 拦下的输入：input.userPromptSubmit 决定点的拒绝（2026-12-01 起取代 agent.input.blocked）
    const blocked = projectAgentFact({ kind: "decision", decision: decide({ point: INPUT_USER_PROMPT_SUBMIT, outcome: "reject", reason: "blocked", by: "hook", attrs: { channel: "human", inputId: "in-c" } }), at: 1 }, "metadata")!;
    expect([blocked.name, blocked.attributes]).toEqual(["decision", { channel: "human", inputId: "in-c", point: "input.userPromptSubmit", outcome: "reject", reason: "blocked", by: "hook" }]);
  });

  test("压缩失败：阶段名是标识 metadata 档就记，第三方阶段的错误消息只在 content 档进 body", () => {
    const failed = { kind: "compaction_failed", reason: "overflow", stage: "summary", message: "model said: <context text>", runId: "run:t", at: 1_020 } as const;
    const meta = projectCompactionFact(failed, "metadata")!;
    expect([meta.kind, meta.name, meta.attributes]).toEqual(["event", "context.compact.failed", { reason: "overflow", stage: "summary" }]);
    expect(JSON.stringify(meta.body)).not.toContain("<context text>");
    expect((projectCompactionFact(failed, "content")!.body as Record<string, unknown>).message).toBe("model said: <context text>");
    // 不带 stage：整条流水线跑完没有一段改动上下文
    expect(projectCompactionFact({ kind: "compaction_failed", reason: "auto", message: "no compaction stage changed the context", runId: "run:t", at: 1 }, "metadata")!.attributes).toEqual({ reason: "auto" });
  });

  test("off 档一律不生成；流式片段不逐条成记录，生成 / 工具结束那条带汇总（2026-12-08，两档都带）", () => {
    expect(projectLoopFact(fact(1, { kind: "loop_started" }), "off")).toBeNull();
    const done = fact(2, {
      kind: "message_committed",
      message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop", usage: null, at: 2 } as never,
      stream: { chunks: 7, firstChunkAt: 1_234 },
    });
    for (const policy of ["metadata", "content"] as const) {
      const body = projectLoopFact(done, policy)!.body as Record<string, unknown>;
      expect([body.streamChunks, body.firstChunkAt], policy).toEqual([7, 1_234]);
    }
    const ended = fact(3, { kind: "tool_ended", toolCallId: "c", toolName: "subagent", result: { content: "ok", isError: false, metadata: null }, progressUpdates: 472 });
    expect((projectLoopFact(ended, "metadata")!.body as Record<string, unknown>).progressUpdates).toBe(472);
    const quiet = fact(4, { kind: "tool_ended", toolCallId: "c", toolName: "bash", result: { content: "ok", isError: false, metadata: null }, progressUpdates: 0 });
    expect((projectLoopFact(quiet, "metadata")!.body as Record<string, unknown>).progressUpdates).toBeUndefined();
  });

  test("metadata 只出尺寸与计数，不出正文；content 才带 params / text / result", () => {
    const start = fact(1, { kind: "tool_started", toolCallId: "c1", toolName: "echo", params: { text: "secret-text" } });
    const meta = projectLoopFact(start, "metadata")!.body as Record<string, unknown>;
    expect(JSON.stringify(meta)).not.toContain("secret-text");
    expect(typeof meta.argsBytes).toBe("number");
    const full = projectLoopFact(start, "content")!.body as Record<string, unknown>;
    expect(full.params).toEqual({ text: "secret-text" });

    const end = fact(2, { kind: "tool_ended", toolCallId: "c1", toolName: "echo", result: { content: "result-body", isError: false, metadata: { k: 1 } } });
    const metaEnd = projectLoopFact(end, "metadata")!.body as Record<string, unknown>;
    expect(JSON.stringify(metaEnd)).not.toContain("result-body");
    expect(metaEnd.resultChars).toBe(11);
    expect(metaEnd.hasMetadata).toBe(true);
    expect((projectLoopFact(end, "content")!.body as Record<string, unknown>).content).toBe("result-body");
  });

  test("循环以 error 收场：metadata 带 code/source/retryable，不带 message；content 才带", () => {
    const e = fact(1, { kind: "loop_ended", outcome: { kind: "error", error: { source: "provider", code: "rate_limit", retryable: true, message: "429 secret" } } });
    const meta = projectLoopFact(e, "metadata")!;
    expect(meta.attributes).toEqual({ status: "error", errorCode: "rate_limit", errorSource: "provider" });
    expect(JSON.stringify(meta.body)).not.toContain("429 secret");
    expect((projectLoopFact(e, "content")!.body as Record<string, unknown>).errorMessage).toBe("429 secret");
  });

  test("descriptor 与 projector 是同一份投影：loopFactDescriptor.project === projectLoopFact", () => {
    expect(loopFactDescriptor.project).toBe(projectLoopFact);
  });
});

describe("投影的通用预算工具（observability/projection.ts）", () => {
  test("payload 估算：超过同步上限只标 truncated 并给 lower bound；坏 shape 也不抛", () => {
    const big = estimatePayloadBytes({ s: "x".repeat(OBSERVATION_SYNC_LIMITS.maxCanonicalDraftBytes) });
    expect(big.payloadTruncated).toBe(true);
    expect(big.payloadBytes).toBe(OBSERVATION_SYNC_LIMITS.maxCanonicalDraftBytes);
    const bad = estimatePayloadBytes({ n: NaN });
    expect(bad.payloadTruncated).toBe(true);
    expect(estimatePayloadBytes({ a: 1 })).toEqual({ payloadBytes: 7, payloadTruncated: false }); // {"a":1}
  });
});

describe("descriptor → Sequencer：身份在构造期钉住，超预算 / 坏身份成 gap 而不是静默收下", () => {
  const descriptorFor = (body: unknown): CapabilityFactDescriptor<unknown> => ({
    instrumentation: { name: "t", version: "1" },
    project: () => ({ kind: "event", name: "big", occurredAt: 1, scope: {}, attributes: {}, body }),
  });

  async function verdict(body: unknown): Promise<"accepted" | "gap"> {
    const { seq, clock } = sequencerWith("content");
    sinkInto(seq, descriptorFor(body), { capturePolicy: "content" }).offer({});
    clock.advance(1_000);
    await seq.idle();
    return seq.committedRecords().some((r) => r.name === "observation.gap") ? "gap" : "accepted";
  }

  test("超同步预算的 body（65,248）→ gap；预算内 → accepted", async () => {
    expect(await verdict({ s: "x".repeat(65_248) })).toBe("gap");
    expect(await verdict({ ok: 1 })).toBe("accepted");
  });

  test("超长 instrumentation.name：构造期拒（ObservationIdentityError），不会每条都成 gap", () => {
    const oversized: CapabilityFactDescriptor<unknown> = {
      instrumentation: { name: "x".repeat(5_000), version: "1" },
      project: () => ({ kind: "event", name: "small", occurredAt: 1, scope: {}, attributes: {}, body: { ok: 1 } }),
    };
    const { seq } = sequencerWith();
    expect(() => sinkInto(seq, oversized)).toThrow(ObservationIdentityError);
  });

  test("构造后再改 descriptor.instrumentation.name：用的是构造期冻结的副本，不受影响", async () => {
    const mutable = { name: "t", version: "1" };
    const d: CapabilityFactDescriptor<unknown> = {
      instrumentation: mutable,
      project: () => ({ kind: "event", name: "small", occurredAt: 1, scope: {}, attributes: {}, body: { ok: 1 } }),
    };
    const { seq, clock } = sequencerWith();
    const sink = sinkInto(seq, d);
    mutable.name = "x".repeat(9_000);
    sink.offer({});
    clock.advance(1_000);
    await seq.idle();
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["small"]);
    expect(seq.committedRecords()[0]?.instrumentation).toEqual({ name: "t", version: "1" });
  });

  test("超长 owner.entryId 同样在构造期拒", () => {
    const { seq } = sequencerWith();
    const owner = { status: "known", entryId: "x".repeat(5_000), entryGeneration: "1", via: "assembly" } as const;
    expect(() => sinkInto(seq, descriptorFor({ ok: 1 }), { owner })).toThrow(ObservationIdentityError);
  });

  test("9,000 字节 subject：随 fact 一起量，成 gap", async () => {
    const withSubject: CapabilityFactDescriptor<unknown> = {
      instrumentation: { name: "t", version: "1" },
      project: () => ({ kind: "event", name: "small", occurredAt: 1, scope: {}, attributes: {}, body: { ok: 1 }, subject: { kind: "k", id: "x".repeat(9_000) } }),
    };
    const { seq, clock } = sequencerWith();
    sinkInto(seq, withSubject).offer({});
    clock.advance(1_000);
    await seq.idle();
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
  });

  test("合法 subject 随记录落库", async () => {
    const d: CapabilityFactDescriptor<unknown> = {
      instrumentation: { name: "t", version: "1" },
      project: () => ({ kind: "event", name: "ok", occurredAt: 1, scope: {}, attributes: {}, body: {}, subject: { kind: "memory", id: "people/alice" } }),
    };
    const { seq, clock } = sequencerWith();
    sinkInto(seq, d).offer({});
    clock.advance(1_000);
    await seq.idle();
    expect(seq.committedRecords()[0]?.subject).toEqual({ kind: "memory", id: "people/alice" });
  });

  test("noop sink 永不抛；descriptor 的 name / attributes / body / instrumentation / owner 原样进 canonical record", async () => {
    type Fact = { op: "write"; path: string; chars: number };
    const descriptor: CapabilityFactDescriptor<Fact> = {
      instrumentation: { name: "echo.memory", version: "1" },
      project: (f, policy) => ({
        kind: "event",
        name: "memory.mutation.committed",
        occurredAt: 5,
        scope: {},
        attributes: { operation: f.op },
        body: policy === "content" ? { chars: f.chars, path: f.path } : { chars: f.chars },
      }),
    };
    expect(() => noopFactSink<Fact>().offer({ op: "write", path: "p", chars: 1 })).not.toThrow();
    const { seq, clock } = sequencerWith();
    const owner = { status: "known", entryId: "echo:memory", entryGeneration: "1", via: "assembly" } as const;
    sinkInto(seq, descriptor, { owner, scope: () => ({ agentId: "a1" }) }).offer({ op: "write", path: "people/alice.md", chars: 12 });
    clock.advance(1_000);
    await seq.idle();
    const [rec] = seq.committedRecords();
    expect(rec?.name).toBe("memory.mutation.committed");
    expect(rec?.kind).toBe("event");
    expect(rec?.attributes).toEqual({ operation: "write" });
    expect(rec?.body).toEqual({ chars: 12 });
    expect(rec?.scope).toEqual({ runtimeId: "rt", agentId: "a1" });
    expect(rec?.instrumentation).toEqual({ name: "echo.memory", version: "1" });
    expect(rec?.owner).toEqual(owner);
    expect(JSON.stringify(rec)).not.toContain("alice"); // metadata 档没有 path
  });
});

describe("descriptor.project 抛错：canonical 路径必须留 hole + gap（2026-08-27 review P1）", () => {
  const boom = (): CapabilityFactDescriptor<unknown> => ({
    instrumentation: { name: "t", version: "1" },
    project: () => {
      throw new Error("projection boom");
    },
  });

  async function offerThrough(scope?: () => { runId?: string }, establish?: string): Promise<{ seq: ObservationSequencer }> {
    const { seq, clock } = sequencerWith();
    if (establish !== undefined) await establishRun(seq, establish);
    sinkInto(seq, boom(), scope === undefined ? {} : { scope }).offer({});
    clock.advance(1_000);
    await seq.idle();
    return { seq };
  }

  test("review 复现：投影抛错不再只剩一条诊断，committed 里有 observation.gap", async () => {
    const { seq } = await offerThrough();
    // 修复前实测：diagnostics=["observation_fact_dropped"]、committed=0、canonicalGapCount=0
    expect(seq.health().capture.canonicalGapCount).toBe(1);
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
  });

  test("gap body 恰好覆盖失败身份那一个 seq，reason 归 encoding_error", async () => {
    const { seq } = await offerThrough();
    const gap = seq.committedRecords()[0]!;
    const body = gap.body as { afterSeq: number; beforeSeq: number; dropped: number; reason: string };
    expect(body.dropped).toBe(1);
    expect(body.reason).toBe("encoding_error");
    expect(body.beforeSeq - body.afterSeq).toBe(2); // 中间恰好盖住 1 个 seq
    expect(gap.seq).toBe(body.beforeSeq);
  });

  test("gap 挂在调用时刻的 runId 上——scope 供给在 project 之前读", async () => {
    const { seq } = await offerThrough(() => ({ runId: "run-7" }), "run-7");
    expect(seq.committedRecords()[0]?.scope.runId).toBe("run-7");
  });

  test("scope 供给自己抛错也不吞掉 gap，只是没有 runId", async () => {
    const { seq } = await offerThrough(() => {
      throw new Error("scope boom");
    });
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
    expect(seq.committedRecords()[0]?.scope.runId).toBeUndefined();
  });

  test("project 返回 null 是正常省略，不产生 gap", async () => {
    const { seq, clock } = sequencerWith();
    sinkInto(seq, { instrumentation: { name: "t", version: "1" }, project: () => null }).offer({});
    clock.advance(1_000);
    await seq.idle();
    expect(seq.health().capture.canonicalGapCount).toBe(0);
    expect(seq.committedRecords()).toEqual([]);
  });
});

describe("content 档的工具载荷在投影时就按预算收（2026-09-14）：注定超预算的整份不交给观测线程", () => {
  const big = "x".repeat(200_000);
  const bigObject = { rows: Array.from({ length: 4_000 }, (_, i) => ({ i, text: "y".repeat(20) })) };

  test("工具结果：正文截到预算内并标 resultTruncated，放不进的 metadata 不带、标 metadataOmitted；穿过 Sequencer 是记录不是缺口", async () => {
    const end = fact(1, { kind: "tool_ended", toolCallId: "c1", toolName: "echo", result: { content: big, isError: false, metadata: bigObject } });
    const body = projectLoopFact(end, "content")!.body as Record<string, unknown>;
    expect((body.content as string).length).toBeLessThanOrEqual(MAX_PROJECTED_TEXT_BYTES);
    expect(body.resultTruncated).toBe(true);
    expect(body.metadata).toBeUndefined();
    expect(body.metadataOmitted).toBe(true);
    expect(body.resultChars).toBe(200_000); // 原始尺寸照记
    // 小的照原样
    const small = projectLoopFact(fact(2, { kind: "tool_ended", toolCallId: "c2", toolName: "echo", result: { content: "ok", isError: false, metadata: { k: 1 } } }), "content")!.body as Record<string, unknown>;
    expect([small.content, small.metadata, small.resultTruncated, small.metadataOmitted]).toEqual(["ok", { k: 1 }, undefined, undefined]);

    const { seq, clock } = sequencerWith("content");
    await establishRun(seq, "run:t", "rt", "g", "content");
    sinkInto(seq, loopFactDescriptor, { capturePolicy: "content" }).offer(end);
    clock.advance(1_000);
    await seq.idle();
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["run.accepted", "tool.execute"]);
  });

  test("工具参数、tool_use 的 input：结构化的放不进就不带（标 omitted）", () => {
    const start = projectLoopFact(fact(1, { kind: "tool_started", toolCallId: "c1", toolName: "echo", params: { text: big } }), "content")!.body as Record<string, unknown>;
    expect([start.params, start.paramsOmitted, start.argsTruncated]).toEqual([undefined, true, true]);
    void bigObject;

    const message = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "a", name: "t", input: { q: 1 } },
        { type: "tool_use", id: "b", name: "t", input: { text: big } },
        { type: "tool_use", id: "c", name: "t", input: { q: 3 } },
      ],
      stopReason: "tool_use",
      usage: null,
      at: 1,
    };
    const generate = projectLoopFact(fact(4, { kind: "message_committed", message: message as never }), "content")!.body as Record<string, unknown>;
    // 第一个放不进之后的一律不带：不为每一块都试一遍编码
    expect(generate.toolUseBlocks).toEqual([
      { id: "a", name: "t", input: { q: 1 } },
      { id: "b", name: "t", inputOmitted: true },
      { id: "c", name: "t", inputOmitted: true },
    ]);
  });
});

describe("循环事实的投影自己也在同步预算内（2026-08-27 review P1）", () => {
  /** 只暴露 length 与下标的 content：数一数投影到底碰了多少个 block。 */
  function countingBlocks(total: number, make: (i: number) => unknown): { blocks: never; reads: () => number } {
    let reads = 0;
    // target 必须真是数组：`messageBody()` 先过 `Array.isArray()` 才认这条 content
    const proxy = new Proxy(
      [] as unknown[],
      {
        get(t, k) {
          if (k === "length") return total;
          if (typeof k === "string" && /^\d+$/.test(k)) {
            reads += 1;
            return make(Number(k));
          }
          return Reflect.get(t, k);
        },
      },
    );
    return { blocks: proxy as never, reads: () => reads };
  }

  const assistantEnd = (content: unknown): LoopFact =>
    fact(1, { kind: "message_committed", message: { role: "assistant", content, stopReason: "end_turn", usage: null, at: 1 } });

  test("metadata 档：50 万个 tool_use 只走有界扫描，不建中间数组", () => {
    const { blocks, reads } = countingBlocks(500_000, (i) => ({ type: "tool_use", id: `c${i}`, name: "t", input: { i } }));
    const body = projectLoopFact(assistantEnd(blocks), "metadata")!.body as Record<string, unknown>;
    // 修复前：整条 content 被遍历 + toolUsesOf() 建 50 万项数组，只为取 .length
    expect(reads()).toBeLessThanOrEqual(1_024);
    expect(body.contentBlocks).toBe(500_000);
    expect(body.contentTruncated).toBe(true);
    expect(body.contentBlocksScanned).toBe(1_024);
    expect(body.toolUses).toBe(1_024); // 已扫描范围内的计数，truncated 标志已说明它不是全量
  });

  test("metadata 档不产生正文：textChars 是计数，body 里没有 text", () => {
    const { blocks } = countingBlocks(2_000, () => ({ type: "text", text: "x".repeat(1_000) }));
    const body = projectLoopFact(assistantEnd(blocks), "metadata")!.body as Record<string, unknown>;
    expect(body.text).toBeUndefined();
    expect(body.textChars).toBe(1_024 * 1_000);
  });

  test("content 档：正文按上限截断并标 textTruncated，不做无界拼接", () => {
    const { blocks, reads } = countingBlocks(500_000, () => ({ type: "text", text: "x".repeat(1_000) }));
    const body = projectLoopFact(assistantEnd(blocks), "content")!.body as Record<string, unknown>;
    expect(reads()).toBeLessThanOrEqual(1_024);
    expect((body.text as string).length).toBe(MAX_PROJECTED_TEXT_BYTES);
    expect(body.textTruncated).toBe(true);
    expect(body.contentTruncated).toBe(true);
  });

  test("content 档只扫一遍：同一个 block 不被读第二次", () => {
    const { blocks, reads } = countingBlocks(10, (i) => (i % 2 === 0 ? { type: "text", text: "ab" } : { type: "tool_use", id: `c${i}`, name: "t", input: {} }));
    const body = projectLoopFact(assistantEnd(blocks), "content")!.body as Record<string, unknown>;
    // 修复前：metadata 两遍（textOf + toolUsesOf）+ content 再两遍 = 40 次下标读
    expect(reads()).toBe(10);
    expect(body.text).toBe("ababababab");
    expect((body.toolUseBlocks as unknown[]).length).toBe(5);
  });

  test("没超上限时不标 truncated，计数与正文都是全量", () => {
    const body = projectLoopFact(assistantEnd([{ type: "text", text: "hi" }, { type: "tool_use", id: "c", name: "t", input: {} }]), "content")!.body as Record<string, unknown>;
    expect(body.contentTruncated).toBeUndefined();
    expect(body.textTruncated).toBeUndefined();
    expect(body.textChars).toBe(2);
    expect(body.toolUses).toBe(1);
    expect(body.text).toBe("hi");
  });

  test("非 assistant message 的 body 同样有界（agent.message.appended）", () => {
    const { blocks, reads } = countingBlocks(500_000, () => ({ type: "text", text: "y" }));
    const e = fact(2, { kind: "message_committed", message: { role: "user", content: blocks, at: 1 } });
    const body = projectLoopFact(e, "metadata")!.body as Record<string, unknown>;
    expect(reads()).toBeLessThanOrEqual(1_024);
    expect(body.contentTruncated).toBe(true);
    expect(body.chars).toBe(1_024);
  });

  test("string content 也按上限截断", () => {
    const e = fact(3, { kind: "message_committed", message: { role: "user", content: "z".repeat(200_000), at: 1 } });
    const body = projectLoopFact(e, "content")!.body as Record<string, unknown>;
    expect(body.chars).toBe(200_000); // 计数是全量（读 .length 是 O(1)）
    expect((body.text as string).length).toBe(MAX_PROJECTED_TEXT_BYTES);
    expect(body.textTruncated).toBe(true);
  });
});

describe("scope 供给失败不许静默丢 run 归属（2026-08-27 review P1）", () => {
  const okDescriptor: CapabilityFactDescriptor<unknown> = {
    instrumentation: { name: "t", version: "1" },
    project: () => ({ kind: "event", name: "fine", occurredAt: 1, scope: {}, attributes: {}, body: { ok: 1 } }),
  };

  async function offerWithScope(scope: () => never | object, establish?: string): Promise<{ seq: ObservationSequencer; threw: boolean }> {
    const { seq, clock } = sequencerWith();
    if (establish !== undefined) await establishRun(seq, establish);
    const sink = sinkInto(seq, okDescriptor, { scope: scope as () => Record<string, string> });
    let threw = false;
    try {
      sink.offer({});
    } catch {
      threw = true;
    }
    clock.advance(1_000);
    await seq.idle();
    return { seq, threw };
  }

  test("review 复现①：scope() 抛错不再被当成 `{}` 正常记成 runtime-scoped，而是开 gap", async () => {
    // 修复前实测：gaps=0、diags=[]，事实照记，原 run 仍可能显示 complete
    const { seq, threw } = await offerWithScope(() => {
      throw new Error("scope boom");
    });
    expect(threw).toBe(false);
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
    expect(seq.health().capture.canonicalGapCount).toBe(1);
  });

  test("review 复现②：scope 是 Proxy 时 offer() 不许抛出——值取自 descriptor，get trap 根本不执行", async () => {
    // 修复前：读取 callScope.runId 那行在外层 try 之外，get trap 一抛就击穿 never-throw 契约。
    // 现在值取自 descriptor，这个 trap 没有被调用的机会，事实照常记下且 runId 是 descriptor 的真值。
    let getCalls = 0;
    const hostile = new Proxy(
      { runId: "r1" },
      {
        get(_t, k) {
          getCalls += 1;
          if (k === "runId") throw new Error("runId trap");
          return undefined;
        },
      },
    );
    const { seq, threw } = await offerWithScope(() => hostile, "r1");
    expect(threw).toBe(false);
    expect(getCalls).toBe(0);
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["run.accepted", "fine"]);
    expect(seq.committedRecords().find((r) => r.name === "fine")?.scope.runId).toBe("r1");
  });

  test("getOwnPropertyDescriptor trap 抛错的 scope：offer() 仍不抛，开 runtime-scoped gap", async () => {
    const hostile = new Proxy(
      { runId: "r1" },
      {
        getOwnPropertyDescriptor(): never {
          throw new Error("descriptor trap");
        },
      },
    );
    const { seq, threw } = await offerWithScope(() => hostile);
    expect(threw).toBe(false);
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
    expect(seq.committedRecords()[0]?.scope.runId).toBeUndefined(); // 连键集都读不出来才退成 runtime-scoped
  });

  test("review 复现③：scope() 返回 null / undefined 也是失败，不再落回「没配供给」那条合法路径", async () => {
    // 修复前实测：records=["fine"]、gaps=0、diags=[]——和「只有没配供给才是合法空 scope」这句注释打架
    for (const empty of [null, undefined]) {
      const { seq } = await offerWithScope(() => empty as unknown as Record<string, string>);
      expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
    }
    // 要表达「这条事实确实没有 scope」，供给必须显式返回 {}
    const { seq } = await offerWithScope(() => ({}));
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["fine"]);
  });

  test("坏字段不连坐好字段：runId 合法时 gap 一律挂对 run（review P1 的四种输入）", async () => {
    const accessor = { runId: "run-9" };
    Object.defineProperty(accessor, "sessionId", { get: () => "s", enumerable: true, configurable: true });
    const nonEnum = { runId: "run-9" };
    Object.defineProperty(nonEnum, "sessionId", { value: "s", enumerable: false, configurable: true });
    const symbolKey = { runId: "run-9", [Symbol("s")]: 1 };
    const cases: Record<string, unknown>[] = [{ runId: "run-9", nope: "x" }, accessor, nonEnum, symbolKey];
    for (const bad of cases) {
      const { seq } = await offerWithScope(() => bad as Record<string, string>, "run-9");
      const gap = seq.committedRecords().find((r) => r.name === "observation.gap")!;
      expect(gap.name).toBe("observation.gap");
      expect(gap.scope.runId).toBe("run-9");
    }
  });

  test("scope 里别的字段坏了、runId 还好：gap 仍挂到正确的 run 上", async () => {
    const { seq } = await offerWithScope(() => ({ runId: "run-9", sessionId: 123 }) as unknown as Record<string, string>, "run-9");
    const gap = seq.committedRecords().find((r) => r.name === "observation.gap")!;
    expect(gap.name).toBe("observation.gap");
    expect(gap.scope.runId).toBe("run-9");
  });

  test("连 runId 都读不出来才退成 runtime-scoped gap", async () => {
    const { seq } = await offerWithScope(() => new Map([["runId", "run-9"]]) as unknown as Record<string, string>);
    const gap = seq.committedRecords()[0]!;
    expect(gap.name).toBe("observation.gap");
    expect(gap.scope.runId).toBeUndefined();
  });

  test("未登记键 / class 实例一律判失败，不被洗成空 scope", async () => {
    class Scoped {
      runId = "run-1";
    }
    for (const bad of [{ nope: "x" }, new Scoped()]) {
      const { seq } = await offerWithScope(() => bad as unknown as Record<string, string>);
      expect(seq.committedRecords().map((r) => r.name)).toEqual(["observation.gap"]);
    }
  });

  test("正常 scope 仍照走，不产生 gap", async () => {
    const { seq } = await offerWithScope(() => ({ runId: "run-1", sessionId: "s1" }), "run-1");
    expect(seq.committedRecords().map((r) => r.name)).toEqual(["run.accepted", "fine"]);
    expect(seq.committedRecords().find((r) => r.name === "fine")?.scope.runId).toBe("run-1");
  });
});

describe("content 档正文按整条 fact 的剩余预算截断（2026-08-27 review P2）", () => {
  const assistantText = (chars: number, ch = "x"): LoopFact =>
    fact(1, { kind: "message_committed", message: { role: "assistant", content: [{ type: "text", text: ch.repeat(chars) }], stopReason: "end_turn", usage: null, at: 1 } });

  /** 穿过 Sequencer：committed 里是记录本身而不是 observation.gap。 */
  async function throughSequencer(e: LoopFact): Promise<{ accepted: boolean; truncated: boolean }> {
    const { seq, clock } = sequencerWith("content");
    await establishRun(seq, e.runId, "rt", "g", "content");
    sinkInto(seq, loopFactDescriptor, { capturePolicy: "content" }).offer(e);
    clock.advance(1_000);
    await seq.idle();
    const rec = seq.committedRecords().find((r) => r.name !== "run.accepted");
    const body = rec?.body as Record<string, unknown> | undefined;
    return { accepted: rec?.name === "model.generate", truncated: body?.textTruncated === true };
  }

  test("review 复现的三个点：40k 不截、50k / 60k / 70k 截断后仍落得进库", async () => {
    // 修复前实测：50,000 accepted、60,000 dropped、70,000 被 projector 截断后照样 dropped
    expect(await throughSequencer(assistantText(40_000))).toEqual({ accepted: true, truncated: false });
    expect(await throughSequencer(assistantText(50_000))).toEqual({ accepted: true, truncated: true }); // 50k > 预算，如实标 truncated
    expect(await throughSequencer(assistantText(60_000))).toEqual({ accepted: true, truncated: true });
    expect(await throughSequencer(assistantText(70_000))).toEqual({ accepted: true, truncated: true });
  });

  test("textTruncated:true 的记录必须真能落库——这是这条修复的判据", async () => {
    for (const n of [MAX_PROJECTED_TEXT_BYTES + 1, 200_000, 2_000_000]) {
      expect(await throughSequencer(assistantText(n))).toEqual({ accepted: true, truncated: true });
    }
  });

  test("最坏转义（控制字符 6 字节/单位）与多字节字符也过得去，不靠 ASCII 侥幸", async () => {
    for (const ch of ["", "中", "\u{1f600}"]) {
      expect((await throughSequencer(assistantText(200_000, ch))).accepted).toBe(true);
    }
  });

  test("正文截断按 canonical 字节算，不是 code unit", () => {
    const control = projectLoopFact(assistantText(200_000, ""), "content")!.body as Record<string, unknown>;
    // 每个控制字符最坏占 6 字节，所以留下的 code unit 数远少于字节预算
    expect((control.text as string).length).toBeLessThanOrEqual(MAX_PROJECTED_TEXT_BYTES / 6);
    const ascii = projectLoopFact(assistantText(200_000), "content")!.body as Record<string, unknown>;
    expect((ascii.text as string).length).toBe(MAX_PROJECTED_TEXT_BYTES);
  });
});

describe("代理区必须成对看（2026-08-27 review P1）", () => {
  const assistantText = (chars: number, ch: string): LoopFact =>
    fact(1, { kind: "message_committed", message: { role: "assistant", content: [{ type: "text", text: ch.repeat(chars) }], stopReason: "end_turn", usage: null, at: 1 } });

  async function throughSequencer(e: LoopFact): Promise<boolean> {
    const { seq, clock } = sequencerWith("content");
    await establishRun(seq, e.runId, "rt", "g", "content");
    sinkInto(seq, loopFactDescriptor, { capturePolicy: "content" }).offer(e);
    clock.advance(1_000);
    await seq.idle();
    return seq.committedRecords().find((r) => r.name !== "run.accepted")?.name === "model.generate";
  }

  test("孤立 surrogate 不许击穿落库保证——JSON.stringify 把它转义成 6 字节", async () => {
    // 修复前：所有 surrogate code unit 一律按 3 字节算，孤立的实际占 6；低估直接导致
    // projectedTextLength=16384、textTruncated=true、accepted=0
    for (const ch of ["\ud800", "\udc00", "\udbff", "\udfff"]) {
      expect(JSON.stringify(ch).length).toBe(8); // "\udXXX" 加两个引号：确认前提没变
      expect(await throughSequencer(assistantText(200_000, ch))).toBe(true);
    }
  });

  test("孤立 surrogate 按 6 字节记：留下的 code unit 数是预算的六分之一", () => {
    const body = projectLoopFact(assistantText(200_000, "\ud800"), "content")!.body as Record<string, unknown>;
    expect((body.text as string).length).toBe(Math.floor(MAX_PROJECTED_TEXT_BYTES / 6));
  });

  test("合法代理对按 4 字节记且整体推进，截断不会把一对切成孤立 surrogate", () => {
    const body = projectLoopFact(assistantText(200_000, "\u{1f600}"), "content")!.body as Record<string, unknown>;
    const text = body.text as string;
    expect(text.length % 2).toBe(0); // 每个 emoji 两个 code unit，切在对中间就会是奇数
    expect(/[\ud800-\udbff]$/.test(text)).toBe(false); // 结尾不是落单的高代理
    expect(text.length).toBe(Math.floor(MAX_PROJECTED_TEXT_BYTES / 4) * 2);
  });

  test("高代理紧跟非低代理时按孤立算，不误当成对", async () => {
    // "\ud800a" 里的 \ud800 是孤立的（后面不是低代理），必须按 6 记
    const body = projectLoopFact(assistantText(100_000, "\ud800a"), "content")!.body as Record<string, unknown>;
    const text = body.text as string;
    // 每两个 code unit 花 6 + 1 = 7 字节
    expect(text.length).toBe(Math.floor(MAX_PROJECTED_TEXT_BYTES / 7) * 2);
    expect(await throughSequencer(assistantText(100_000, "\ud800a"))).toBe(true);
  });
});

// 思考是**事实**，不是产品功能：模型这一轮想没想、想了多少、其中几块被抹、能不能回放，
// 都是已经发生的事。上一版 `summarizeContent` 只认 text / tool_use，thinking 块连扫描都没进——
// contentBlocks 算着它、别的字段一个都不提它，读者看不出少了什么，更看不出少的是思考。
describe("thinking 块进摘要（事实不因预算而丢）", () => {
  const assistant = (content: unknown): LoopFact =>
    fact(1, { kind: "message_committed", message: { role: "assistant", content, stopReason: "end_turn", usage: null, at: 1 } });
  const bodyOf = (e: LoopFact, policy: "metadata" | "content"): Record<string, unknown> =>
    projectLoopFact(e, policy)!.body as Record<string, unknown>;

  test("metadata 档：计数出得来，正文一个字都不出", () => {
    const body = bodyOf(assistant([{ type: "thinking", thinking: "secret-thought", signature: "reasoning_content" }, { type: "text", text: "hi" }]), "metadata");
    expect(body.thinkingBlocks).toBe(1);
    expect(body.thinkingChars).toBe("secret-thought".length);
    expect(body.textChars).toBe(2);
    expect(JSON.stringify(body)).not.toContain("secret-thought");
    expect(body.thinking).toBeUndefined();
  });

  test("没有思考的消息照样写出这两个字段：读者不必拿 contentBlocks 去减", () => {
    const body = bodyOf(assistant([{ type: "text", text: "hi" }]), "metadata");
    expect(body.thinkingBlocks).toBe(0);
    expect(body.thinkingChars).toBe(0);
    expect(body.thinkingRedacted).toBeUndefined(); // 罕见项按需出现，不给每条记录挂恒零
  });

  test("被抹掉的块：没有正文，但存在本身是事实——thinkingChars 看不出它，thinkingRedacted 能", () => {
    const body = bodyOf(assistant([{ type: "thinking", thinking: "", redacted: true, signature: "reasoning_content" }]), "metadata");
    expect(body.thinkingBlocks).toBe(1);
    expect(body.thinkingChars).toBe(0);
    expect(body.thinkingRedacted).toBe(1);
  });

  test("content 档：思考正文单独成字段，不和回答混在一起", () => {
    const body = bodyOf(assistant([{ type: "thinking", thinking: "想了想" }, { type: "text", text: "答案" }]), "content");
    expect(body.thinking).toBe("想了想");
    expect(body.text).toBe("答案");
  });

  test("长思考挤不掉回答：思考封顶半份、回答拿剩下的，两边各自标 truncated 且合计不超总预算", () => {
    const body = bodyOf(
      assistant([
        { type: "thinking", thinking: "T".repeat(MAX_PROJECTED_TEXT_BYTES * 2) },
        { type: "text", text: "A".repeat(MAX_PROJECTED_TEXT_BYTES * 2) },
      ]),
      "content",
    );
    const thinking = body.thinking as string;
    const text = body.text as string;
    expect(thinking.length).toBe(MAX_PROJECTED_THINKING_BYTES);
    expect(text.length).toBe(MAX_PROJECTED_TEXT_BYTES - MAX_PROJECTED_THINKING_BYTES);
    expect(body.thinkingTruncated).toBe(true);
    expect(body.textTruncated).toBe(true);
    // 合计必须落在总预算内：超了整条记录穿不过 Sequencer，那才是把事实全丢光
    expect(thinking.length + text.length).toBeLessThanOrEqual(MAX_PROJECTED_TEXT_BYTES);
  });

  test("没有思考时回答仍拿整份预算：不为不存在的块预留额度", () => {
    const body = bodyOf(assistant([{ type: "text", text: "A".repeat(MAX_PROJECTED_TEXT_BYTES * 2) }]), "content");
    expect((body.text as string).length).toBe(MAX_PROJECTED_TEXT_BYTES);
  });

  test("agent.message.appended：user 消息不挂这两个恒零字段", () => {
    const body = bodyOf(fact(1, { kind: "message_committed", message: { role: "user", content: [{ type: "text", text: "q" }], at: 1 } }), "metadata");
    expect(body.thinkingBlocks).toBeUndefined();
    expect(body.thinkingChars).toBeUndefined();
  });

  test("思考的回放判据不丢（2026-12-08）：signature 去重进摘要（两档都记），被抹掉的块计数", () => {
    const m = assistant([
      { type: "thinking", thinking: "", signature: "reasoning_text", redacted: true },
      { type: "thinking", thinking: "想一下", signature: "reasoning_text" },
      { type: "text", text: "答" },
    ]);
    for (const policy of ["metadata", "content"] as const) {
      const body = bodyOf(m, policy);
      expect([body.thinkingSignatures, body.thinkingRedacted], policy).toEqual([["reasoning_text"], 1]);
    }
  });

  test("摘要被截断时整份内容块另存成 JSON 正文 blob（2026-12-08）：完整正文不再靠逐条的流式片段保住", () => {
    const long = assistant([{ type: "thinking", thinking: "T".repeat(MAX_PROJECTED_TEXT_BYTES) }, { type: "text", text: "A".repeat(MAX_PROJECTED_TEXT_BYTES) }]);
    const p = projectLoopFact(long, "content")!;
    expect((p.body as Record<string, unknown>).textTruncated).toBe(true);
    expect(p.jsonBlobs?.fullContent).toEqual((long as unknown as { message: { content: unknown } }).message.content);
    // 没截断不多存；metadata 档从不存
    expect(projectLoopFact(assistant([{ type: "text", text: "短" }]), "content")!.jsonBlobs).toBeUndefined();
    expect(projectLoopFact(long, "metadata")!.jsonBlobs).toBeUndefined();
  });
});
