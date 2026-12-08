// `StreamOptions.onPayload` 的契约：内建的三个方言在请求体成形之后、发出之前各调一次，交的就是发出去的那份；
// 回调抛错不影响这次请求。此前（初始提交起）它只有类型声明，没有一个方言调用（2026-12-08 真 key 实测时发现）。

import { test, expect } from "bun:test";
import { anthropicProvider } from "../src/provider/anthropic.ts";
import { openaiProvider } from "../src/provider/openai.ts";
import { Models } from "../src/provider/models.ts";
import type { Model, Provider } from "../src/provider/types.ts";
import type { Context } from "../src/messages.ts";

const CTX: Context = { systemPrompt: "你是测试员", messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }], tools: [] };

/** 每次都回 500：`onPayload` 在发出之前调，用不着一个成功的流。 */
function fakeFetch(): { fn: typeof fetch; bodies: unknown[] } {
  const bodies: unknown[] = [];
  const fn = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("boom", { status: 500 });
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
