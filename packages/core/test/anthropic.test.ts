// Anthropic Messages 方言 + anthropic provider 的契约门。
// 全程假 fetch（喂 SSE 字符串），零网络、零 key。**它证明的是请求体长什么样、流翻译得对不对，证明不了真端点接受它。**

import { test, expect, jest } from "bun:test";
import { anthropicDialect, anthropicProvider, ANTHROPIC_MESSAGES_API } from "../src/provider/anthropic.ts";
import { BUILTIN_PROVIDER_KEY_ENV, STREAM_IDLE_TIMEOUT_MS } from "../src/provider/openai.ts";
import { createProviderStreams } from "../src/provider/dialect.ts";
import { Models } from "../src/provider/models.ts";
import type { Model, ThinkingLevel } from "../src/provider/types.ts";
import type { AssistantMessage, Context, ProviderMessage } from "../src/messages.ts";
import type { ProviderEvent } from "../src/events.ts";
import { AbortReason } from "../src/errors.ts";

const provider = anthropicProvider();
const OPUS = provider.getModels().find((m) => m.id === "claude-opus-5-5")!;
const SONNET = provider.getModels().find((m) => m.id === "claude-sonnet-5-5")!;
const HAIKU = provider.getModels().find((m) => m.id === "claude-haiku-5-5")!;
/** 与 `OPUS` 对应的来源三元组：回放判「同源」看的就是它。 */
const ORIGIN = { provider: "anthropic", api: "anthropic-messages", model: "claude-opus-5-5" } as const;
const CTX: Context = { systemPrompt: "你是测试员", messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }], tools: [] };

/** 照真端点的样子：每个事件一行 `event:`、一行 `data:`。 */
function sse(events: { type: string }[]): string {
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
const dialect = (fn: typeof fetch) => anthropicDialect({ baseUrl: "https://x", fetchFn: fn });
const doneOf = (events: ProviderEvent[]) => (events.at(-1) as Extract<ProviderEvent, { type: "done" }>).message;

/* 流里的事件，照官方 streaming 文档的形状 */
const start = (usage?: Record<string, number>, extra: Record<string, unknown> = {}) => ({
  type: "message_start",
  message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", content: [], ...(usage ? { usage } : {}), ...extra },
});
const blockStart = (index: number, content_block: Record<string, unknown>) => ({ type: "content_block_start", index, content_block });
const delta = (index: number, d: Record<string, unknown>) => ({ type: "content_block_delta", index, delta: d });
const blockStop = (index: number) => ({ type: "content_block_stop", index });
const messageDelta = (stop_reason: string, usage?: Record<string, number>, stop_details?: Record<string, unknown>) => ({
  type: "message_delta",
  delta: { stop_reason, ...(stop_details ? { stop_details } : {}) },
  ...(usage ? { usage } : {}),
});
const stop = { type: "message_stop" };
const textReply = (text: string) => [start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text }), blockStop(0), messageDelta("end_turn"), stop];
const okSse = () => new Response(sse(textReply("好")));

/* ══════════ 响应翻译 ══════════ */

test("纯文本流：块三拍 + done 定稿；ping 不出事件；usage 的输入是三个数之和，缓存读单独报", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        start({ input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 }),
        { type: "ping" },
        blockStart(0, { type: "text", text: "" }),
        delta(0, { type: "text_delta", text: "你" }),
        delta(0, { type: "text_delta", text: "好" }),
        blockStop(0),
        messageDelta("end_turn", { output_tokens: 12 }),
        stop,
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(OPUS, CTX, { apiKey: "k" }));

  expect(events.map((e) => e.type)).toEqual(["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);
  const done = doneOf(events);
  expect(done.content).toEqual([{ type: "text", text: "你好" }]);
  // input_tokens 只是没走缓存的那部分：整个输入 = 10 + 100 + 5
  expect(done.usage).toEqual({ inputTokens: 115, outputTokens: 12, cachedInputTokens: 100 });
  expect(done.stopReason).toBe("end_turn");
  expect(done.model).toEqual({ provider: "anthropic", id: "claude-opus-5-5" });
});

test("usage：没报缓存读 → 字段缺席（没报 ≠ 0）；一个 usage 都没报 → null，不填 0 冒充报了账", async () => {
  const f1 = fakeFetch(() => new Response(sse([start({ input_tokens: 7, output_tokens: 1 }), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "好" }), blockStop(0), messageDelta("end_turn", { output_tokens: 3 }), stop])));
  expect(doneOf(await collect(dialect(f1.fn).request(OPUS, CTX, {}))).usage).toEqual({ inputTokens: 7, outputTokens: 3 });

  const f2 = fakeFetch(okSse);
  expect(doneOf(await collect(dialect(f2.fn).request(OPUS, CTX, {}))).usage).toBeNull();
});

test("工具调用：input_json_delta 分片边收边发、拼完整再解析；stop_reason: tool_use；没有参数的调用是 {}", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        start(),
        blockStart(0, { type: "text", text: "" }),
        delta(0, { type: "text_delta", text: "我看一下" }),
        blockStop(0),
        blockStart(1, { type: "tool_use", id: "toolu_1", name: "read_file", input: {} }),
        delta(1, { type: "input_json_delta", partial_json: "" }),
        delta(1, { type: "input_json_delta", partial_json: '{"path":' }),
        delta(1, { type: "input_json_delta", partial_json: '"a.ts"}' }),
        blockStop(1),
        blockStart(2, { type: "tool_use", id: "toolu_2", name: "list", input: {} }),
        blockStop(2),
        messageDelta("tool_use"),
        stop,
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(OPUS, CTX, {}));
  expect(events.map((e) => e.type)).toEqual([
    "start", "text_start", "text_delta", "text_end",
    "toolcall_start", "toolcall_delta", "toolcall_delta", "toolcall_end",
    "toolcall_start", "toolcall_end",
    "done",
  ]);
  expect(events[4]).toEqual({ type: "toolcall_start", toolCallId: "toolu_1", name: "read_file" });
  const done = doneOf(events);
  expect(done.stopReason).toBe("tool_use");
  expect(done.content).toEqual([
    { type: "text", text: "我看一下" },
    { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
    { type: "tool_use", id: "toolu_2", name: "list", input: {} },
  ]);
});

