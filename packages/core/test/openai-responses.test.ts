// OpenAI Responses 方言 + openai provider 里走它的那几款的契约门。
// 全程假 fetch（喂 SSE 字符串），零网络、零 key。**它证明的是请求体长什么样、流翻译得对不对，证明不了真端点接受它**
// ——真端点的证据是 2026-12-08 那一轮真 key 实测（决策记录 2026-12-07-openai-responses-dialect）；实测抓到的线上形状照抄成了这里的夹具。

import { test, expect, jest } from "bun:test";
import { openaiResponsesDialect, OPENAI_RESPONSES_API } from "../src/provider/openai-responses.ts";
import { openaiProvider, OPENAI_COMPLETIONS_API, STREAM_IDLE_TIMEOUT_MS } from "../src/provider/openai.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { Models } from "../src/provider/models.ts";
import type { Model, ThinkingLevel } from "../src/provider/types.ts";
import type { AssistantMessage, Context, ProviderMessage } from "../src/messages.ts";
import type { ProviderEvent } from "../src/events.ts";
import { AbortReason } from "../src/errors.ts";

const provider = openaiProvider();
const SOL = provider.getModels().find((m) => m.id === "gpt-5.6-sol")!;
const TERRA = provider.getModels().find((m) => m.id === "gpt-5.6-terra")!;
const LUNA = provider.getModels().find((m) => m.id === "gpt-5.6-luna")!;
/** 与 `SOL` 对应的来源三元组：回放判「同源」看的就是它。 */
const ORIGIN = { provider: "openai", api: "openai-responses", model: "gpt-5.6-sol" } as const;
const CTX: Context = { systemPrompt: "你是测试员", messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }], tools: [] };

/** 照真端点的样子：每个事件一行 `event:`、一行 `data:`。 */
function sse(events: { type: string; [field: string]: unknown }[]): string {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}
type Call = { url: string; body: Record<string, unknown>; headers: Record<string, string> };
function fakeFetch(...responses: (() => Response)[]): { fn: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  let i = 0;
  const fn = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
    const make = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return make!();
  }) as typeof fetch;
  return { fn, calls };
}
async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}
const dialect = (fn: typeof fetch) => openaiResponsesDialect({ baseUrl: "https://x/v1", fetchFn: fn });
const doneOf = (events: ProviderEvent[]) => (events.at(-1) as Extract<ProviderEvent, { type: "done" }>).message;
const errorOf = (events: ProviderEvent[]) => (events.at(-1) as Extract<ProviderEvent, { type: "error" }>).error;

