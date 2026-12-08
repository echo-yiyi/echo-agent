// `StreamOptions` 上两个只供看的口子的契约，内建的三个方言都守：
//   · `onPayload`：请求体成形之后、发出之前调一次，交的就是发出去的那份；
//   · `onResponse`：fetch 拿到响应之后、判状态码之前调一次，交一个没有 body 的 `Response`（状态码、响应头），body 仍归方言读。
// 两个都是回调抛错不影响这次请求。此前（初始提交起）它们只有类型声明，没有一个方言调用（2026-12-08 真 key 实测时发现）。

import { test, expect } from "bun:test";
import { anthropicProvider } from "../src/provider/anthropic.ts";
import { openaiProvider } from "../src/provider/openai.ts";
import { Models } from "../src/provider/models.ts";
import type { Model, Provider } from "../src/provider/types.ts";
import type { Context } from "../src/messages.ts";

const CTX: Context = { systemPrompt: "你是测试员", messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }], tools: [] };

/** 每次都回 500、带一个 request id：两个口子都在判状态码之前调，用不着一个成功的流。 */
function fakeFetch(): { fn: typeof fetch; bodies: unknown[] } {
  const bodies: unknown[] = [];
  const fn = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("boom", { status: 500, headers: { "x-request-id": "req_1" } });
  }) as typeof fetch;
  return { fn, bodies };
}

/** 三个内建方言各挑一款：chat/completions（gpt-4.1）、responses（GPT-5.6 Sol）、Anthropic Messages。 */
const cases: { dialect: string; make: (fetchFn: typeof fetch) => Provider; pick: (p: Provider) => Model }[] = [
  { dialect: "openai-completions", make: (fetchFn) => openaiProvider({ fetchFn }), pick: (p) => p.getModels().find((m) => m.id === "gpt-4.1")! },
  { dialect: "openai-responses", make: (fetchFn) => openaiProvider({ fetchFn }), pick: (p) => p.getModels().find((m) => m.id === "gpt-5.6-sol")! },
  { dialect: "anthropic-messages", make: (fetchFn) => anthropicProvider({ fetchFn }), pick: (p) => p.getModels()[0]! },
];

test("onPayload：三个内建方言都在发出之前调一次，交的就是发出去的请求体；回调抛错不影响请求", async () => {
  for (const c of cases) {
    const { fn, bodies } = fakeFetch();
    const provider = c.make(fn);
    const model = c.pick(provider);
    expect(model.api).toBe(c.dialect);
    const models = new Models();
    models.setProvider(provider);

    const seen: unknown[] = [];
    const msg = await models.complete(model, CTX, { apiKey: "sk-test", onPayload: (p) => seen.push(p) });
    expect(seen).toEqual(bodies);
    expect(seen).toHaveLength(1);
    expect(msg.error).toMatchObject({ code: "server" });

    // 回调抛错：照样发出、照样是那个 500，不变成 internal
    const throwing = await models.complete(model, CTX, {
      apiKey: "sk-test",
      onPayload: () => {
        throw new Error("回调自己坏了");
      },
    });
    expect(bodies).toHaveLength(2);
    expect(throwing.error).toMatchObject({ code: "server" });
  }
});

test("onResponse：三个内建方言都在判状态码之前调一次，交没有 body 的 Response（状态码、响应头）；body 仍归方言读；回调抛错不影响请求；fetch 抛错不调", async () => {
  for (const c of cases) {
    const { fn } = fakeFetch();
    const provider = c.make(fn);
    const model = c.pick(provider);
    const models = new Models();
    models.setProvider(provider);

    const seen: unknown[] = [];
    const msg = await models.complete(model, CTX, { apiKey: "sk-test", onResponse: (r) => seen.push(r) });
    expect(seen).toHaveLength(1);
    const res = seen[0] as Response;
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(500);
    expect(res.headers.get("x-request-id")).toBe("req_1");
    expect(res.body).toBeNull();
    // 方言照样读到了 body：错误里带着它
    expect(msg.error).toMatchObject({ code: "server" });
    expect(msg.error?.message).toContain("boom");

    const throwing = await models.complete(model, CTX, {
      apiKey: "sk-test",
      onResponse: () => {
        throw new Error("回调自己坏了");
      },
    });
    expect(throwing.error).toMatchObject({ code: "server" });
    expect(throwing.error?.message).toContain("boom");

    // 连接没建起来：没有响应，不调
    const offline = c.make((async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch);
    const offlineModels = new Models();
    offlineModels.setProvider(offline);
    const none: unknown[] = [];
    const failed = await offlineModels.complete(c.pick(offline), CTX, { apiKey: "sk-test", onResponse: (r) => none.push(r) });
    expect(failed.error).toMatchObject({ code: "network" });
    expect(none).toHaveLength(0);
  }
});