test("思考：thinking_delta + signature_delta → 思考事件，并落成带签名、带来源的 ThinkingBlock；正文为空只有签名的也留；redacted_thinking 的数据当签名存", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        start(),
        blockStart(0, { type: "thinking", thinking: "", signature: "" }),
        delta(0, { type: "thinking_delta", thinking: "先想" }),
        delta(0, { type: "thinking_delta", thinking: "一想" }),
        delta(0, { type: "signature_delta", signature: "sig-" }),
        delta(0, { type: "signature_delta", signature: "A" }),
        blockStop(0),
        blockStart(1, { type: "thinking", thinking: "", signature: "" }),
        delta(1, { type: "signature_delta", signature: "sig-B" }),
        blockStop(1),
        blockStart(2, { type: "redacted_thinking", data: "opaque" }),
        blockStop(2),
        blockStart(3, { type: "text", text: "" }),
        delta(3, { type: "text_delta", text: "答案" }),
        blockStop(3),
        messageDelta("end_turn"),
        stop,
      ]),
    ),
  );
  // Haiku 5.5 要的是推理摘要（`summarized`）：思考块里的字就是思考
  const origin = { ...ORIGIN, model: "claude-haiku-5-5" };
  const events = await collect(dialect(fn).request(HAIKU, CTX, {}));
  expect(events.map((e) => e.type)).toEqual([
    "start",
    "thinking_start", "thinking_delta", "thinking_delta", "thinking_end",
    "thinking_start", "thinking_end",
    "thinking_start", "thinking_end",
    "text_start", "text_delta", "text_end",
    "done",
  ]);
  expect(events[4]).toEqual({ type: "thinking_end", signature: "sig-A" });
  expect(events[8]).toEqual({ type: "thinking_end", signature: "opaque", redacted: true });
  expect(doneOf(events).content).toEqual([
    { type: "thinking", thinking: "先想一想", signature: "sig-A", origin },
    { type: "thinking", thinking: "", signature: "sig-B", origin },
    { type: "thinking", thinking: "", signature: "opaque", redacted: true, origin },
    { type: "text", text: "答案" },
  ]);
});

/** 一轮：空的推理块、进度说明（先来一段保活的空增量）、工具调用。 */
const PROGRESS_REPLY = [
  start(),
  blockStart(0, { type: "thinking", thinking: "", signature: "" }),
  delta(0, { type: "signature_delta", signature: "sig-R" }),
  blockStop(0),
  blockStart(1, { type: "thinking", thinking: "", signature: "" }),
  delta(1, { type: "thinking_delta", thinking: "" }),
  delta(1, { type: "thinking_delta", thinking: "日志里没有，" }),
  delta(1, { type: "thinking_delta", thinking: "再看配置" }),
  delta(1, { type: "signature_delta", signature: "sig-P" }),
  blockStop(1),
  blockStart(2, { type: "tool_use", id: "toolu_1", name: "read_file", input: {} }),
  delta(2, { type: "input_json_delta", partial_json: '{"path":"a.ts"}' }),
  blockStop(2),
  messageDelta("tool_use"),
  stop,
];