/* 流里的事件，照官方 streaming events 参考的形状 */
const created = { type: "response.created", response: { id: "resp_1", status: "in_progress" } };
const added = (output_index: number, item: Record<string, unknown>) => ({ type: "response.output_item.added", output_index, item });
const itemDone = (output_index: number, item: Record<string, unknown>) => ({ type: "response.output_item.done", output_index, item });
const textDelta = (output_index: number, delta: string) => ({ type: "response.output_text.delta", item_id: "msg_1", output_index, content_index: 0, delta });
const summaryDelta = (output_index: number, summary_index: number, delta: string) => ({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", output_index, summary_index, delta });
const argsDelta = (output_index: number, delta: string) => ({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index, delta });
const argsDone = (output_index: number, args: string) => ({ type: "response.function_call_arguments.done", item_id: "fc_1", output_index, arguments: args });
const completed = (usage?: Record<string, unknown>) => ({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: usage ?? null } });
const incomplete = (reason: string | null, usage?: Record<string, unknown>) => ({
  type: "response.incomplete",
  response: { id: "resp_1", status: "incomplete", incomplete_details: reason === null ? null : { reason }, usage: usage ?? null },
});
const failed = (error: { code: string; message: string } | null) => ({ type: "response.failed", response: { id: "resp_1", status: "failed", error } });
const message = (text?: string) => ({ id: "msg_1", type: "message", role: "assistant", content: text === undefined ? [] : [{ type: "output_text", text, annotations: [] }] });
const reasoning = (id: string, summary: string[] = [], encrypted?: string) => ({
  id,
  type: "reasoning",
  summary: summary.map((text) => ({ type: "summary_text", text })),
  ...(encrypted !== undefined ? { encrypted_content: encrypted } : {}),
});
const call = (call_id: string, name: string, args = "") => ({ id: `fc_${call_id}`, type: "function_call", call_id, name, arguments: args });
const textReply = (text: string) => [created, added(0, message()), textDelta(0, text), itemDone(0, message(text)), completed()];
const okSse = () => new Response(sse(textReply("好")));
/** 本方言存进 `ThinkingBlock.signature` 的那份推理条目。 */
const signature = (id: string, summary: string[], encrypted: string) =>
  JSON.stringify({ type: "reasoning", id, summary: summary.map((text) => ({ type: "summary_text", text })), encrypted_content: encrypted });

/* ══════════ 响应翻译 ══════════ */

test("纯文本流：块三拍 + done 定稿；input_tokens 原样是整个输入，cached_tokens 填缓存命中；没报缓存 → 字段缺席；没报 usage → null", async () => {
  const usage = { input_tokens: 120, input_tokens_details: { cached_tokens: 100 }, output_tokens: 12, output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 132 };
  const { fn } = fakeFetch(() =>
    new Response(sse([created, { type: "response.in_progress" }, added(0, message()), textDelta(0, "你"), textDelta(0, "好"), itemDone(0, message("你好")), completed(usage)])),
  );
  const events = await collect(dialect(fn).request(SOL, CTX, { apiKey: "k" }));
  expect(events.map((e) => e.type)).toEqual(["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);
  const done = doneOf(events);
  expect(done.content).toEqual([{ type: "text", text: "你好" }]);
  expect(done.usage).toEqual({ inputTokens: 120, outputTokens: 12, cachedInputTokens: 100 });
  expect(done.stopReason).toBe("end_turn");
  expect(done.model).toEqual({ provider: "openai", id: "gpt-5.6-sol" });

  const noCache = fakeFetch(() => new Response(sse([...textReply("好").slice(0, -1), completed({ input_tokens: 7, output_tokens: 3 })])));
  expect(doneOf(await collect(dialect(noCache.fn).request(SOL, CTX, {}))).usage).toEqual({ inputTokens: 7, outputTokens: 3 });
  const none = fakeFetch(okSse);
  expect(doneOf(await collect(dialect(none.fn).request(SOL, CTX, {}))).usage).toBeNull();
});

const phased = (phase: string | null, text?: string) => ({ ...message(text), phase });

test("phase：一条响应里先中途说明、后最终回答，两段的 text_start 与定稿块各带各的标记；没给的没有这个字段", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        created,
        added(0, phased("commentary")), textDelta(0, "先查日志"), itemDone(0, phased("commentary", "先查日志")),
        added(1, phased("final_answer")), textDelta(1, "是配置错了"), itemDone(1, phased("final_answer", "是配置错了")),
        added(2, message()), textDelta(2, "没标"), itemDone(2, message("没标")),
        completed(),
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(SOL, CTX, {}));
  expect(events.slice(1, -1)).toEqual([
    { type: "text_start", phase: "commentary" }, { type: "text_delta", text: "先查日志" }, { type: "text_end" },
    { type: "text_start", phase: "final_answer" }, { type: "text_delta", text: "是配置错了" }, { type: "text_end" },
    { type: "text_start" }, { type: "text_delta", text: "没标" }, { type: "text_end" },
  ]);
  expect(doneOf(events).content).toEqual([
    { type: "text", text: "先查日志", phase: "commentary" },
    { type: "text", text: "是配置错了", phase: "final_answer" },
    { type: "text", text: "没标" },
  ]);
});

test("phase 以 done 为准：开头没给或改了的，在 text_end 上带出来，壳的 partial 跟着改；done 里没有就留着开头那个；不认识的值当没给", async () => {
  const one = async (first: string | null, last: string | null) => {
    const { fn } = fakeFetch(() => new Response(sse([created, added(0, phased(first)), textDelta(0, "嗯"), itemDone(0, phased(last, "嗯")), completed()])));
    const shell = createProviderStreams(dialect(fn));
    const items: { type: string; phase?: string; partial: AssistantMessage }[] = [];
    for await (const item of shell.stream(SOL, CTX, {}) as AsyncIterable<{ type: string; phase?: string; partial: AssistantMessage }>) items.push(item);
    const end = items.find((i) => i.type === "text_end")!;
    const done = items.at(-1) as unknown as { message: AssistantMessage };
    expect(end.partial.content).toEqual(done.message.content);
    return { start: items.find((i) => i.type === "text_start")!.phase, end: end.phase, block: (done.message.content[0] as { phase?: string }).phase };
  };
  expect(await one(null, "final_answer")).toEqual({ start: undefined, end: "final_answer", block: "final_answer" });
  expect(await one("commentary", "final_answer")).toEqual({ start: "commentary", end: "final_answer", block: "final_answer" });
  expect(await one("commentary", null)).toEqual({ start: "commentary", end: undefined, block: "commentary" });
  expect(await one("planning", "planning")).toEqual({ start: undefined, end: undefined, block: undefined });
});

test("phase 带回去：assistant 条目原样带，没标的不带这个字段，user 条目从来不带", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    { role: "assistant", content: [{ type: "text", text: "先查日志", phase: "commentary" }, { type: "text", text: "是配置错了", phase: "final_answer" }, { type: "text", text: "没标" }] },
    { role: "user", content: [{ type: "text", text: "继续" }] },
  ];
  await collect(dialect(fn).request(SOL, { ...CTX, messages }, {}));
  expect(calls[0]!.body.input).toEqual([
    { role: "user", content: [{ type: "input_text", text: "你好" }] },
    { role: "assistant", content: "先查日志", phase: "commentary" },
    { role: "assistant", content: "是配置错了", phase: "final_answer" },
    { role: "assistant", content: "没标" },
    { role: "user", content: [{ type: "input_text", text: "继续" }] },
  ]);
});

