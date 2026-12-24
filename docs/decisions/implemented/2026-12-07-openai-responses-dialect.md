# OpenAI 的推理模型边想边用工具：Responses 方言，GPT-5.6 三款搬过去

> 状态:implemented · 提出 2026-12-07（OpenAI 的模型带工具时只能关着推理跑；参照 pi 的 `openai-responses` 实现）· 拍板 2026-12-07（用户批准的方案：新方言 fetch 直写进 core、不改消息类型、无状态重发整段历史）· 落地 `packages/core/src/provider/openai-responses.ts`，判据见文末 · 2026-12-08 用真 key 跑过一轮，按实测改了两处（见「真 key 实测」）

**给谁看**：改这个方言、往 OpenAI 目录里加模型、或排查 OpenAI 请求被拒的人。假设已知[写方言的契约](../../../packages/core/src/provider/dialect.ts#symbol=Dialect)（只做翻译，不重试、不累积 partial、不编造 usage）、思考块的来源判据（[`ThinkingBlock`](../../../packages/core/src/messages.ts#symbol=ThinkingBlock) 的 `origin`），以及 [Anthropic 方言那条记录](2026-11-26-anthropic-provider.md)——本方言的骨架照它写。

## 现状（拍板前）

core 有两个方言：OpenAI 兼容（`chat/completions`）与 Anthropic Messages。OpenAI 本家的 GPT-5.6 三款（Sol / Terra / Luna）挂在 Chat Completions 上，而那里带工具调用时 `reasoning_effort` 只许 `none`（官方迁移指南：「Starting with GPT-5.4, Chat Completions does not support tool calling with `reasoning_effort` values other than `none`」）。本仓每个请求都带工具，所以目录用 `params` 把它们的推理强制关掉，当非推理模型用；只在 Responses 上有的模型因为没有方言一个都没进。

## 决定

下面每一条的依据是 OpenAI 官方文档（developers.openai.com）2026-12 的版本：[Responses 的 create 参考](https://developers.openai.com/api/reference/resources/responses/methods/create)、[streaming events 参考](https://developers.openai.com/api/reference/resources/responses/streaming-events)、[function calling 指南](https://developers.openai.com/api/docs/guides/function-calling)、[reasoning 指南](https://developers.openai.com/api/docs/guides/reasoning)。标「推断」的是文档没有明说、按本仓的情况取的。

1. **方言** [`openaiResponsesDialect`](../../../packages/core/src/provider/openai-responses.ts#symbol=openaiResponsesDialect)：`POST {baseUrl}/responses`，流式，`authorization: Bearer`。baseUrl 与 OpenAI 兼容方言是同一个（`https://api.openai.com/v1`）。system 提示放请求顶层的 `instructions`。fetch 直写，core 仍零运行时依赖；骨架与 Anthropic 方言相同：先成形请求体 → 空闲计时下 fetch → HTTP 错误归类 → 逐行读 SSE → 一个 `Turn` 吃事件、收尾。
2. **无状态**：请求带 `store: false`，每轮重发整段历史（本仓一贯的做法）；不用 `previous_response_id`。有思考通道的模型另带 `include: ["reasoning.encrypted_content"]`——官方现在说无状态时密文缺省就带、这个值只为兼容才收，仍然发，因为它是各版本都认的写法。
3. **推理条目存在 `ThinkingBlock.signature` 里，不改消息类型**（[`reasoningSignature`](../../../packages/core/src/provider/openai-responses.ts#symbol=reasoningSignature)）：存成 JSON `{ type: "reasoning", id, summary, encrypted_content }`，取自 `response.output_item.done`（官方说 `added` 时的密文可能还不完整）。没有密文的推理条目不存签名——`store: false` 下服务端凭 id 找不到它，带回去只会被拒；它的摘要仍作为思考的字留着给人看。摘要就是壳上显示的思考文字，几段摘要之间隔一个空行。pi 同样把推理条目整个存进思考块的签名。
4. **回放**（[`assistantItems`](../../../packages/core/src/provider/openai-responses.ts#symbol=assistantItems)）：assistant 消息按块的原顺序平铺成条目——思考 → `reasoning`、正文 → `{ role: "assistant", content }`、工具调用 → `function_call`（官方要求带回的条目保持原顺序）。思考只在同 provider + 同 api + 同 model、且签名是本方言存的推理条目时回放；别家的、换了模型的、没有 origin 的老会话、流断在推理中间没有签名的，一律丢掉，不并进正文。**推断**（官方文档没写）：推理条目后面跟着的不是它引出的东西时，服务端可能拒收整个请求，而这条消息留在 transcript 里、之后每次请求都带着它；所以最后一个正文或工具调用之后的推理不带，只剩思考的整条消息也不发——与另两个方言「思考挂在有内容的消息上带回去」是同一个取舍。
5. **思考档位**：有思考通道的模型缺省发 `reasoning: { summary: "auto" }`（[`REASONING_DEFAULT`](../../../packages/core/src/provider/openai-responses.ts#symbol=REASONING_DEFAULT)，`auto` 是这个模型最详细的那档摘要）；深度由目录的档位表发 `reasoning.effort`（[`GPT_5_6_LEVELS`](../../../packages/core/src/provider/openai.ts#symbol=GPT_5_6_LEVELS)）。合并规则与另两个方言相同（缺省 < 档位 < `params`，浅合并），所以档位表的每一档都自己带上 `summary: "auto"`。三款的模型页写的是 none / low / medium（缺省）/ high / xhigh / max：`off` 发 `none`（真关），`minimal` 这三款不收，按 low 发。
6. **工具**：定义写成 `{ type: "function", name, description, parameters, strict: false }`。`strict: false` 要显式写——官方说 Responses 不写时会试着把 schema 规整成严格模式（所有字段必填、不许多余字段），本仓的工具 schema 有可选参数。`ToolUseBlock.id` 存的就是 `call_id`，发出去时过 [`toolCallId`](../../../packages/core/src/provider/openai.ts#symbol=toolCallId) 收成 64 个字符以内的 `[A-Za-z0-9_-]`（2026-12-08 按实测加：别家的 id 超过 64 个字符整条请求 400；调用与结果两头同一个函数，配对不散）；条目自己的 `fc_…` id 不存也不发（不发时服务端不拿它去配对推理条目，pi 对换了模型的调用也是这么做的）。工具结果是 `function_call_output`：这家没有 is_error 位，失败在正文前加 `[tool execution failed]`（与 OpenAI 兼容方言同一句）。
7. **图片**：用户贴图发成 `input_image`（base64 data URL）。工具带回的图放进 `function_call_output.output` 的数组里（`input_text` + `input_image`）——create 参考里 output 可以是文本、图、文件三种内容的数组，function calling 指南也写了「For functions that return images or files, you can pass an array of image or file objects instead of a string」。目录没标收图的模型：两种图都换成一句文字说明、请求照发（与另两个方言同一做法）。
8. **usage**（[`Turn.usage`](../../../packages/core/src/provider/openai-responses.ts#symbol=Turn.usage)）：这家的 `input_tokens` 是整个输入、已经含缓存命中的部分，原样填 `inputTokens`；`input_tokens_details.cached_tokens` 填 `cachedInputTokens`。推理 token 算在 `output_tokens` 里，`Usage` 不单列。终结事件没带 usage 就是 null。
9. **收尾**：这家没有 finish_reason，看终结事件。
   - `response.completed`：出过工具调用条目就是 `tool_use`，否则 `end_turn`；工具调用条目全部无效（参数不可解析、没有名字）时按可重试的协议错误交（与另两个方言同一对兜底）。
   - `response.incomplete`：`max_output_tokens` → `max_tokens`（截在参数中间的调用不执行，前面完整的照常交）；`content_filter` → 不可重试的 `content_filter`；其余原因与没给原因的（[`incompleteError`](../../../packages/core/src/provider/openai-responses.ts#symbol=incompleteError)）→ 不可重试的协议错误，不把半截当完整回复提交。
   - 消息里出现 `refusal` → 不可重试的 `content_filter`（与 Anthropic 方言的 `stop_reason: refusal` 同一处理），这一轮的工具不执行。
   - `response.failed`（[`classifyFailed`](../../../packages/core/src/provider/openai-responses.ts#symbol=classifyFailed)）：官方错误码里明说审核的两个（`bio_policy`、`misalignment_policy_violation`）→ `content_filter`；其余按流里 `error` 事件的同一套规则。
   - 流里的 `error` 事件（[`classifyErrorEvent`](../../../packages/core/src/provider/openai-responses.ts#symbol=classifyErrorEvent)）：用 OpenAI 兼容方言那一份 [`classifyStreamError`](../../../packages/core/src/provider/openai.ts#symbol=classifyStreamError)（错误码是同一套：`rate_limit_exceeded` 可重试、`server_error` 可重试、`context_length_exceeded` 是撞窗、余额 / 额度用完是不重试的 `rate_limit`、其余不可重试）。字段先读 `error` 里那层、没有再退到事件顶层：真端点把 `type` / `code` / `message` 包在 `error` 里，参考文档写在顶层（2026-12-08 实测发现，原来只读顶层，原因整个丢掉）。
   - 没见到 `response.completed` / `response.incomplete` 连接就关了（兼容网关发了 `[DONE]` 也算）→ 可重试的 network 错误。
10. **两份私有拷贝合成一份**：HTTP 状态归类 [`classifyHttp`](../../../packages/core/src/provider/openai.ts#symbol=classifyHttp) 与同源判据 [`isSameOrigin`](../../../packages/core/src/provider/openai.ts#symbol=isSameOrigin) 原来在 OpenAI 兼容与 Anthropic 两个方言里各有一份，现在只在 `openai.ts` 留一份、加 `export`（不进包的公共导出），三个方言都用它。2026-12-08 起工具调用 id 的收口 [`toolCallId`](../../../packages/core/src/provider/openai.ts#symbol=toolCallId) 也从 Anthropic 方言挪到这里，Anthropic 与 Responses 两个方言共用（行为与原来 Anthropic 那份逐字相同）。两份 `classifyHttp` 唯一的差别——Anthropic 的月度消费上限 429 不重试——成了一个可选参数，由 Anthropic 方言传入，两家的行为都没变。放 `openai.ts` 而不是 `dialect.ts`，是沿用 [Anthropic 那条记录第 2 条](2026-11-26-anthropic-provider.md)「公用件留在 `openai.ts`、加 export」的做法；而且 `classifyHttp` 要用 `openai.ts` 里的撞窗说法与等待头，放进 `dialect.ts` 会让它反过来引 `openai.ts`、成环。
11. **`openai.ts` 与 `openai-responses.ts` 互相引用**：后者用前者的公用件，前者的 `openaiProvider` 装后者的方言。两边模块顶层都不碰对方的 const / class（只在函数体里用），所以谁先被加载都一样；构建产物在 Node 上按两种加载顺序各试过一次。往任一边的顶层加引用对方常量的代码之前要先想到这一点。
12. **目录**（[`openaiProvider`](../../../packages/core/src/provider/openai.ts#symbol=openaiProvider)）：一个端点、两个方言，按 `Model.api` 分派（`createProvider` 的 map 形式）。GPT-5.6 三款改走 Responses，去掉强制 `none` 的 `params`，标 `reasoning: true`。数按官方模型页（2026-12-07 核过 [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol)、[Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra)、[Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna)）：上下文 1,050,000（其中输入至多 922,000）、输出上限 128,000（含推理 token，方言发成 `max_output_tokens`）、收图、两个端点都支持。输出上限这次填上了：压缩按「窗口 − 输出上限」留余量，1,050,000 − 128,000 正好是官方的最大输入。`gpt-4.1` / `gpt-4.1-mini` 留在 Chat Completions，缺省模型仍是 `gpt-5.6-sol`。`cost` 照旧不填，目录照旧是静态的。
13. **只在 Responses 上有的模型一个没加**。核过的两个候选：[`gpt-5.5-pro`](https://developers.openai.com/api/docs/models/gpt-5.5-pro) 的模型页功能清单里没有 streaming，本方言只会流式请求；[`gpt-5.4-pro`](https://developers.openai.com/api/docs/models/gpt-5.4-pro) 只在 Responses 上、支持 streaming 与 function calling、1,050,000 上下文、128,000 输出、effort 只有 medium / high / xhigh，数都核得到，但它是上一代，页上写着「some requests may take several minutes」——推理阶段流上要是没有字节，过了 [`STREAM_IDLE_TIMEOUT_MS`](../../../packages/core/src/provider/openai.ts#symbol=STREAM_IDLE_TIMEOUT_MS) 就会被当成空闲掐掉重试，没有 key 验证不了，所以没进。`gpt-5.3-codex` 等此前点名的 codex 型号在[模型总表](https://developers.openai.com/api/docs/models/all)里已进了 Deprecated。

## Non-Goals

- 不改 `Message` / `ContentBlock` / `Usage` 的形状：推理条目借 `signature` 存，推理 token 不单列。（2026-12-24 起 `TextBlock` 多了 `phase`，见 [中途说明与最终回答](2026-12-24-commentary-phase.md)。）
- 不用 `store: true` / `previous_response_id`，不做服务端压缩：压缩仍是本仓自己的管线。
- 不发 `prompt_cache_key`，不发服务端工具（web search、code interpreter 等）。
- 不处理 Azure 的差异（例如密文只在 `response.completed` 里补发）。
- 不刷 OpenAI 目录的其余部分：模型总表现在的旗舰是 GPT-6.2 Astra / Sol、GPT-6.1 Terra、GPT-6 Luna（两个端点都支持，不属于「只在 Responses 上」），`gpt-4.1` / `gpt-4.1-mini` 已列进 Deprecated。要不要换，另行拍板。

## 真 key 实测（2026-12-08）

用用户的 OpenAI key 对 `api.openai.com` 跑了一轮：经 `Models.complete` 发真请求，fetch 外面包一层只读的记录（状态码、原始 SSE、流上相邻两块的间隔）。脚本不进仓库。余额在测到一半时用完，后面的请求都以「余额用完」收场——但这些请求拿到了 HTTP 200、进了流才报错，说明它们**过了请求校验**，下面有两条结论就是这么读出来的。

**验过、成立的**

- 请求体被接受：Sol、Terra 的 off / high，Luna 的 off / minimal / low / medium / high / xhigh / max，共 12 个带工具的请求全过。截下来的请求体：off 是 `reasoning: { effort: "none" }`，其余档是 `{ effort, summary: "auto" }`；`include`、`store: false`、`max_output_tokens: 128000`、工具的 `strict: false` 都在。
- 带 `summary: "auto"` 不被拒、拿得到摘要：Luna 的 max 档拿到约 3.2 万字摘要。**这个账号有没有通过组织验证不知道**，所以「没通过验证的组织会怎样」仍没确认（见下）。
- 调工具后带着工具结果续第二轮，答案用上了工具结果（Luna、high 档）。
- 没有正文的工具结果发成 `output: ""` 被接受。
- 推理阶段流上有字节：Luna 的 max 档一道算术题想了约 20 分钟，流上相邻两块最长间隔约 6 秒，远在 [`STREAM_IDLE_TIMEOUT_MS`](../../../packages/core/src/provider/openai.ts#symbol=STREAM_IDLE_TIMEOUT_MS) 之内。同一个请求吃满了 128,000 的输出上限、没给出答案：max 档在难题上可能把整段输出预算都花在推理上。
- `call_id` 带 `.`、`:` 能过校验（60 个字符的 `toolu_01.call:…` 与 Kimi 式的 `functions.lookup:0` 都进了流）；64 个字符的也能过。

**实测与文档不符、已改的**

- `call_id` 至多 64 个字符：84 个与 65 个都是 400 `string_above_max_length`，整条请求被拒。改：发出前过 [`toolCallId`](../../../packages/core/src/provider/openai.ts#symbol=toolCallId)（第 6 条）。它同时把 `.`、`:` 换成 `_`——实测这两个字符不收也行，沿用 Anthropic 那份是为了两个方言一个口径。
- 流里 `error` 事件的字段包在 `error` 里，不在顶层（第 9 条）。原来只读顶层，余额用完时用户只看到「上游在流中报错」。
- 余额用完不是 HTTP 429，而是 200 之后流里的 `error` 事件（`type: "insufficient_quota"`、`code: "credit_balance_exhausted"`）接 `response.failed`。原来按兜底归成不可重试的 `protocol`；用户 2026-12-08 拍板改归**不重试的 `rate_limit`**，与 Anthropic 月度消费上限同一处理——规则在两个 OpenAI 方言共用的 [`classifyStreamError`](../../../packages/core/src/provider/openai.ts#symbol=classifyStreamError) 里，所以兼容方言流里的同一种错误也这么归。报错文本带原因与错误码。HTTP 429 那条路（[`classifyHttp`](../../../packages/core/src/provider/openai.ts#symbol=classifyHttp)）没动，见下面「没测成的」最后一条。

**顺带发现、已改**：[`StreamOptions`](../../../packages/core/src/provider/types.ts#symbol=StreamOptions) 的 `onPayload` 从初始提交起只有类型声明，三个方言都没调用（这次想用它看请求体才发现）。用户 2026-12-08 定为接上而不是删掉：三个方言在请求体成形之后、发出之前各调一次，回调抛错被吞掉；约定写在它的 JSDoc 里。同一类型上的 `onResponse` 同样没有调用方；用户同日定为交 HTTP 响应：三个方言在 fetch 拿到响应之后、判状态码之前各调一次，交一个**没有 body 的 `Response`**（状态码、状态文字、响应头）——body 是方言要读的流，回调读掉它请求就坏了，克隆又会在回调不读时把整段响应堆在内存里。fetch 抛错、没拿到响应的不调；回调抛错同样被吞掉。参数类型仍是 `unknown`（收窄成 `Response` 是改公共 API，没做）。

**没测成的**（余额用完）

- 缓存命中：每轮整段重发时 `cached_tokens` 能不能连续命中。
- 第二轮实际带回了几个推理条目、`input_transformations` 里有没有丢弃——第 4 条的「推断」仍没验证到。这一轮 Luna 第一轮只出了 18 个输出 token、没有摘要。
- 没通过组织验证的组织带 `summary: "auto"` 是被拒还是只是拿不到摘要。被拒的话，那样的账号上每个请求都会失败。
- 额度用完以 HTTP 429（`insufficient_quota`）的形式回来时，是否仍按可重试的限流处理（与 OpenAI 兼容方言今天的行为相同）。这次见到的余额用完走的是流里的 `error` 事件，不是 429。

## 验收

- [请求体与请求头](../../../packages/core/test/openai-responses.test.ts#test=请求post-baseurlresponsesbearer-鉴权storefalse-带回推理密文instructions-放-system工具-strictfalse条目按原顺序推理回放正文functioncall-与-functioncalloutput-配对)：整份请求体逐字段相等，含推理条目回放与 `function_call` / `function_call_output` 的配对；不出现 `previous_response_id`、`prompt_cache_key`。
- [档位表](../../../packages/core/test/openai-responses.test.ts#test=thinkinglevel-reasoning三款-六档照目录的档位表minimal-按-low每档都带-summary不选档位只发-summaryoff-发-effort-none真关)：三款 × 六档的 effort 都带 summary；不选档位只发 summary；`off` 发 `none`。
- [推理摘要与签名](../../../packages/core/test/openai-responses.test.ts#test=推理摘要分段的摘要以空行隔开推理条目id摘要密文存进签名盖来源没流出摘要的用-done-里的补上没有密文的只留字不存签名)；[不回放的几种](../../../packages/core/test/openai-responses.test.ts#test=不回放的思考别家的同一家换了模型的没有-origin-的老会话没有签名的半截签名不是推理条目的都丢掉不并进正文正文与工具调用之后的推理不带只剩思考的-assistant-消息整条不发)。
- [别家的工具调用 id 收口](../../../packages/core/test/openai-responses.test.ts#test=别家的工具调用-id-收成这家认的样子a-za-z0-9-至多-64-个字符实测-65-个就-400调用与结果两头同一个值配对不散自家的-call-原样)：84 个字符、带 `.` `:` 的 id 收成 64 个字符以内，`function_call` 与 `function_call_output` 两头同一个值；自家的 `call_…` 原样。
- [`onPayload`](../../../packages/core/test/provider-stream-hooks.test.ts#test=onpayload三个内建方言都在发出之前调一次交的就是发出去的请求体回调抛错不影响请求)：三个内建方言各调一次，交的与发出去的相等；回调抛错不改变结果。
- [`onResponse`](../../../packages/core/test/provider-stream-hooks.test.ts#test=onresponse三个内建方言都在判状态码之前调一次交没有-body-的-response状态码响应头body-仍归方言读回调抛错不影响请求fetch-抛错不调)：三个内建方言各调一次，交的 `Response` 带状态码与响应头、`body` 为 null，方言照样读到了 body；回调抛错不改变结果；fetch 抛错不调。
- [工具调用的流式参数](../../../packages/core/test/openai-responses.test.ts#test=工具调用参数增量边收边发callid-当工具调用-id参数只在-done-里的也收正常收尾带着工具调用-tooluse)；[无效调用的兜底](../../../packages/core/test/openai-responses.test.ts#test=参数-json-坏掉或调用没有名字不进定稿不执行各告警一次一个能执行的都没剩-可重试的协议错误)。
- [usage 的口径](../../../packages/core/test/openai-responses.test.ts#test=纯文本流块三拍-done-定稿inputtokens-原样是整个输入cachedtokens-填缓存命中没报缓存-字段缺席没报-usage-null)：`input_tokens: 120`、`cached_tokens: 100` 报成 `inputTokens: 120`、`cachedInputTokens: 100`。
- 收尾逐个：[截断](../../../packages/core/test/openai-responses.test.ts#test=responseincompletemaxoutputtokens截在参数中间的那个调用不执行前面完整的照常交stopreason-是-maxtokensusage-照报)、[内容过滤 / 认不出的 incomplete / 拒答](../../../packages/core/test/openai-responses.test.ts#test=其余收尾逐个incomplete-的-contentfilter-不可重试的-contentfilter半截正文留在失败消息里工具不交认不出的-incomplete-不可重试的协议错误拒答refusal-contentfilter)、[response.failed](../../../packages/core/test/openai-responses.test.ts#test=responsefailed-按-errorcode-分servererror-可重试限流可重试审核类-contentfilter其余与没有错误码的不可重试已流出的正文留在失败消息里)、[流里的 error 事件](../../../packages/core/test/openai-responses.test.ts#test=流里的-error-事件按-code-分限流servererror-可重试contextlengthexceeded-是撞窗额度用完与其余不可重试)与[它的真端点形状](../../../packages/core/test/openai-responses.test.ts#test=流里的-error-事件真端点的形状字段包在-error-里2026-12-08-实测抓到的原样原因与错误码进报错文本按里面那层的-code-归类文档写的顶层形状照样认)、[没有终结事件](../../../packages/core/test/openai-responses.test.ts#test=流在终结事件之前断开没有-responsecompleted-incomplete兼容网关发了-done-也一样network-可重试不当成-endturn)、[HTTP 错误](../../../packages/core/test/openai-responses.test.ts#test=http-错误401-auth400-超出上下文窗口-撞窗别的-400404-不可重试的协议错误429-限流带-retry-after500-可重试的-server)。
- [图片](../../../packages/core/test/openai-responses.test.ts#test=图片用户贴图发成-inputimagedata-url工具带回的图放进-functioncalloutput-的-output-数组不收图的模型省掉并告诉模型不抛)：工具带回的图进 `output` 数组；不收图的模型换成文字说明。
- [空闲到点](../../../packages/core/test/openai-responses.test.ts#test=流空闲到点与另两个方言同一个上限中止这次请求以可重试的-timeout-收场已流出的正文留在失败消息里)：与另两个方言同一个上限、同一种收场。
- [目录](../../../packages/core/test/openai-responses.test.ts#test=openai-providergpt-56-三款走-responses105m-窗口128k-输出收图有思考通道off-能关41-两款留在-chatcompletions缺省仍是-sol)与[按 `Model.api` 分派](../../../packages/core/test/openai-responses.test.ts#test=models-整链同一个-provider-按-modelapi-分派gpt-56-打到-responses41-打到-chatcompletionskey-都在-bearer-里baseurl-可覆盖)：GPT-5.6 打到 `/responses`，4.1 打到 `/chat/completions`。
- 另两个方言的行为没变：`packages/core/test/anthropic.test.ts` 一条没改、照旧全过（2026-12-08 `toolCallId` 挪出之后同样一条没改、照旧全过）；`packages/core/test/openai.test.ts` 只改了断言 GPT-5.6 走 Chat Completions 的四处，其余照旧全过。