test("进度说明（Opus 5.5 要的是 updates）：有字的思考块翻成标了 commentary 的正文，空的仍是思考；保活的空增量不算有字；壳拼出来的 partial 也带标记", async () => {
  const { fn } = fakeFetch(() => new Response(sse(PROGRESS_REPLY)));
  const events = await collect(dialect(fn).request(OPUS, CTX, {}));
  expect(events.slice(0, -1)).toEqual([
    { type: "start" },
    { type: "thinking_start" }, { type: "thinking_end", signature: "sig-R" },
    // 见到第一个字才知道是进度：在那之前是「在想」
    { type: "thinking_start" }, { type: "thinking_end" },
    { type: "text_start", phase: "commentary" }, { type: "text_delta", text: "日志里没有，" }, { type: "text_delta", text: "再看配置" }, { type: "text_end" },
    { type: "toolcall_start", toolCallId: "toolu_1", name: "read_file" }, { type: "toolcall_delta", argsText: '{"path":"a.ts"}' }, { type: "toolcall_end" },
  ]);
  expect(doneOf(events).content).toEqual([
    { type: "thinking", thinking: "", signature: "sig-R", origin: ORIGIN },
    { type: "text", text: "日志里没有，再看配置", phase: "commentary", signature: "sig-P", origin: ORIGIN },
    { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
  ]);

  const shell = createProviderStreams(dialect(fn));
  const partials: unknown[] = [];
  for await (const item of shell.stream(OPUS, CTX, {}) as AsyncIterable<{ type: string; partial: AssistantMessage }>) if (item.type === "text_delta") partials.push(item.partial.content);
  expect(partials.at(-1)).toEqual([{ type: "text", text: "日志里没有，再看配置", phase: "commentary" }]);
});

test("Sonnet 5.5 关思考（between_tools）时有字的思考块也是进度说明；普通正文没有标记", async () => {
  const { fn } = fakeFetch(() =>
    new Response(sse([start(), blockStart(0, { type: "thinking", thinking: "先看日志", signature: "sig-P" }), blockStop(0), blockStart(1, { type: "text", text: "好" }), blockStop(1), messageDelta("end_turn"), stop])),
  );
  const done = doneOf(await collect(dialect(fn).request(SONNET, CTX, { thinkingLevel: "off" })));
  expect(done.content).toEqual([
    { type: "text", text: "先看日志", phase: "commentary", signature: "sig-P", origin: { ...ORIGIN, model: "claude-sonnet-5-5" } },
    { type: "text", text: "好" },
  ]);
});

test("参数 JSON 坏掉：不进定稿、不执行，壳只告警一次；一个能执行的都没剩 → 可重试的协议错误", async () => {
  const bad = () =>
    new Response(
      sse([start(), blockStart(0, { type: "tool_use", id: "toolu_1", name: "write_file", input: {} }), delta(0, { type: "input_json_delta", partial_json: '{"path": "a' }), blockStop(0), messageDelta("tool_use"), stop]),
    );
  const events = await collect(dialect(fakeFetch(bad).fn).request(OPUS, CTX, {}));
  expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "protocol", retryable: true } });

  const seen: ProviderEvent[] = [];
  const stream = createProviderStreams(dialect(fakeFetch(bad).fn)).stream(OPUS, CTX, {});
  for await (const item of stream) seen.push(item);
  const warnings = seen.filter((e) => e.type === "warning");
  expect(warnings.length).toBe(1);
  expect(warnings[0]).toMatchObject({ code: "tool_call_dropped", toolCall: { id: "toolu_1", name: "write_file", args: '{"path": "a' } });
});

test("输出在 max_tokens 处截在工具参数中间：截断的那个调用不执行，前面完整的照常交；stopReason 是 max_tokens", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        start(),
        blockStart(0, { type: "tool_use", id: "toolu_1", name: "read_file", input: {} }),
        delta(0, { type: "input_json_delta", partial_json: '{"path":"a.ts"}' }),
        blockStop(0),
        blockStart(1, { type: "tool_use", id: "toolu_2", name: "write_file", input: {} }),
        delta(1, { type: "input_json_delta", partial_json: '{"path":"b.ts","content":"半截' }),
        blockStop(1),
        messageDelta("max_tokens"),
        stop,
      ]),
    ),
  );
  const done = doneOf(await collect(dialect(fn).request(OPUS, CTX, {})));
  expect(done.stopReason).toBe("max_tokens");
  expect(done.content).toEqual([{ type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } }]);
});

test("stop_reason 逐个：refusal → 不可重试的 content_filter（带类别，半截正文留在失败消息里，工具不交）；撞上下文窗口 → context_overflow；pause_turn / stop_sequence / 未知值按 end_turn；end_turn 却带着工具调用 → tool_use", async () => {
  const refused = () =>
    new Response(
      sse([
        start(),
        blockStart(0, { type: "text", text: "" }),
        delta(0, { type: "text_delta", text: "这个我" }),
        blockStop(0),
        blockStart(1, { type: "tool_use", id: "toolu_1", name: "bash", input: {} }),
        delta(1, { type: "input_json_delta", partial_json: '{"command":"ls"}' }),
        blockStop(1),
        messageDelta("refusal", undefined, { type: "refusal", category: "cyber", explanation: "declined" }),
        stop,
      ]),
    );
  const events = await collect(dialect(fakeFetch(refused).fn).request(OPUS, CTX, {}));
  expect(events.some((e) => e.type === "done")).toBe(false);
  const refusal = (events.at(-1) as Extract<ProviderEvent, { type: "error" }>).error;
  expect(refusal).toMatchObject({ source: "provider", code: "content_filter", retryable: false });
  expect(refusal.message).toContain("cyber");
  expect(refusal.message).toContain("declined");
  const failed = await createProviderStreams(dialect(fakeFetch(refused).fn)).stream(OPUS, CTX, {}).result();
  expect(failed.stopReason).toBe("error");
  expect(failed.content[0]).toEqual({ type: "text", text: "这个我" });

  // stop_details 可以是 null：照样判拒答
  const bare = fakeFetch(() => new Response(sse([start(), messageDelta("refusal"), stop])));
  expect(await collect(dialect(bare.fn).request(OPUS, CTX, {}))).toEqual([{ type: "start" }, { type: "error", error: expect.objectContaining({ code: "content_filter" }) }] as never);

  const overflow = fakeFetch(() => new Response(sse([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "写到一半" }), blockStop(0), messageDelta("model_context_window_exceeded"), stop])));
  expect((await collect(dialect(overflow.fn).request(OPUS, CTX, {}))).at(-1)).toMatchObject({ type: "error", error: { code: "context_overflow", retryable: false } });

  for (const reason of ["pause_turn", "stop_sequence", "something_new"]) {
    const f = fakeFetch(() => new Response(sse([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "好" }), blockStop(0), messageDelta(reason), stop])));
    expect(doneOf(await collect(dialect(f.fn).request(OPUS, CTX, {}))).stopReason).toBe("end_turn");
  }

  const mislabeled = fakeFetch(() => new Response(sse([start(), blockStart(0, { type: "tool_use", id: "toolu_1", name: "list", input: {} }), blockStop(0), messageDelta("end_turn"), stop])));
  expect(doneOf(await collect(dialect(mislabeled.fn).request(OPUS, CTX, {}))).stopReason).toBe("tool_use");
});