test("推理摘要：分段的摘要以空行隔开，推理条目（id、摘要、密文）存进签名、盖来源；没流出摘要的用 done 里的补上；没有密文的只留字不存签名", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        created,
        added(0, reasoning("rs_1")),
        { type: "response.reasoning_summary_part.added", item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "" } },
        summaryDelta(0, 0, "先读"),
        summaryDelta(0, 0, "文件"),
        { type: "response.reasoning_summary_part.done", item_id: "rs_1", output_index: 0, summary_index: 0, part: { type: "summary_text", text: "先读文件" } },
        summaryDelta(0, 1, "再改"),
        itemDone(0, reasoning("rs_1", ["先读文件", "再改"], "enc-A")),
        added(1, reasoning("rs_2")),
        itemDone(1, reasoning("rs_2", ["补上的摘要"], "enc-B")),
        added(2, reasoning("rs_3")),
        itemDone(2, reasoning("rs_3", [], "enc-C")),
        added(3, reasoning("rs_4")),
        summaryDelta(3, 0, "没有密文"),
        itemDone(3, reasoning("rs_4", ["没有密文"])),
        added(4, message()),
        textDelta(4, "答案"),
        itemDone(4, message("答案")),
        completed(),
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(SOL, CTX, {}));
  expect(events.map((e) => e.type)).toEqual([
    "start",
    "thinking_start", "thinking_delta", "thinking_delta", "thinking_delta", "thinking_delta", "thinking_end",
    "thinking_start", "thinking_delta", "thinking_end",
    "thinking_start", "thinking_end",
    "thinking_start", "thinking_delta", "thinking_end",
    "text_start", "text_delta", "text_end",
    "done",
  ]);
  expect(events[4]).toEqual({ type: "thinking_delta", text: "\n\n" });
  expect(events[6]).toEqual({ type: "thinking_end", signature: signature("rs_1", ["先读文件", "再改"], "enc-A") });
  expect(events[14]).toEqual({ type: "thinking_end" });
  expect(doneOf(events).content).toEqual([
    { type: "thinking", thinking: "先读文件\n\n再改", signature: signature("rs_1", ["先读文件", "再改"], "enc-A"), origin: ORIGIN },
    { type: "thinking", thinking: "补上的摘要", signature: signature("rs_2", ["补上的摘要"], "enc-B"), origin: ORIGIN },
    // 没有摘要（没开、或组织没通过摘要的验证）：正文为空，签名照存——它才是下一轮续上的东西
    { type: "thinking", thinking: "", signature: signature("rs_3", [], "enc-C"), origin: ORIGIN },
    { type: "thinking", thinking: "没有密文", origin: ORIGIN },
    { type: "text", text: "答案" },
  ]);
});

test("工具调用：参数增量边收边发，call_id 当工具调用 id；参数只在 done 里的也收；正常收尾带着工具调用 → tool_use", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        created,
        added(0, message()),
        textDelta(0, "我看一下"),
        itemDone(0, message("我看一下")),
        added(1, call("call_1", "read_file")),
        argsDelta(1, '{"path":'),
        argsDelta(1, '"a.ts"}'),
        argsDone(1, '{"path":"a.ts"}'),
        itemDone(1, call("call_1", "read_file", '{"path":"a.ts"}')),
        added(2, call("call_2", "list")),
        itemDone(2, call("call_2", "list")),
        added(3, call("call_3", "grep")),
        itemDone(3, call("call_3", "grep", '{"q":"x"}')),
        completed(),
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(SOL, CTX, {}));
  expect(events.map((e) => e.type)).toEqual([
    "start", "text_start", "text_delta", "text_end",
    "toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end",
    "toolcall_start", "toolcall_end",
    "toolcall_start", "toolcall_delta", "toolcall_end",
    "done",
  ]);
  expect(events[4]).toEqual({ type: "toolcall_start", toolCallId: "call_1", name: "read_file" });
  expect(events[11]).toEqual({ type: "toolcall_delta", argsText: '{"q":"x"}' });
  const done = doneOf(events);
  expect(done.stopReason).toBe("tool_use");
  expect(done.content).toEqual([
    { type: "text", text: "我看一下" },
    { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } },
    { type: "tool_use", id: "call_2", name: "list", input: {} },
    { type: "tool_use", id: "call_3", name: "grep", input: { q: "x" } },
  ]);
});

test("参数 JSON 坏掉、或调用没有名字：不进定稿、不执行，各告警一次；一个能执行的都没剩 → 可重试的协议错误", async () => {
  const bad = () =>
    new Response(
      sse([created, added(0, call("call_1", "write_file")), argsDelta(0, '{"path": "a'), itemDone(0, call("call_1", "write_file", '{"path": "a')), added(1, call("call_2", "")), itemDone(1, call("call_2", "")), completed()]),
    );
  const events = await collect(dialect(fakeFetch(bad).fn).request(SOL, CTX, {}));
  expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "protocol", retryable: true } });

  const seen: ProviderEvent[] = [];
  for await (const item of createProviderStreams(dialect(fakeFetch(bad).fn)).stream(SOL, CTX, {})) seen.push(item);
  const warnings = seen.filter((e): e is Extract<ProviderEvent, { type: "warning" }> => e.type === "warning");
  expect(warnings.map((w) => w.code)).toEqual(["tool_call_dropped", "tool_call_dropped"]);
  expect(warnings[0]).toMatchObject({ toolCall: { id: "call_1", name: "write_file", args: '{"path": "a' } }); // 参数坏的：壳在收口时报
  expect(warnings[1]).toMatchObject({ toolCall: { id: "call_2", args: "" } }); // 没有名字的：方言在开块时就报
});

