# 接上 Claude：Anthropic Messages 方言，fetch 直写进 core

> 状态:implemented · 提出 2026-11-26（要拿 Claude 的模型看产品质量的上限；参照 pi 的 `anthropic-messages` 实现）· 拍板 2026-11-26（用户：「按照你推荐的来」——推荐的是下面的选项 A）· 落地 `packages/core/src/provider/anthropic.ts`，判据见文末 · **没有用真 key 实跑过** · **后续** 2026-12-07 合进 main（用户当天拍板；11-30 曾定「不合 main、下游从本机目录引」）。合之前用真 key 零星跑过三次（2026-11-30：`echo-coding` 的闲聊与改界面各一次、一个下游产品的进程内装配经它自己的模型转发一次），下文「没验证的」各条仍没有逐条确认；首次配置验 key 改成按方言问（[`verifyApiKey`](../../../packages/base/src/setup.ts#symbol=verifyApiKey)：这家走 `GET /v1/models` + `x-api-key`）

**给谁看**：改这个方言、往目录里加 Claude 型号、或排查 Claude 请求被拒的人。假设已知[写方言的契约](../../../packages/core/src/provider/dialect.ts#symbol=Dialect)（只做翻译，不重试、不累积 partial、不编造 usage）和思考块的来源判据（[`ThinkingBlock`](../../../packages/core/src/messages.ts#symbol=ThinkingBlock) 的 `origin`）。

## 现状（拍板前）

core 只有 OpenAI 兼容方言，五家内建 provider 都走它。`Model.api` 的注释里早就留了 `"anthropic-messages"` 这个路由键，没有实现。`@echo-agent/core` 的包描述写着零运行时依赖。

## 选项

- **A. fetch 直写，放进 core**：与 OpenAI 兼容方言同一个写法，`fetchFn` 可注入，core 保持零依赖。请求与事件的形状要自己照官方文档维护。
- **B. 用官方 SDK，另开一个包**：这是 Anthropic 官方建议的做法，也是 pi 的做法。多一个依赖和第七个要锁步发版的包；SDK 自带的重试要关掉（重试归 loop）。
- **C. 用官方 SDK，放进 core**：破掉 core 的零依赖。

## 决定

**A**（2026-11-26 用户拍板）。下面每一条的依据是 Anthropic 官方文档 2026-11 的版本；标「推断」的是文档没有明说、按本仓的情况取的。

1. **方言** [`anthropicDialect`](../../../packages/core/src/provider/anthropic.ts#symbol=anthropicDialect)：`POST {baseUrl}/v1/messages`，流式；头是 `x-api-key`、`anthropic-version`（[`ANTHROPIC_VERSION`](../../../packages/core/src/provider/anthropic.ts#symbol=ANTHROPIC_VERSION)，取现行版本——本方言发的请求体在现行与上一个版本上形状相同）。system 在请求顶层。不发采样参数、不发 assistant 预填、不发 `tool_choice`：目录里的三款都拒收前两样和强制的 `tool_choice`。
2. **空闲计时、SSE 行、抛错与等待头的归类、从环境变量取 key 与 OpenAI 兼容方言共用一份**：`openai.ts` 里那几个函数加了 `export`，没有搬家（文档与决策记录里指向它们的链接不用动），不进包的公共导出。key 的环境变量名仍只在 `openai.ts` 写一次，[`BUILTIN_PROVIDER_KEY_ENV`](../../../packages/core/src/provider/openai.ts#symbol=BUILTIN_PROVIDER_KEY_ENV) 因此包含 `ANTHROPIC_API_KEY`（shell 工具不把它传给子进程）。
3. **凭据只有 api key**（沿用 [OAuth 已摘掉](2026-09-09-oauth-removed.md)）：`ANTHROPIC_API_KEY`，其次凭据文件。不做订阅登录，不冒充别的客户端的身份。
4. **思考**（[`ADAPTIVE_THINKING`](../../../packages/core/src/provider/anthropic.ts#symbol=ADAPTIVE_THINKING)）：有思考通道的模型缺省发自适应思考；`display` 取 `summarized`，壳才看得到字（2026-12-24 起 Opus 5.5 与 Sonnet 5.5 改取 `updates`：只要进度说明，不再有推理摘要，见 [中途说明与最终回答](2026-12-24-commentary-phase.md)）；深度由目录的档位表发 `output_config.effort`（见 [`anthropicProvider`](../../../packages/core/src/provider/anthropic.ts#symbol=anthropicProvider) 的 JSDoc：Opus 5.5 关不掉所以没有 `off`，Sonnet 5.5 用 `between_tools` 关，Haiku 5.5 用 `disabled` 关）。
5. **思考块回放**：带签名原样带回，正文为空、只有签名的也带；只在同 provider + 同 api + 同 model 时回放（与 OpenAI 兼容方言同一判据）。官方的说法是换模型时照带、由服务端丢它读不了的；这里取更保守的本仓判据，代价是「Haiku 5.5 的历史换到 Opus 5.5」这类官方允许的续接带不上思考。
6. **思考块绑着它之前的整段对话**：system、工具清单、更早的消息改过之后再把旧思考块带回去，新账号（2026-08-31 之后建的）上是 400，重试也一样。本仓会压缩历史，所以思考开着时一律带 `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` 和它要的 beta 头：服务端把对不上的块丢掉、请求照常进行，丢了哪些转成一条 `thinking_dropped` 的 warning。思考关着的档发不了这一项，所以那时历史里的思考块一个都不带（整段不带是允许的）。
7. **prompt 缓存断点**（[`markCacheBreakpoints`](../../../packages/core/src/provider/anthropic.ts#symbol=markCacheBreakpoints)）：最后一个工具、system、最后一条消息的最后一块，缺省 TTL（5 分钟）。缓存是前缀匹配，前缀稳不稳定是装配 `Context` 的上游的事。
8. **usage**（[`Turn.usage`](../../../packages/core/src/provider/anthropic.ts#symbol=Turn.usage)）：这家的 `input_tokens` 只是没走缓存的那部分。`Usage.inputTokens` 填三个数之和（未缓存 + 缓存读 + 缓存写），`cachedInputTokens` 填缓存读。缓存写的那部分 `Usage` 没有单独的位置。
9. **停止原因**（[`mapStop`](../../../packages/core/src/provider/anthropic.ts#symbol=mapStop)）：`refusal` → 不可重试的 `content_filter`（这一轮的工具不执行）；`model_context_window_exceeded` → `context_overflow`；`pause_turn` 只在用了服务端工具时出现、本方言不发它们，与未知值一样按 `end_turn`（推断：与 OpenAI 兼容方言对未知值的取舍一致）。
10. **拒答之后不自动换模型**：官方建议缺省带 `fallbacks`。没有开，因为它与本仓三处不合——换模型的那一轮里有一个 `fallback` 块要原位带回，而 [`ContentBlock`](../../../packages/core/src/messages.ts#symbol=ContentBlock) 是闭合的四种，放不下它；回复实际由另一个模型产出、之后约一小时都由它接着答，而定稿的 `model` 与思考块的 `origin` 记的是请求的那个；Haiku 5.5 不收这个参数。
11. **工具参数不开 `eager_input_streaming`**：开了之后服务端不再校验参数，官方要求客户端在执行前按 schema 校验，本仓的工具层没有统一的校验。代价见「没验证的」。
12. **工具调用 id 收成这家认的字符集**（[`toolCallId`](../../../packages/core/src/provider/openai.ts#symbol=toolCallId)；2026-12-08 从本方言挪到 `openai.ts`、与 Responses 方言共用，行为不变）：换模型续跑时历史里是别家的 id。字符集与长度取自 pi 的 `normalizeToolCallId`，没有在官方文档里核到。
13. **目录**：`claude-opus-5-5`（缺省）、`claude-sonnet-5-5`、`claude-haiku-5-5`，各 1M 上下文、128K 输出上限。`max_tokens` 是这个接口的必填项，取输出上限；目录没给上限的模型用 [`DEFAULT_MAX_TOKENS`](../../../packages/core/src/provider/anthropic.ts#symbol=DEFAULT_MAX_TOKENS)。Haiku 5.5 收图是推断（官方模型表没有单列这一项）。不填 `cost`：别的内建 provider 都没填，Haiku 5.5 的分段价 `ModelCost` 也表达不了。
14. **CLI**：`--provider anthropic`（[`ProviderName`](../../../packages/base/src/cli.ts#symbol=ProviderName) 多一个成员）。

## Non-Goals

- 不引 `@anthropic-ai/sdk`，不新开包。
- 不做 Bedrock / Vertex / Foundry：它们的鉴权和模型 id 都不同。
- 不发服务端工具（web search、code execution）、不用服务端压缩与上下文编辑：压缩仍是本仓自己的管线。
- 不做 1 小时 TTL 的缓存、不做保活请求。
- 不把 `fallback` 块、缓存写入量加进消息与 `Usage` 的形状。

## 没验证的

**整个方言没有对着真端点跑过。** 假 fetch 证明的是请求体长什么样、流翻译得对不对。下面几条尤其要用真 key 确认：

- 端点接受这个请求体：`thinking` 里三个字段同时带、`anthropic-beta` 的值、三款模型各自的 `off` 档。
- 压缩之后旧思考块真的被丢掉而不是报 400；warning 里的数与实际一致。
- 缓存命中：连续两次请求第二次的 `cache_read_input_tokens` 大于 0。本仓每轮发出去的前缀是否逐字节稳定，没有在这家的接口上量过（DeepSeek 上量到过连续命中，它也是前缀缓存）。
- 不开 `eager_input_streaming` 时，一个很长的工具参数（整份文件）生成期间流上有没有字节。没有的话，超过 [`STREAM_IDLE_TIMEOUT_MS`](../../../packages/core/src/provider/openai.ts#symbol=STREAM_IDLE_TIMEOUT_MS) 的那次请求会被当成空闲掐掉重试。
- 自定义 `baseUrl` 的网关认不认 `anthropic-beta` 里那个值。

## 验收

- [请求体与请求头](../../../packages/core/test/anthropic.test.ts#test=请求post-baseurlv1messages头是-x-api-key-anthropic-version-思考绑定与进度说明两个-betasystem-在顶层不是消息不发采样参数不发-toolchoice)：整份请求体逐字段相等；不出现采样参数、`tool_choice`、`fallbacks`。
- [档位表](../../../packages/core/test/anthropic.test.ts#test=thinkinglevel-outputconfigeffort照目录的档位表不选档位不发-effortopus-55-关不掉off-一个字节不变sonnet-55-用-betweentools-关haiku-55-用-disabled-关)：三款 × 六档的 effort；Opus 5.5 选 `off` 请求体一个字节不变；关掉的档不带 beta 头。
- [思考块回放](../../../packages/core/test/anthropic.test.ts#test=两轮回传同源带签名的思考块原样带回正文为空的也带redacted-的按-redactedthinking-带)与[不回放的四种](../../../packages/core/test/anthropic.test.ts#test=不回放的思考别家的同一家换了模型的没有-origin-的老会话没有签名的半截都丢掉不并进正文只剩思考的-assistant-消息整条不发)；[思考关着时一个都不带](../../../packages/core/test/anthropic.test.ts#test=思考关着的档sonnet-55-的-off历史里的思考块一个都不带这时发不了-blockbinding历史一旦改过带回去就是-400)。
- [缓存断点的位置与个数](../../../packages/core/test/anthropic.test.ts#test=缓存断点至多三个最后一个工具system最后一条消息里最后一个能打的块思考块上不打没有工具没有-system-时只剩对话那一个)。
- [usage 的口径](../../../packages/core/test/anthropic.test.ts#test=纯文本流块三拍-done-定稿ping-不出事件usage-的输入是三个数之和缓存读单独报)：10 + 100 + 5 报成 `inputTokens: 115`、`cachedInputTokens: 100`。
- [停止原因逐个](../../../packages/core/test/anthropic.test.ts#test=stopreason-逐个refusal-不可重试的-contentfilter带类别半截正文留在失败消息里工具不交撞上下文窗口-contextoverflowpauseturn-stopsequence-未知值按-endturnendturn-却带着工具调用-tooluse)；[截在工具参数中间的不执行](../../../packages/core/test/anthropic.test.ts#test=输出在-maxtokens-处截在工具参数中间截断的那个调用不执行前面完整的照常交stopreason-是-maxtokens)。
- [HTTP 错误](../../../packages/core/test/anthropic.test.ts#test=http-错误401-403-auth400-prompt-is-too-long413-撞窗别的-400404-不可重试的协议错误429-限流带-retry-after消费上限的-429-不重试500-529-可重试的-server)与[流里的 error 事件](../../../packages/core/test/anthropic.test.ts#test=流里的-error-事件按-errortype-分过载apierror-可重试限流可重试上下文超限是撞窗其余不可重试已流出的正文留在失败消息里)的归类。
- [空闲到点](../../../packages/core/test/anthropic.test.ts#test=流空闲到点与-openai-兼容方言同一个上限中止这次请求以可重试的-timeout-收场已流出的正文留在失败消息里)：与 OpenAI 兼容方言同一个上限、同一种收场。
- OpenAI 兼容方言的行为没变：`packages/core/test/openai.test.ts` 61 条照旧全过。