test("不认识的块（本方言没要的服务端工具之类）整块跳过，不打断后面的正文；没有 start 的裸 text_delta 也收", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        start(),
        blockStart(0, { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: {} }),
        delta(0, { type: "input_json_delta", partial_json: '{"query":"x"}' }),
        blockStop(0),
        delta(1, { type: "text_delta", text: "裸的" }),
        blockStop(1),
        messageDelta("end_turn"),
        stop,
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(OPUS, CTX, {}));
  expect(events.map((e) => e.type)).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
  expect(doneOf(events).content).toEqual([{ type: "text", text: "裸的" }]);
});

test("服务端丢了带回去的思考块（input_transformations）：发一条 warning，这一轮照常", async () => {
  const { fn } = fakeFetch(() =>
    new Response(
      sse([
        start(undefined, {
          input_transformations: [
            { type: "thinking_dropped", path: "messages.1.content.0", reason: "prefix_binding_mismatch" },
            { type: "thinking_dropped", path: "messages.3.content.0", reason: "prefix_binding_mismatch" },
            { type: "thinking_mismatch_allowed", path: "messages.5.content.0", reason: "prefix_binding_mismatch" },
          ],
        }),
        ...textReply("好").slice(1),
      ]),
    ),
  );
  const events = await collect(dialect(fn).request(OPUS, CTX, {}));
  expect(events.map((e) => e.type)).toEqual(["start", "warning", "text_start", "text_delta", "text_end", "done"]);
  const warning = events[1] as Extract<ProviderEvent, { type: "warning" }>;
  expect(warning.code).toBe("thinking_dropped");
  expect(warning.message).toContain("2 个");
  expect(warning.message).toContain("prefix_binding_mismatch");
});

/* ══════════ 请求 ══════════ */

test("请求：POST {baseUrl}/v1/messages，头是 x-api-key + anthropic-version + 思考绑定与进度说明两个 beta；system 在顶层、不是消息；不发采样参数、不发 tool_choice", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const ctx: Context = {
    systemPrompt: "系统提示",
    tools: [
      { name: "read_file", description: "读文件", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "bash", description: "跑命令", input_schema: { type: "object", properties: { command: { type: "string" } } } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "读一下 a.ts" }] },
      { role: "assistant", content: [{ type: "text", text: "好" }, { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "内容", is_error: false }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "bash", input: { command: "false" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "exit 1", is_error: true }] },
    ],
  };
  await collect(anthropicDialect({ baseUrl: "https://api.example.com/", fetchFn: fn }).request(OPUS, ctx, { apiKey: "sk-test", thinkingLevel: "high" }));

  const { url, body, headers } = calls[0]!;
  expect(url).toBe("https://api.example.com/v1/messages");
  expect(headers).toEqual({
    "content-type": "application/json",
    "anthropic-version": "2026-10-21",
    "anthropic-beta": "thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18",
    "x-api-key": "sk-test",
  });
  expect(body).toEqual({
    model: "claude-opus-5-5",
    max_tokens: 128_000,
    stream: true,
    thinking: { type: "adaptive", display: "updates", block_binding: { prefix_mismatch_behavior: "drop_block" } },
    output_config: { effort: "high" },
    system: [{ type: "text", text: "系统提示", cache_control: { type: "ephemeral" } }],
    tools: [
      { name: "read_file", description: "读文件", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "bash", description: "跑命令", input_schema: { type: "object", properties: { command: { type: "string" } } }, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "读一下 a.ts" }] },
      { role: "assistant", content: [{ type: "text", text: "好" }, { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "内容" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_2", name: "bash", input: { command: "false" } }] },
      // 失败用 is_error 位说，正文不加标记；最后一条消息的最后一块是对话的缓存断点
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_2", content: "exit 1", is_error: true, cache_control: { type: "ephemeral" } }] },
    ],
  });
  for (const banned of ["temperature", "top_p", "top_k", "tool_choice", "fallbacks"]) expect(body).not.toHaveProperty(banned);
});

test("缓存断点至多三个：最后一个工具、system、最后一条消息里最后一个能打的块（思考块上不打）；没有工具、没有 system 时只剩对话那一个", async () => {
  const count = (body: unknown): number => (JSON.stringify(body).match(/"cache_control"/g) ?? []).length;

  const bare = fakeFetch(okSse);
  await collect(dialect(bare.fn).request(OPUS, { systemPrompt: null, tools: [], messages: CTX.messages }, {}));
  expect(count(bare.calls[0]!.body)).toBe(1);
  expect(bare.calls[0]!.body).not.toHaveProperty("system");
  expect(bare.calls[0]!.body).not.toHaveProperty("tools");
  expect(bare.calls[0]!.body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "你好", cache_control: { type: "ephemeral" } }] }]);

  // 最后一条是 assistant、以思考块结尾：断点落在它前面那个正文块上
  const tail = fakeFetch(okSse);
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    { role: "assistant", content: [{ type: "text", text: "说到这" }, { type: "thinking", thinking: "接着想", signature: "sig", origin: ORIGIN }] },
  ];
  await collect(dialect(tail.fn).request(OPUS, { ...CTX, messages }, {}));
  expect(count(tail.calls[0]!.body)).toBe(2); // system + 对话
  expect((tail.calls[0]!.body.messages as { content: unknown[] }[])[1]!.content).toEqual([
    { type: "text", text: "说到这", cache_control: { type: "ephemeral" } },
    { type: "thinking", thinking: "接着想", signature: "sig" },
  ]);
});