test("response.incomplete（max_output_tokens）：截在参数中间的那个调用不执行，前面完整的照常交；stopReason 是 max_tokens，usage 照报", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        created,
        added(0, call("call_1", "read_file")),
        argsDelta(0, '{"path":"a.ts"}'),
        itemDone(0, call("call_1", "read_file", '{"path":"a.ts"}')),
        added(1, call("call_2", "write_file")),
        argsDelta(1, '{"path":"b.ts","content":"半截'),
        incomplete("max_output_tokens", { input_tokens: 50, output_tokens: 128_000 }),
      ]),
    ),
  );
  const done = doneOf(await collect(dialect(fn).request(SOL, CTX, {})));
  expect(done.stopReason).toBe("max_tokens");
  expect(done.content).toEqual([{ type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } }]);
  expect(done.usage).toEqual({ inputTokens: 50, outputTokens: 128_000 });
});

test("其余收尾逐个：incomplete 的 content_filter → 不可重试的 content_filter（半截正文留在失败消息里，工具不交）；认不出的 incomplete → 不可重试的协议错误；拒答（refusal）→ content_filter", async () => {
  const filtered = () =>
    new Response(sse([created, added(0, message()), textDelta(0, "这个我"), itemDone(0, message("这个我")), added(1, call("call_1", "bash")), itemDone(1, call("call_1", "bash", '{"command":"ls"}')), incomplete("content_filter")]));
  const events = await collect(dialect(fakeFetch(filtered).fn).request(SOL, CTX, {}));
  expect(events.some((e) => e.type === "done")).toBe(false);
  expect(errorOf(events)).toMatchObject({ source: "provider", code: "content_filter", retryable: false });
  const failedMsg = await createProviderStreams(dialect(fakeFetch(filtered).fn)).stream(SOL, CTX, {}).result();
  expect(failedMsg.stopReason).toBe("error");
  expect(failedMsg.content[0]).toEqual({ type: "text", text: "这个我" });

  for (const reason of ["max_messages", "something_new", null]) {
    const f = fakeFetch(() => new Response(sse([created, added(0, message()), textDelta(0, "写到"), incomplete(reason)])));
    const error = errorOf(await collect(dialect(f.fn).request(SOL, CTX, {})));
    expect(error).toMatchObject({ code: "protocol", retryable: false });
    expect(error.message).toContain(reason ?? "没给原因");
  }

  const refusal = message();
  const refused = fakeFetch(() =>
    new Response(
      sse([
        created,
        added(0, refusal),
        { type: "response.refusal.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "I can't help " },
        { type: "response.refusal.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "with that." },
        itemDone(0, { ...refusal, content: [{ type: "refusal", refusal: "I can't help with that." }] }),
        completed(),
      ]),
    ),
  );
  const refusedError = errorOf(await collect(dialect(refused.fn).request(SOL, CTX, {})));
  expect(refusedError).toMatchObject({ code: "content_filter", retryable: false });
  expect(refusedError.message).toContain("I can't help with that.");
});

test("response.failed 按 error.code 分：server_error 可重试，限流可重试，审核类 → content_filter，其余与没有错误码的不可重试；已流出的正文留在失败消息里", async () => {
  const cases: [{ code: string; message: string } | null, string, boolean][] = [
    [{ code: "server_error", message: "The model failed to generate a response." }, "server", true],
    [{ code: "rate_limit_exceeded", message: "slow down" }, "rate_limit", true],
    [{ code: "bio_policy", message: "blocked" }, "content_filter", false],
    [{ code: "misalignment_policy_violation", message: "blocked" }, "content_filter", false],
    [{ code: "invalid_prompt", message: "bad" }, "protocol", false],
    [{ code: "invalid_image", message: "bad image" }, "protocol", false],
    [null, "protocol", false],
  ];
  for (const [error, code, retryable] of cases) {
    const f = fakeFetch(() => new Response(sse([created, added(0, message()), textDelta(0, "写到一半"), failed(error)])));
    const events = await collect(dialect(f.fn).request(SOL, CTX, {}));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { source: "provider", code, retryable } });
  }
  const msg = await createProviderStreams(dialect(fakeFetch(() => new Response(sse([created, added(0, message()), textDelta(0, "写到一半"), failed({ code: "server_error", message: "x" })]))).fn))
    .stream(SOL, CTX, {})
    .result();
  expect(msg.stopReason).toBe("error");
  expect(msg.content).toEqual([{ type: "text", text: "写到一半" }]);
});

test("流里的 error 事件按 code 分：限流、server_error 可重试，context_length_exceeded 是撞窗，额度用完与其余不可重试", async () => {
  const cases: [string, string, boolean][] = [
    ["rate_limit_exceeded", "rate_limit", true],
    ["server_error", "server", true],
    ["context_length_exceeded", "context_overflow", false],
    ["insufficient_quota", "rate_limit", false],
    ["ERR_SOMETHING", "protocol", false],
  ];
  for (const [code, expected, retryable] of cases) {
    const f = fakeFetch(() => new Response(sse([created, added(0, message()), textDelta(0, "写"), { type: "error", code, message: "boom", param: null } as never])));
    expect((await collect(dialect(f.fn).request(SOL, CTX, {}))).at(-1)).toMatchObject({ type: "error", error: { code: expected, retryable } });
  }
});