test("空的 text 块、内容全空的消息不发（这家拒收）；没有正文的工具结果不带 content", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const messages: ProviderMessage[] = [
    { role: "user", content: [{ type: "text", text: "  " }] },
    { role: "user", content: [{ type: "text", text: "真的话" }, { type: "text", text: "" }] },
    { role: "assistant", content: [{ type: "text", text: "\n" }, { type: "tool_use", id: "toolu_1", name: "list", input: null }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "", is_error: false }] },
  ];
  await collect(dialect(fn).request(OPUS, { systemPrompt: "", tools: [], messages }, {}));
  expect(calls[0]!.body).not.toHaveProperty("system");
  expect(calls[0]!.body.messages).toEqual([
    { role: "user", content: [{ type: "text", text: "真的话" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "list", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", cache_control: { type: "ephemeral" } }] },
  ]);
});

test("换模型续跑：别家的工具调用 id（带 . 和 :、或超长）收成这家认的样子，tool_use 与 tool_result 两头一致", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const long = `call_${"x".repeat(80)}`;
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    { role: "assistant", content: [{ type: "tool_use", id: "functions.read:0", name: "read", input: {} }, { type: "tool_use", id: long, name: "read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "functions.read:0", content: "a", is_error: false }, { type: "tool_result", tool_use_id: long, content: "b", is_error: false }] },
  ];
  await collect(dialect(fn).request(OPUS, { ...CTX, messages }, {}));
  const sent = calls[0]!.body.messages as { content: Record<string, unknown>[] }[];
  expect(sent[1]!.content.map((b) => b.id)).toEqual(["functions_read_0", long.slice(0, 64)]);
  expect(sent[2]!.content.map((b) => b.tool_use_id)).toEqual(["functions_read_0", long.slice(0, 64)]);
});

/* ══════════ 思考：档位与回放 ══════════ */

test("thinkingLevel → output_config.effort：照目录的档位表；不选档位不发 effort；Opus 5.5 关不掉（off 一个字节不变），Sonnet 5.5 用 between_tools 关，Haiku 5.5 用 disabled 关", async () => {
  const send = async (model: Model, thinkingLevel?: ThinkingLevel) => {
    const { fn, calls } = fakeFetch(okSse);
    await collect(dialect(fn).request(model, CTX, thinkingLevel === undefined ? {} : { thinkingLevel }));
    return calls[0]!;
  };
  const BINDING = "thinking-binding-controls-2026-08-01";
  const UPDATES = "thinking-display-updates-2026-08-18";

  const levels: [ThinkingLevel, string][] = [["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "xhigh"], ["max", "max"]];
  for (const model of [OPUS, SONNET, HAIKU]) {
    // Haiku 5.5 不在进度说明的支持名单里：照旧要推理摘要，也不带那个 beta
    const updates = model !== HAIKU;
    const ADAPTIVE = { type: "adaptive", display: updates ? "updates" : "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } };
    expect((await send(model)).headers["anthropic-beta"]).toBe(updates ? `${BINDING},${UPDATES}` : BINDING);
    for (const [level, effort] of levels) {
      const { body } = await send(model, level);
      expect(body.output_config).toEqual({ effort });
      expect(body.thinking).toEqual(ADAPTIVE);
    }
    expect(await send(model)).toMatchObject({ body: { thinking: ADAPTIVE } });
    expect((await send(model)).body).not.toHaveProperty("output_config");
  }

  const opusOff = await send(OPUS, "off");
  expect(opusOff.body).toEqual((await send(OPUS)).body);

  // 关掉的形状里不许带 display / block_binding，所以整个换掉；beta 头也跟着不发
  const sonnetOff = await send(SONNET, "off");
  expect(sonnetOff.body.thinking).toEqual({ type: "between_tools" });
  expect(sonnetOff.body).not.toHaveProperty("output_config");
  expect(sonnetOff.headers).not.toHaveProperty("anthropic-beta");

  const haikuOff = await send(HAIKU, "off");
  expect(haikuOff.body.thinking).toEqual({ type: "disabled" });
  expect(haikuOff.headers).not.toHaveProperty("anthropic-beta");
});

test("**两轮回传**：同源、带签名的思考块原样带回（正文为空的也带，redacted 的按 redacted_thinking 带）", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "先读文件", signature: "sig-A", origin: ORIGIN },
        { type: "thinking", thinking: "", signature: "sig-B", origin: ORIGIN },
        { type: "thinking", thinking: "", signature: "opaque", redacted: true, origin: ORIGIN },
        { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "内容", is_error: false }] },
  ];
  await collect(dialect(fn).request(OPUS, { ...CTX, messages }, {}));
  expect((calls[0]!.body.messages as { content: unknown[] }[])[1]!.content).toEqual([
    { type: "thinking", thinking: "先读文件", signature: "sig-A" },
    { type: "thinking", thinking: "", signature: "sig-B" },
    { type: "redacted_thinking", data: "opaque" },
    { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
  ]);
});

test("进度说明带回去：同一个模型还原成原样的 thinking 块、位置不变；别的模型、思考关着、签名还没到的当普通正文带，不丢；只有进度说明的消息也当正文带", async () => {
  const reply: ProviderMessage = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "", signature: "sig-R", origin: ORIGIN },
      { type: "text", text: "再看配置", phase: "commentary", signature: "sig-P", origin: ORIGIN },
      { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
    ],
  };
  const result: ProviderMessage = { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "内容", is_error: false }] };
  const sent = async (model: Model, assistant: ProviderMessage, thinkingLevel?: ThinkingLevel) => {
    const { fn, calls } = fakeFetch(okSse);
    await collect(dialect(fn).request(model, { ...CTX, messages: [...CTX.messages, assistant, result] }, thinkingLevel === undefined ? {} : { thinkingLevel }));
    return (calls[0]!.body.messages as { content: unknown[] }[])[1]!.content;
  };
  const toolUse = { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } };
  expect(await sent(OPUS, reply)).toEqual([{ type: "thinking", thinking: "", signature: "sig-R" }, { type: "thinking", thinking: "再看配置", signature: "sig-P" }, toolUse]);
  expect(await sent(HAIKU, reply)).toEqual([{ type: "text", text: "再看配置" }, toolUse]);
  expect(await sent(SONNET, reply, "off")).toEqual([{ type: "text", text: "再看配置" }, toolUse]);
  expect(await sent(OPUS, { role: "assistant", content: [{ type: "text", text: "半截", phase: "commentary" }, reply.content[2]!] })).toEqual([{ type: "text", text: "半截" }, toolUse]);
  expect(await sent(OPUS, { role: "assistant", content: reply.content.slice(0, 2) })).toEqual([{ type: "text", text: "再看配置" }]);
});