test("流里的 error 事件，真端点的形状（字段包在 error 里，2026-12-08 实测抓到的原样）：原因与错误码进报错文本，按里面那层的 code 归类；文档写的顶层形状照样认", async () => {
  // 余额用完：实测时流里先来这个 error 事件、再来 response.failed
  const exhausted = {
    type: "error",
    sequence_number: 2,
    error: {
      message: "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.",
      type: "insufficient_quota",
      param: null,
      code: "credit_balance_exhausted",
    },
  };
  const f = fakeFetch(() => new Response(sse([created, exhausted, failed({ code: "credit_balance_exhausted", message: "You have no credits remaining." })])));
  const err = errorOf(await collect(dialect(f.fn).request(SOL, CTX, {})));
  // 余额用完：不重试的限流（与 Anthropic 月度消费上限同一处理，用户 2026-12-08 拍板）
  expect(err).toMatchObject({ source: "provider", code: "rate_limit", retryable: false });
  expect(err.message).toContain("credit_balance_exhausted");
  expect(err.message).toContain("You have no credits remaining");

  // 里面那层的 code 决定归类：限流可重试
  const limited = fakeFetch(() => new Response(sse([created, { type: "error", sequence_number: 2, error: { type: "requests", code: "rate_limit_exceeded", message: "slow down", param: null } }])));
  const limitedErr = errorOf(await collect(dialect(limited.fn).request(SOL, CTX, {})));
  expect(limitedErr).toMatchObject({ code: "rate_limit", retryable: true });
  expect(limitedErr.message).toContain("slow down");

  // 文档写的顶层形状
  const flat = fakeFetch(() => new Response(sse([created, { type: "error", code: "server_error", message: "boom", param: null }])));
  const flatErr = errorOf(await collect(dialect(flat.fn).request(SOL, CTX, {})));
  expect(flatErr).toMatchObject({ code: "server", retryable: true });
  expect(flatErr.message).toContain("boom");
});

test("不认识的条目（服务端工具之类）整个跳过，不打断后面的正文；没有 added 的裸 text delta 也收；不可解析的 SSE 段告警跳过", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        created,
        added(0, { id: "ws_1", type: "web_search_call", status: "in_progress" }),
        { type: "response.web_search_call.searching", output_index: 0, item_id: "ws_1" },
        itemDone(0, { id: "ws_1", type: "web_search_call", status: "completed" }),
        textDelta(1, "裸的"),
        itemDone(1, message("裸的")),
        completed(),
      ]).replace("event: response.web_search_call.searching", "data: {not json\n\nevent: response.web_search_call.searching"),
    ),
  );
  const events = await collect(dialect(fn).request(SOL, CTX, {}));
  expect(events.map((e) => e.type)).toEqual(["start", "warning", "text_start", "text_delta", "text_end", "done"]);
  expect(events[1]).toMatchObject({ code: "bad_chunk" });
  expect(doneOf(events).content).toEqual([{ type: "text", text: "裸的" }]);
});

/* ══════════ 请求 ══════════ */