test("不回放的思考：别家的、同一家换了模型的、没有 origin 的老会话、没有签名的半截——都丢掉，不并进正文；只剩思考的 assistant 消息整条不发", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "DeepSeek 想的", signature: "reasoning_content", origin: { provider: "deepseek", api: "openai-completions", model: "deepseek-flash" } },
        { type: "thinking", thinking: "Sonnet 想的", signature: "sig-S", origin: { ...ORIGIN, model: "claude-sonnet-5-5" } },
        { type: "thinking", thinking: "老会话", signature: "sig-old" },
        { type: "thinking", thinking: "半截", origin: ORIGIN },
        { type: "text", text: "正文" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "继续" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "只想了没说", signature: "sig-C", origin: ORIGIN }] },
    { role: "user", content: [{ type: "text", text: "然后呢" }] },
  ];
  await collect(dialect(fn).request(OPUS, { ...CTX, messages }, {}));
  const sent = calls[0]!.body.messages as { role: string; content: Record<string, unknown>[] }[];
  expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "user", "user"]);
  expect(sent[1]!.content).toEqual([{ type: "text", text: "正文" }]);
  expect(JSON.stringify(sent)).not.toContain("想的");
});

test("思考关着的档（Sonnet 5.5 的 off）：历史里的思考块一个都不带——这时发不了 block_binding，历史一旦改过带回去就是 400", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const origin = { ...ORIGIN, model: "claude-sonnet-5-5" };
  const messages: ProviderMessage[] = [
    ...CTX.messages,
    { role: "assistant", content: [{ type: "thinking", thinking: "进度", signature: "sig-A", origin }, { type: "text", text: "正文" }] },
    { role: "user", content: [{ type: "text", text: "继续" }] },
  ];
  await collect(dialect(fn).request(SONNET, { ...CTX, messages }, { thinkingLevel: "off" }));
  expect((calls[0]!.body.messages as { content: unknown[] }[])[1]!.content).toEqual([{ type: "text", text: "正文" }]);

  // 同一段历史、思考开着：照带
  const on = fakeFetch(okSse);
  await collect(dialect(on.fn).request(SONNET, { ...CTX, messages }, {}));
  expect((on.calls[0]!.body.messages as { content: unknown[] }[])[1]!.content).toEqual([{ type: "thinking", thinking: "进度", signature: "sig-A" }, { type: "text", text: "正文" }]);
});

/* ══════════ 图片 ══════════ */

test("图片：用户贴图、工具带回的图都发成 base64 的 image 块（工具的图在结果块自己的 content 里）；不收图的模型省掉并告诉模型，不抛", async () => {
  const png = { type: "image", mimeType: "image/png", data: "AAAA" } as const;
  const messages: ProviderMessage[] = [
    { role: "user", content: [{ type: "text", text: "看图" }, png] },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "shot", input: {} }, { type: "tool_use", id: "toolu_2", name: "shot", input: {} }] },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: "截好了", is_error: false, images: [png, png] },
        { type: "tool_result", tool_use_id: "toolu_2", content: "", is_error: false, images: [png] },
      ],
    },
  ];
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };

  const seeing = fakeFetch(okSse);
  await collect(dialect(seeing.fn).request(OPUS, { ...CTX, messages }, {}));
  const sent = seeing.calls[0]!.body.messages as { content: unknown[] }[];
  expect(sent[0]!.content).toEqual([{ type: "text", text: "看图" }, image]);
  expect(sent[2]!.content).toEqual([
    { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "截好了" }, image, image] },
    { type: "tool_result", tool_use_id: "toolu_2", content: [image], cache_control: { type: "ephemeral" } },
  ]);

  const blind: Model = { provider: "anthropic", id: "text-only", api: ANTHROPIC_MESSAGES_API };
  const unseeing = fakeFetch(okSse);
  await collect(dialect(unseeing.fn).request(blind, { ...CTX, messages }, {}));
  const plain = unseeing.calls[0]!.body.messages as { content: unknown[] }[];
  expect(plain[0]!.content).toEqual([{ type: "text", text: "看图" }, { type: "text", text: "[image omitted: model does not accept image input]" }]);
  expect(plain[2]!.content).toEqual([
    { type: "tool_result", tool_use_id: "toolu_1", content: "截好了\n[2 images returned by this tool call omitted: model does not accept image input]" },
    { type: "tool_result", tool_use_id: "toolu_2", content: "[1 image returned by this tool call omitted: model does not accept image input]", cache_control: { type: "ephemeral" } },
  ]);
  // 目录没说有思考通道、也没给输出上限的模型：不发 thinking，max_tokens 用缺省
  expect(unseeing.calls[0]!.body).not.toHaveProperty("thinking");
  expect(unseeing.calls[0]!.body.max_tokens).toBe(64_000);
  expect(unseeing.calls[0]!.headers).not.toHaveProperty("anthropic-beta");
});

/* ══════════ 错误归类 ══════════ */

const errorBody = (type: string, message: string, details?: Record<string, unknown>) => JSON.stringify({ type: "error", error: { type, message, ...(details ? { details } : {}) }, request_id: "req_1" });

test("HTTP 错误：401 / 403 → auth；400 prompt is too long、413 → 撞窗；别的 400、404 → 不可重试的协议错误；429 → 限流（带 retry-after），消费上限的 429 不重试；500 / 529 → 可重试的 server", async () => {
  const classify = async (status: number, body: string, headers?: Record<string, string>) => {
    const { fn } = fakeFetch(() => new Response(body, { status, ...(headers ? { headers } : {}) }));
    const events = await collect(dialect(fn).request(OPUS, CTX, {}));
    expect(events.length).toBe(1);
    return (events[0] as Extract<ProviderEvent, { type: "error" }>).error;
  };

  expect(await classify(401, errorBody("authentication_error", "invalid x-api-key"))).toMatchObject({ code: "auth", retryable: false });
  expect(await classify(403, errorBody("permission_error", "not allowed"))).toMatchObject({ code: "auth", retryable: false });
  expect(await classify(400, errorBody("invalid_request_error", "prompt is too long: 1200000 tokens > 1000000 maximum"))).toMatchObject({ code: "context_overflow", retryable: false });
  expect(await classify(413, errorBody("request_too_large", "Request exceeds the maximum allowed number of bytes"))).toMatchObject({ code: "context_overflow", retryable: false });
  expect(await classify(400, errorBody("invalid_request_error", "max_tokens: 200000 > 128000, which is the maximum allowed"))).toMatchObject({ code: "protocol", retryable: false });
  expect(await classify(404, errorBody("not_found_error", "model: claude-opus-9"))).toMatchObject({ code: "protocol", retryable: false });

  const limited = await classify(429, errorBody("rate_limit_error", "Too many requests"), { "retry-after": "7" });
  expect(limited).toMatchObject({ code: "rate_limit", retryable: true, retryAfterMs: 7000 });
  const capped = await classify(429, errorBody("rate_limit_error", "spend limit reached", { error_code: "enforced_spend_limit_reached" }));
  expect(capped).toMatchObject({ code: "rate_limit", retryable: false });
  expect(capped).not.toHaveProperty("retryAfterMs");

  expect(await classify(500, errorBody("api_error", "Internal server error"))).toMatchObject({ code: "server", retryable: true });
  expect(await classify(529, errorBody("overloaded_error", "Overloaded"))).toMatchObject({ code: "server", retryable: true });
});

test("流里的 error 事件按 error.type 分：过载、api_error 可重试，限流可重试，上下文超限是撞窗，其余不可重试；已流出的正文留在失败消息里", async () => {
  const withError = (type: string, message: string) => () =>
    new Response(sse([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "写到一半" }), { type: "error", error: { type, message } } as never]));
  const cases: [string, string, string, boolean][] = [
    ["overloaded_error", "Overloaded", "server", true],
    ["api_error", "Internal server error", "server", true],
    ["rate_limit_error", "slow down", "rate_limit", true],
    ["invalid_request_error", "prompt is too long", "context_overflow", false],
    ["invalid_request_error", "something else", "protocol", false],
    ["authentication_error", "bad key", "auth", false],
    ["brand_new_error", "?", "protocol", false],
  ];
  for (const [type, message, code, retryable] of cases) {
    const events = await collect(dialect(fakeFetch(withError(type, message)).fn).request(OPUS, CTX, {}));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { source: "provider", code, retryable } });
  }
  const msg = await createProviderStreams(dialect(fakeFetch(withError("overloaded_error", "Overloaded")).fn)).stream(OPUS, CTX, {}).result();
  expect(msg.stopReason).toBe("error");
  expect(msg.content).toEqual([{ type: "text", text: "写到一半" }]);
});

test("壳不重试：429 之后不会自己去拿第二个响应", async () => {
  const { fn, calls } = fakeFetch(() => new Response(errorBody("rate_limit_error", "Too many requests"), { status: 429 }), okSse);
  const msg = await createProviderStreams(dialect(fn)).stream(OPUS, CTX, {}).result();
  expect(calls.length).toBe(1);
  expect(msg.error).toMatchObject({ code: "rate_limit", retryable: true });
});

test("流在终结事件之前断开（没有 stop_reason 也没有 message_stop）：network 可重试，不当成 end_turn；有 stop_reason、没等到 message_stop 就关连接：内容已完整，照常 done", async () => {
  const cut = fakeFetch(() => new Response(sse([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "Hello, wor" })])));
  const events = await collect(dialect(cut.fn).request(OPUS, CTX, {}));
  expect(events.some((e) => e.type === "done")).toBe(false);
  expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "network", retryable: true } });

  const complete = fakeFetch(() => new Response(sse(textReply("好").slice(0, -1))));
  expect(doneOf(await collect(dialect(complete.fn).request(OPUS, CTX, {}))).content).toEqual([{ type: "text", text: "好" }]);
});