test("请求：POST {baseUrl}/responses，Bearer 鉴权；store:false + 带回推理密文；instructions 放 system；工具 strict:false；条目按原顺序：推理回放、正文、function_call 与 function_call_output 配对", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const sigA = signature("rs_A", ["先读文件"], "enc-A");
  const ctx: Context = {
    systemPrompt: "系统提示",
    tools: [
      { name: "read_file", description: "读文件", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "bash", description: "跑命令", input_schema: { type: "object", properties: { command: { type: "string" } } } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "读一下 a.ts" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "先读文件", signature: sigA, origin: ORIGIN },
          { type: "text", text: "好" },
          { type: "tool_use", id: "call_1", name: "read_file", input: { path: "a.ts" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "内容", is_error: false }] },
      { role: "assistant", content: [{ type: "tool_use", id: "call_2", name: "bash", input: { command: "false" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_2", content: "exit 1", is_error: true }] },
    ],
  };
  await collect(openaiResponsesDialect({ baseUrl: "https://api.example.com/v1/", fetchFn: fn }).request(SOL, ctx, { apiKey: "sk-test", thinkingLevel: "high" }));

  const { url, body, headers } = calls[0]!;
  expect(url).toBe("https://api.example.com/v1/responses");
  expect(headers).toEqual({ "content-type": "application/json", authorization: "Bearer sk-test" });
  expect(body).toEqual({
    model: "gpt-5.6-sol",
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    reasoning: { effort: "high", summary: "auto" },
    max_output_tokens: 128_000,
    instructions: "系统提示",
    tools: [
      { type: "function", name: "read_file", description: "读文件", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, strict: false },
      { type: "function", name: "bash", description: "跑命令", parameters: { type: "object", properties: { command: { type: "string" } } }, strict: false },
    ],
    input: [
      { role: "user", content: [{ type: "input_text", text: "读一下 a.ts" }] },
      { type: "reasoning", id: "rs_A", summary: [{ type: "summary_text", text: "先读文件" }], encrypted_content: "enc-A" },
      { role: "assistant", content: "好" },
      { type: "function_call", call_id: "call_1", name: "read_file", arguments: '{"path":"a.ts"}' },
      { type: "function_call_output", call_id: "call_1", output: "内容" },
      { type: "function_call", call_id: "call_2", name: "bash", arguments: '{"command":"false"}' },
      // 这家没有 is_error 位：失败在正文前加标记（与 OpenAI 兼容方言同一句）
      { type: "function_call_output", call_id: "call_2", output: "[tool execution failed]\nexit 1" },
    ],
  });
  for (const banned of ["previous_response_id", "prompt_cache_key", "temperature", "tool_choice", "messages"]) expect(body).not.toHaveProperty(banned);
});

test("别家的工具调用 id 收成这家认的样子（[A-Za-z0-9_-]，至多 64 个字符；实测 65 个就 400）：调用与结果两头同一个值，配对不散；自家的 call_… 原样", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const long = `toolu_01.call:${"x".repeat(70)}`; // 84 个字符：实测时被拒的那个
  const ctx: Context = {
    systemPrompt: null,
    tools: [],
    messages: [
      { role: "user", content: [{ type: "text", text: "查一下" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: long, name: "lookup", input: {} },
          { type: "tool_use", id: "functions.lookup:1", name: "lookup", input: {} },
          { type: "tool_use", id: "call_abc", name: "lookup", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: long, content: "a", is_error: false },
          { type: "tool_result", tool_use_id: "functions.lookup:1", content: "b", is_error: false },
          { type: "tool_result", tool_use_id: "call_abc", content: "c", is_error: false },
        ],
      },
    ],
  };
  await collect(dialect(fn).request(SOL, ctx, {}));
  const input = calls[0]!.body.input as { type?: string; call_id?: string }[];
  const callIds = input.filter((i) => i.type === "function_call").map((i) => i.call_id);
  const outputIds = input.filter((i) => i.type === "function_call_output").map((i) => i.call_id);
  expect(callIds).toEqual([`toolu_01_call_${"x".repeat(50)}`, "functions_lookup_1", "call_abc"]);
  expect(outputIds).toEqual(callIds);
  for (const id of callIds) expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
});

test("thinkingLevel → reasoning：三款 × 六档照目录的档位表（minimal 按 low），每档都带 summary；不选档位只发 summary；off 发 effort none（真关）", async () => {
  const send = async (model: Model, thinkingLevel?: ThinkingLevel) => {
    const { fn, calls } = fakeFetch(okSse);
    await collect(dialect(fn).request(model, CTX, thinkingLevel === undefined ? {} : { thinkingLevel }));
    return calls[0]!.body;
  };
  const levels: [ThinkingLevel, string][] = [["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"]];
  for (const model of [SOL, TERRA, LUNA]) {
    for (const [level, effort] of levels) {
      const body = await send(model, level);
      expect([model.id, level, body.reasoning]).toEqual([model.id, level, { effort, summary: "auto" }]);
      expect(body.include).toEqual(["reasoning.encrypted_content"]);
    }
    expect((await send(model)).reasoning).toEqual({ summary: "auto" });
    expect((await send(model, "off")).reasoning).toEqual({ effort: "none" });
  }
});

test("不回放的思考：别家的、同一家换了模型的、没有 origin 的老会话、没有签名的半截、签名不是推理条目的——都丢掉不并进正文；正文与工具调用之后的推理不带；只剩思考的 assistant 消息整条不发", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "DeepSeek 想的", signature: "reasoning_content", origin: { provider: "deepseek", api: "openai-completions", model: "deepseek-flash" } },
        { type: "thinking", thinking: "Terra 想的", signature: signature("rs_T", [], "enc-T"), origin: { ...ORIGIN, model: "gpt-5.6-terra" } },
        { type: "thinking", thinking: "老会话", signature: signature("rs_O", [], "enc-O") },
        { type: "thinking", thinking: "半截", origin: ORIGIN },
        { type: "thinking", thinking: "字段名当签名的", signature: "reasoning_content", origin: ORIGIN },
        { type: "text", text: "正文" },
        { type: "thinking", thinking: "说完又想", signature: signature("rs_tail", [], "enc-tail"), origin: ORIGIN },
      ],
    },
    { role: "user", content: [{ type: "text", text: "继续" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "只想了没说", signature: signature("rs_C", [], "enc-C"), origin: ORIGIN }] },
    { role: "user", content: [{ type: "text", text: "然后呢" }] },
  ];
  await collect(dialect(fn).request(SOL, { ...CTX, messages }, {}));
  expect(calls[0]!.body.input).toEqual([
    { role: "user", content: [{ type: "input_text", text: "你好" }] },
    { role: "assistant", content: "正文" },
    { role: "user", content: [{ type: "input_text", text: "继续" }] },
    { role: "user", content: [{ type: "input_text", text: "然后呢" }] },
  ]);
  expect(JSON.stringify(calls[0]!.body.input)).not.toContain("想");
});

/* ══════════ 图片 ══════════ */