test("请求体构造失败：不发请求，以不可重试的 internal 错误收场", async () => {
  const { fn, calls } = fakeFetch(okSse);
  const ctx: Context = { ...CTX, tools: [{ name: "t", description: "d", input_schema: { type: "object", default: 1n } as never }] };
  const events = await collect(dialect(fn).request(OPUS, ctx, { apiKey: "k" }));
  expect(calls.length).toBe(0);
  expect(events).toEqual([{ type: "error", error: expect.objectContaining({ source: "provider", code: "internal", retryable: false }) }] as never);
});

/** 先吐一段、然后再也不吐的 body（连接开着）。 */
function stalledBody(): { body: ReadableStream<Uint8Array>; waiting: Promise<void> } {
  let markWaiting!: () => void;
  const waiting = new Promise<void>((r) => (markWaiting = r));
  const first = new TextEncoder().encode(sse([start(), blockStart(0, { type: "text", text: "" }), delta(0, { type: "text_delta", text: "hel" })]));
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

test("流空闲到点（与 OpenAI 兼容方言同一个上限）：中止这次请求，以可重试的 timeout 收场，已流出的正文留在失败消息里", async () => {
  const { body, waiting } = stalledBody();
  const fetchFn = (async () => new Response(body)) as unknown as typeof fetch;
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 1000; i++) await Promise.resolve();
  };
  jest.useFakeTimers();
  try {
    let msg: AssistantMessage | undefined;
    void createProviderStreams(dialect(fetchFn))
      .stream(OPUS, CTX, { apiKey: "k" })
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
  const result = createProviderStreams(dialect(fetchFn)).stream(OPUS, CTX, { apiKey: "k", signal: ac.signal }).result();
  await waiting;
  ac.abort(new AbortReason("user"));
  expect((await result).stopReason).toBe("aborted");
});

/* ══════════ provider ══════════ */

test("anthropic provider 的目录：三款现役型号，缺省 Opus 5.5，id 不带日期后缀；都是 1M 窗口、128K 输出、收图、有思考通道", () => {
  expect(provider.id).toBe("anthropic");
  expect(provider.baseUrl).toBe("https://api.anthropic.com");
  expect(provider.defaultModelId).toBe("claude-opus-5-5");
  expect(provider.getModels().map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"]);
  for (const model of provider.getModels()) {
    expect(model.provider).toBe("anthropic");
    expect(model.api).toBe(ANTHROPIC_MESSAGES_API);
    expect(model.capabilities).toEqual({ reasoning: true, vision: true, contextWindow: 1_000_000, maxOutputTokens: 128_000, ...(model.id === "claude-haiku-5-5" ? {} : { progressUpdates: true }) });
  }
  // Opus 5.5 的思考关不掉：目录不假装能关
  expect(OPUS.thinkingLevelMap).not.toHaveProperty("off");
  expect(SONNET.thinkingLevelMap).toHaveProperty("off");
  expect(HAIKU.thinkingLevelMap).toHaveProperty("off");
});

test("取 key：只认 ANTHROPIC_API_KEY（不认 ECHO_LLM_API_KEY）；它在不传给子进程的那张名单里；没配 = undefined", async () => {
  const saved = { a: process.env.ANTHROPIC_API_KEY, e: process.env.ECHO_LLM_API_KEY };
  try {
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ECHO_LLM_API_KEY = "sk-generic";
    expect(await anthropicProvider().auth.apiKey!.resolve({})).toBeUndefined();
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    expect(await anthropicProvider().auth.apiKey!.resolve({})).toEqual({ apiKey: "sk-ant-test", env: "ANTHROPIC_API_KEY" });
  } finally {
    for (const [name, value] of [["ANTHROPIC_API_KEY", saved.a], ["ECHO_LLM_API_KEY", saved.e]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  expect(BUILTIN_PROVIDER_KEY_ENV).toContain("ANTHROPIC_API_KEY");
});

test("Models 整链：setProvider → getModel → stream → 定稿，请求打到 api.anthropic.com/v1/messages、key 在 x-api-key 里；baseUrl 可覆盖；没配 key 诚实报 auth 错", async () => {
  const saved = process.env.ANTHROPIC_API_KEY;
  try {
    const { fn, calls } = fakeFetch(okSse);
    const models = new Models();
    models.setProvider(anthropicProvider({ fetchFn: fn }));
    const model = models.getModel("anthropic", "claude-sonnet-5-5")!;

    delete process.env.ANTHROPIC_API_KEY;
    const refused = await models.complete(model, CTX);
    expect(refused.error).toMatchObject({ code: "auth", retryable: false });
    expect(calls.length).toBe(0);

    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    const msg = await models.complete(model, CTX);
    expect(msg.content).toEqual([{ type: "text", text: "好" }]);
    expect(msg.model).toEqual({ provider: "anthropic", id: "claude-sonnet-5-5" });
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["x-api-key"]).toBe("sk-ant-test");
    expect(calls[0]!.headers).not.toHaveProperty("authorization");
    expect(calls[0]!.body.model).toBe("claude-sonnet-5-5");

    const moved = fakeFetch(okSse);
    const elsewhere = new Models();
    elsewhere.setProvider(anthropicProvider({ baseUrl: "https://gateway.example.com/anthropic", fetchFn: moved.fn }));
    await elsewhere.complete(elsewhere.getModel("anthropic", "claude-opus-5-5")!, CTX);
    expect(moved.calls[0]!.url).toBe("https://gateway.example.com/anthropic/v1/messages");
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  }
});