test("图片：用户贴图发成 input_image（data URL），工具带回的图放进 function_call_output 的 output 数组；不收图的模型省掉并告诉模型，不抛", async () => {
  const png = { type: "image", mimeType: "image/png", data: "AAAA" } as const;
  const messages: ProviderMessage[] = [
    { role: "user", content: [{ type: "text", text: "看图" }, png] },
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "shot", input: {} }, { type: "tool_use", id: "call_2", name: "shot", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: "截好了", is_error: false, images: [png, png] },
        { type: "tool_result", tool_use_id: "call_2", content: "", is_error: false, images: [png] },
      ],
    },
  ];
  const image = { type: "input_image", image_url: "data:image/png;base64,AAAA" };

  const seeing = fakeFetch(okSse);
  await collect(dialect(seeing.fn).request(SOL, { ...CTX, messages }, {}));
  const sent = seeing.calls[0]!.body.input as Record<string, unknown>[];
  expect(sent[0]).toEqual({ role: "user", content: [{ type: "input_text", text: "看图" }, image] });
  expect(sent.slice(3)).toEqual([
    { type: "function_call_output", call_id: "call_1", output: [{ type: "input_text", text: "截好了" }, image, image] },
    { type: "function_call_output", call_id: "call_2", output: [image] },
  ]);

  // 目录没说收图、也没说有思考通道、没给输出上限的模型
  const blind: Model = { provider: "openai", id: "text-only", api: OPENAI_RESPONSES_API };
  const unseeing = fakeFetch(okSse);
  await collect(dialect(unseeing.fn).request(blind, { ...CTX, messages }, {}));
  const plain = unseeing.calls[0]!.body.input as Record<string, unknown>[];
  expect(plain[0]).toEqual({ role: "user", content: [{ type: "input_text", text: "看图" }, { type: "input_text", text: "[image omitted: model does not accept image input]" }] });
  expect(plain.slice(3)).toEqual([
    { type: "function_call_output", call_id: "call_1", output: "截好了\n[2 images returned by this tool call omitted: model does not accept image input]" },
    { type: "function_call_output", call_id: "call_2", output: "[1 image returned by this tool call omitted: model does not accept image input]" },
  ]);
  for (const absent of ["reasoning", "include", "max_output_tokens"]) expect(unseeing.calls[0]!.body).not.toHaveProperty(absent);
  expect(unseeing.calls[0]!.body.store).toBe(false);
});

/* ══════════ 错误归类 ══════════ */

const errorBody = (code: string | null, message: string, type = "invalid_request_error") => JSON.stringify({ error: { message, type, param: null, code } });

test("HTTP 错误：401 → auth；400 超出上下文窗口 → 撞窗；别的 400、404 → 不可重试的协议错误；429 → 限流（带 retry-after）；500 → 可重试的 server", async () => {
  const classify = async (status: number, body: string, headers?: Record<string, string>) => {
    const { fn } = fakeFetch(() => new Response(body, { status, ...(headers ? { headers } : {}) }));
    const events = await collect(dialect(fn).request(SOL, CTX, {}));
    expect(events.length).toBe(1);
    return errorOf(events);
  };
  expect(await classify(401, errorBody("invalid_api_key", "Incorrect API key provided"))).toMatchObject({ code: "auth", retryable: false });
  expect(await classify(400, errorBody("context_length_exceeded", "Your input exceeds the context window of this model."))).toMatchObject({ code: "context_overflow", retryable: false });
  expect(await classify(400, errorBody("unsupported_value", "Unsupported value: 'reasoning.effort' does not support 'minimal' with this model."))).toMatchObject({ code: "protocol", retryable: false });
  expect(await classify(404, errorBody("model_not_found", "The model `gpt-9` does not exist"))).toMatchObject({ code: "protocol", retryable: false });
  expect(await classify(429, errorBody("rate_limit_exceeded", "Rate limit reached", "requests"), { "retry-after-ms": "1500" })).toMatchObject({ code: "rate_limit", retryable: true, retryAfterMs: 1500 });
  expect(await classify(500, errorBody(null, "The server had an error", "server_error"))).toMatchObject({ code: "server", retryable: true });
});

test("流在终结事件之前断开（没有 response.completed / incomplete；兼容网关发了 [DONE] 也一样）：network 可重试，不当成 end_turn", async () => {
  const cut = fakeFetch(() => new Response(sse([created, added(0, message()), textDelta(0, "Hello, wor")])));
  const events = await collect(dialect(cut.fn).request(SOL, CTX, {}));
  expect(events.some((e) => e.type === "done")).toBe(false);
  expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "network", retryable: true } });

  const doneMarker = fakeFetch(() => new Response(`${sse([created, added(0, message()), textDelta(0, "Hello")])}data: [DONE]\n\n`));
  expect((await collect(dialect(doneMarker.fn).request(SOL, CTX, {}))).at(-1)).toMatchObject({ type: "error", error: { code: "network", retryable: true } });
});

test("请求体构造失败：不发请求，以不可重试的 internal 错误收场", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const ctx: Context = { ...CTX, tools: [{ name: "t", description: "d", input_schema: { type: "object", default: 1n } as never }] };
  const events = await collect(dialect(fn).request(SOL, ctx, { apiKey: "k" }));
  expect(calls.length).toBe(0);
  expect(events).toEqual([{ type: "error", error: expect.objectContaining({ source: "provider", code: "internal", retryable: false }) }] as never);
});

/** 先吐一段、然后再也不吐的 body（连接开着）。 */
function stalledBody(): { body: ReadableStream<Uint8Array>; waiting: Promise<void> } {
  let markWaiting!: () => void;
  const waiting = new Promise<void>((r) => (markWaiting = r));
  const first = new TextEncoder().encode(sse([created, added(0, message()), textDelta(0, "hel")]));
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        c.enqueue(first);
      },
      pull() {
        markWaiting();
        return new Promise<void>(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  return { body, waiting };
}

test("流空闲到点（与另两个方言同一个上限）：中止这次请求，以可重试的 timeout 收场，已流出的正文留在失败消息里", async () => {
  const { body, waiting } = stalledBody();
  const fetchFn = (async () => new Response(body)) as unknown as typeof fetch;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 1000; i++) await Promise.resolve();
  };
  jest.useFakeTimers();
  try {
    let msg: AssistantMessage | undefined;
    void createProviderStreams(dialect(fetchFn))
      .stream(SOL, CTX, { apiKey: "k" })
      .result()
      .then((m) => (msg = m));
    await waiting;
    jest.advanceTimersByTime(STREAM_IDLE_TIMEOUT_MS - 1);
    await flush();
    expect(msg).toBeUndefined();
    jest.advanceTimersByTime(1);
    await flush();
    expect(msg?.stopReason).toBe("error");
    expect(msg?.error).toMatchObject({ source: "provider", code: "timeout", retryable: true });
    expect(msg?.content).toEqual([{ type: "text", text: "hel" }]);
  } finally {
    jest.useRealTimers();
  }
});

test("流空闲期间外层 signal 中止：以 aborted 收场，不等空闲计时", async () => {
  const { body, waiting } = stalledBody();
  const fetchFn = (async () => new Response(body)) as unknown as typeof fetch;
  const ac = new AbortController();
  const result = createProviderStreams(dialect(fetchFn)).stream(SOL, CTX, { apiKey: "k", signal: ac.signal }).result();
  await waiting;
  ac.abort(new AbortReason("user"));
  expect((await result).stopReason).toBe("aborted");
});

/* ══════════ provider ══════════ */

test("openai provider：GPT-5.6 三款走 Responses（1.05M 窗口、128K 输出、收图、有思考通道、off 能关），4.1 两款留在 chat/completions，缺省仍是 Sol", () => {
  expect(provider.defaultModelId).toBe("gpt-5.6-sol");
  expect(provider.getModels().map((m) => [m.id, m.api])).toEqual([
    ["gpt-5.6-sol", OPENAI_RESPONSES_API],
    ["gpt-5.6-terra", OPENAI_RESPONSES_API],
    ["gpt-5.6-luna", OPENAI_RESPONSES_API],
    ["gpt-4.1", OPENAI_COMPLETIONS_API],
    ["gpt-4.1-mini", OPENAI_COMPLETIONS_API],
  ]);
  for (const model of [SOL, TERRA, LUNA]) {
    expect(model.capabilities).toEqual({ reasoning: true, vision: true, contextWindow: 1_050_000, maxOutputTokens: 128_000 });
    expect(model.thinkingLevelMap).toHaveProperty("off");
    // 此前在 chat/completions 上被迫发的 reasoning_effort: none 没了
    expect(model.params).toBeUndefined();
  }
});

test("Models 整链：同一个 provider 按 model.api 分派——GPT-5.6 打到 /responses、4.1 打到 /chat/completions，key 都在 Bearer 里；baseUrl 可覆盖", async () => {
  const saved = process.env.OPENAI_API_KEY;
  try {
    process.env.OPENAI_API_KEY = "sk-openai-test";
    const completionsSse = () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "旧" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    const { fn, calls } = fakeFetch(okSse, completionsSse);
    const models = new Models();
    models.setProvider(openaiProvider({ fetchFn: fn }));

    const msg = await models.complete(models.getModel("openai", "gpt-5.6-terra")!, CTX);
    expect(msg.content).toEqual([{ type: "text", text: "好" }]);
    expect(msg.model).toEqual({ provider: "openai", id: "gpt-5.6-terra" });
    expect(calls[0]!.url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0]!.headers.authorization).toBe("Bearer sk-openai-test");
    expect(calls[0]!.body.model).toBe("gpt-5.6-terra");

    const legacy = await models.complete(models.getModel("openai", "gpt-4.1")!, CTX);
    expect(legacy.content).toEqual([{ type: "text", text: "旧" }]);
    expect(calls[1]!.url).toBe("https://api.openai.com/v1/chat/completions");

    const moved = fakeFetch(okSse);
    const elsewhere = new Models();
    elsewhere.setProvider(openaiProvider({ baseUrl: "https://gateway.example.com/openai/v1", fetchFn: moved.fn }));
    await elsewhere.complete(elsewhere.getModel("openai", "gpt-5.6-sol")!, CTX);
    expect(moved.calls[0]!.url).toBe("https://gateway.example.com/openai/v1/responses");
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved;
  }
});
