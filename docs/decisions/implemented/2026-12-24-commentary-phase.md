# 正文分清「中途说明」和「最终回答」

> 状态:implemented · 提出 2026-12-24（用户：「我们现在要支持这些」「我理解我们都必须做这件事」）· 拍板 2026-12-24（见 [已拍板](#已拍板)）· 实现 2026-12-24 · 当天用真 key 跑过 Claude，GPT 只测到请求被接受，见 [真 key 实测](#真-key-实测2026-12-24) · 改了公开类型 `TextBlock` / `ProviderEvent` / `ModelCapabilities` 与会话落盘格式（新字段都可选，旧会话不迁移）

**给谁看**：接流式事件的前端与产品，和改这几个方言的 agent。假设已读 [一次运行的四层](../../design/run-loop-layers.md) 与 [Responses 方言](../implemented/2026-12-07-openai-responses-dialect.md)。

**解决什么**：模型干活途中会说「我先查一下日志」，干完再说结论。GPT 和 Claude 都会标出哪句是途中说的，Echo 把标记丢了：前端分不清该当临时提示还是当回答发出去，GPT 的历史带回去时也缺了官方要求保留的字段。

**最终形态**：正文块多一个可选字段 `phase`，值是 `"commentary"`（中途说明）或 `"final_answer"`（最终回答）。流里 `text_start` / `text_end` 带同一个字段。`AgentEvent` 不加新种类。只写厂商给的标记；没给的就空着，Echo 不推断。另外，Chat Completions 几家的工具参数改成边生成边发。

**接入方先看**：[事件怎么用](#2-事件两处加字段不加种类)。**怎么算做完**：见 [验收](#验收)。

## Non-Goals

- **不推断**：厂商没给标记，就不按「有没有调工具」「排在哪个位置」去猜。
- **不加新的 `AgentEvent` 种类**（例如单独的 progress 事件）：同一段文字走两条路，前端要自己去重。
- **不加开关**让产品选要不要标记。标记是数据，用不用由读的一方定。
- **不自动续跑**：模型只说了中途说明就停了，照旧收场，不替它再推一轮（见决定 5）。
- **不改 prompt**：不在这里教模型多说或少说进度。
- **不把 DeepSeek 换到它的 Responses 接口**（见 [各家现状](#各家现状)）。
- **不补旧会话**：旧消息没有 `phase`，按「不知道」处理。

## 已拍板

- **Claude 用 `updates`**（2026-12-24，用户同意按推荐改）。理由见下表。
- **没有标记的不推断**（2026-12-24，用户：「没补标记的不能推断」）。原方案是消息里有工具调用就标成中途说明；它会把「先答完、又顺手记了一笔」的回答标错。见决定 3。
- **Chat Completions 的工具参数边生成边发，要做**（2026-12-24，用户：「3要改」）。见决定 6。

Claude 把推理和进度都放在 thinking 块里，`display` 决定哪些块有字，一次请求只能选一个值（[官方表格](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration#display-values)）：

| `display` | 推理块 | 进度块 |
|---|---|---|
| `summarized`（原来用的） | 有摘要 | 有字，但没有任何东西能把它和推理区分开 |
| `updates` | 空 | 有字，所以有字的就是进度 |

`summarized` 两样都看得到，但分不出哪段是进度。按位置猜也不行：工具调用前只有一个 thinking 块时，它可能是推理也可能是进度。所以要标记只能用 `updates`，代价是终端和观测里不再看得到这两款的推理摘要，只剩「在想」的状态。

## 各家现状

| 家（Echo 走的接口） | 有没有标记 | 依据 |
|---|---|---|
| OpenAI（Responses） | 有。消息条目上的 `phase` | [推理指南](https://developers.openai.com/api/docs/guides/reasoning)：手动带回历史时要保留每个原值，丢了会让开场白被当成最终回答 |
| Claude（Messages） | 有。`thinking.display: "updates"`，进度是单独的 thinking 块 | [进度更新](https://platform.claude.com/docs/en/build-with-claude/thinking/progress-updates)：Opus 5.5、Sonnet 5.5 支持，Haiku 5.5 不在名单里 |
| DeepSeek（Chat Completions） | 没有 | [接口文档](https://api-docs.deepseek.com/api/create-chat-completion/) 里只有 `reasoning_content`、`content`、`tool_calls` |
| Kimi（Chat Completions） | 没有 | [工具调用指南](https://platform.kimi.ai/docs/guide/use-kimi-api-to-complete-tool-calls)：调工具时 `content` 偶尔不空，是在简短说明要调什么、为什么 |
| GLM（Chat Completions） | 没有 | [接口文档](https://docs.z.ai/api-reference/llm/chat-completion)：有工具调用时 `content` 通常为空 |
| MiniMax（Chat Completions） | 没有 | [工具调用指南](https://platform.minimax.io/docs/guides/text-m2-function-call)：只区分思考和 `content` |

DeepSeek 另有一个为接 Codex 做的 [Responses 接口](https://api-docs.deepseek.com/api/create-response/)，示例响应从 `output_item.added` 起就带 `phase: "final_answer"`。文档没有写它会不会给 `commentary`，没有实测过。

## 现状（拍板前）

- GPT：[`WireOutputItem`](../../../packages/core/src/provider/openai-responses.ts#symbol=WireOutputItem) 没有 `phase` 字段，收的时候丢；[`assistantItems`](../../../packages/core/src/provider/openai-responses.ts#symbol=assistantItems) 带回历史时也不带。
- GPT 在一条响应里先说中途说明、再说最终回答时，是两个正文块。读正文的地方大多直接首尾相接，两句话粘在一起。回答以 ` ```ui ` 开头时，围栏不在行首，界面块认不出来。
- Claude：[`ADAPTIVE_THINKING`](../../../packages/core/src/provider/anthropic.ts#symbol=ADAPTIVE_THINKING) 发的是 `summarized`，进度其实已经到了前端，只是混在思考里。
- Sonnet 5.5 选 `off` 时，进度以 thinking 块回来，而 [`assistantBlocks`](../../../packages/core/src/provider/anthropic.ts#symbol=assistantBlocks) 在思考没开时不带回任何 thinking 块，模型下一轮看不到自己说过的进度。
- Chat Completions：[`openAiDialect`](../../../packages/core/src/provider/openai.ts#symbol=openAiDialect) 把工具参数攒到流结束，才一次发出 `toolcall_start` / `toolcall_delta` / `toolcall_end`。模型写一份长参数时，前端这段时间收不到任何事件。另两个方言是边收边发。

## 决定

### 1. 标记放在正文块上

```ts
export type TextPhase = "commentary" | "final_answer";

export type BlockOrigin = { provider: string; api: string; model: string };

export type TextBlock = {
  type: "text";
  text: string;
  /** 厂商给的标记。缺席 = 厂商没给，不代表是哪一种。 */
  phase?: TextPhase;
  /** 厂商的回放数据，只有 Claude 的进度说明带。与 ThinkingBlock 同名字段同一含义。 */
  signature?: string;
  origin?: BlockOrigin;
};
```

三个字段都可选，旧会话不用迁移。[`assertContentBlock`](../../../packages/core/src/message-shape.ts#symbol=assertContentBlock) 跟着验：`phase` 只收这两个值，`origin` 给了就要三件齐全。方言收到第三种值时当作没给，不写进消息；否则厂商加一个新值，会话就恢复不了。

### 2. 事件：两处加字段，不加种类

```ts
type TextPhase = "commentary" | "final_answer";

export type TextEvents =
  | { type: "text_start"; phase?: TextPhase }
  | { type: "text_delta"; text: string }
  /** 开头没给、或收尾时厂商改了，才带；以它为准。 */
  | { type: "text_end"; phase?: TextPhase };
```

`message_update.delta` 原样带出上面三种，`message_end.message` 与 `reply_end.final` 的块上带同样的标记。前端这样用：

| 时刻 | 看什么 | 含义 |
|---|---|---|
| `text_start` | `phase: "commentary"` | 是中途说明，可以立刻当临时提示显示 |
| `text_start` | 没有 `phase` | 厂商没给，照普通正文显示 |
| `message_end` | 块上的 `phase` | 以它为准（`text_end` 可能更正过） |
| `reply_end` | `textWithoutCommentary(final)` | 最后一条消息里除中途说明以外的正文 |

```ts ignore-check
agent.subscribe((e) => {
  if (e.type === "message_update" && e.delta.type === "text_start") ui.openText({ hint: e.delta.phase === "commentary" });
  if (e.type === "message_update" && e.delta.type === "text_delta") ui.append(e.delta.text);
  if (e.type === "reply_end" && e.final !== null) group.send(textWithoutCommentary(e.final));
});
```

壳里的 [`MessageAccumulator`](../../../packages/core/src/provider/dialect.ts#symbol=MessageAccumulator) 把 `text_start` 的标记放进 partial，`text_end` 带了就覆盖。

### 3. 没有标记的就空着

`phase` 只由方言从厂商的响应里读，循环、壳、投影都不补。DeepSeek、Kimi、GLM、MiniMax 的正文块因此一直没有 `phase`，行为与今天相同。

产品想在这几家上也做临时提示，只能自己拿事实判断：`message_end.message.stopReason` 是不是 `tool_use`。这是产品的判断，Echo 不把它写成标记。

### 4. 两个有标记的方言

**GPT**（`openai-responses.ts`）：`output_item.added` 读 `phase` 放进 `text_start`；`output_item.done` 再读一次，不同就放进 `text_end`。带回历史时，块上有 `phase` 就写到对应的 assistant 条目上。user 条目不写。

**Claude**（`anthropic.ts`）：

- **请求**：`ModelCapabilities` 加 `progressUpdates?: boolean`，目录里 Opus 5.5 与 Sonnet 5.5 填 `true`。为真时 `display` 发 `updates`，并在 `anthropic-beta` 里加 `thinking-display-updates-2026-08-18`（与现有的 beta 值用逗号并列）；否则照旧发 `summarized`。不能写进目录的 `params`：它最后合并，会盖掉 Sonnet `off` 档的 `between_tools`。已有会话直接换：官方写明 `display` 不影响签名，两次请求之间可以改。
- **判断**：请求体里 `display` 是 `updates`、或 `type` 是 `between_tools` 时，有文字的 thinking 块就是进度，没有文字的是推理。`summarized` 下一律仍是思考。
- **流**：thinking 块打开时照旧发 `thinking_start`。收到第一段非空文字，先发 `thinking_end`，再发 `text_start{phase:"commentary"}`，之后的文字走 `text_delta`。保活用的空 `thinking_delta` 不触发切换。
- **定稿**：存成正文块，带 `phase: "commentary"`、`signature`、`origin`。
- **带回**：思考开着、同源、有签名 → 还原成原样的 thinking 块，位置不变。否则作为普通正文带回，不丢：用户看过这句话。只有进度、没有正文和工具调用的消息也当正文带回，因为这家不收只有思考的 assistant 消息。

客户端投影 [`cleanBlock`](../../../packages/core/src/client-view.ts#symbol=cleanBlock) 对正文块同样去掉 `signature` 与 `origin`。

### 5. 读正文的地方

`messages.ts` 提供两个函数，各处不再自己拼：

- `textWithoutCommentary(message)`（新增）：去掉标了 `commentary` 的块，其余正文相接；一段都不剩就是 `""`。没有标记的家，结果与今天相同。不叫「最终回答」：没标记的正文 Echo 并不知道是不是。
- `textFromMessage(message)`（已有、目前没人用）：整条正文，中途说明与它后面的正文之间隔一个空行。其他相邻正文块仍直接相接，免得把被思考打断的一句话拆成两段。

| 位置 | 改成 |
|---|---|
| `stop` hook 的 `finalText`（`run-loop.ts`） | `textWithoutCommentary` |
| 子 agent 交回的正文（`subagentOutcome`） | `textWithoutCommentary`；为空而有中途说明时，工具结果写明「没有给出最终回答」并附上最后那段说明 |
| 终端正文、生成式 UI 的 `answerText` | `textFromMessage`（两边必须是同一个字符串，界面块才对得上） |
| 管道形态的 stdout | 仍然全部输出，中途说明与后面的正文之间隔一个空行（流式来的与只发 `done` 的打出来一样）。不改到 stderr：没有标记的家分不出来，同一条命令换个模型，输出就不一样 |
| 压缩、记忆提取、token 估算、观测 | 不改，中途说明照样算正文 |

**只有中途说明就停了**：`reply_end` 照常发，`textWithoutCommentary` 是 `""`。前端据此知道没有回答，不要拿进度顶替。

### 6. Chat Completions 边生成边发工具参数

块必须一个接一个（`ProviderEvent` 不变量 ②），而这几家多个调用的片段可以交错到达，id 和名字也可能晚到。所以：

- **同一时刻只实时发一个调用**：按第一次出现的顺序，最早还没发完的那个。真 id 与名字都到齐才发 `toolcall_start`，先补发已攒的参数，之后来一段发一段。
- **其他调用照旧攒着**。实时的那个参数已经是完整的 JSON 对象、又来了别的内容时，收口，轮到下一个；还不完整就一直开着。
- **参数没收全时来了正文或思考**：先攒着，等它收口再发。
- **流结束时**：收口，剩下的按顺序各发一组，与今天相同。真 id 始终没来的，也在这时用占位 id 发。
- **收口后又来了它的片段**：丢掉并告警。完整的 JSON 对象后面再接东西，本来就解不开。
- **参数最后解不开**：已经发过开头，就补 `toolcall_end`，告警由壳发一次，与另两个方言相同。始终没有名字的仍只告警、不发事件。
- **定稿不变**：`done.message` 里仍是正文与思考在前、工具调用在后，内容与今天相同。

GLM 默认不分段给参数，目录里两款的 `params` 加 `tool_stream: true`（[接口文档](https://docs.z.ai/api-reference/llm/chat-completion) 写明 GLM-5.3 支持）。DeepSeek 与 Kimi 的文档都写了参数分段返回；MiniMax 没写，一次给全也照常工作。

## 已知限制

- **Claude 的多数中途说明没有标记。** 超过一两句的才是进度块，短句仍是普通正文（[参考页](https://platform.claude.com/docs/en/build-with-claude/thinking/progress-updates/reference)点名 Sonnet 5.5；实测 Opus 5.5 的短句也是）。下面的实测里，工具调用前的 10 段说明只有 1 段带标记。Echo 不推断，所以前端会收到没标记的「我先看一下 auth.py」。Claude 也不标最终回答，所以它的正文只有「中途说明」和「没标」两种。
- Claude 的进度文字是摘要，可能一条都没有，effort 越高越少。
- Claude 的响应被截断时，最后一个进度块的文字可能是一句固定英文 `This part of the response was interrupted before it finished.`，照样标成中途说明。

## 真 key 实测（2026-12-24）

经 `Models.stream` 发真请求，外面包一层只读的记录（状态码、请求体、原始流）。脚本不进仓库。

**Claude（Sonnet 5.5 与 Opus 5.5）**

- `updates`、`block_binding` 与两个 beta 值一起发，两款都返回 200。
- 收到过一次真的进度块（Sonnet 5.5，让它顺着文件一个个查）：前一个 thinking 块没有字、只有签名，后一个有 151 个字和签名。前者仍是思考，后者标成了 `commentary`。
- 下一轮把这两块都还原成 thinking 带回去：返回 200，`input_transformations` 是空的，没有块被丢。
- Opus 5.5 在这几轮里只说了短句，没有出现进度块，所以它的进度块还没有真数据。
- 提示词里要求模型「讲清排除了什么、怀疑什么」会被拒答（类别 `reasoning_extraction`）。官方示例的写法「Before each tool call, say what you found and what comes next.」没有被拒。

**GPT（5.6 Luna）**

- 历史里的 assistant 条目带 `phase`：返回 200，没有被当成不认识的字段。
- 账户余额用完（`credit_balance_exhausted`），没有任何输出。

**还没测到的**

- GPT-5.6 会不会给 `phase`，`added` 时给还是 `done` 才给。官方指南点名的是 5.5 与 5.4。不给就空着，数据形状不变。
- GLM 的 coding 端点认不认 `tool_stream`，`glm-5.3-flash` 是否也认。
- DeepSeek 的 Responses 接口调工具前会不会给 `commentary`。只影响以后要不要换接口。

## 验收

每条都要有一个「改动撤掉就会红」的测试：

- GPT 一条响应里先中途说明、后最终回答：两段的 `text_start` 与定稿块各带对应标记；下一次请求体的两个 assistant 条目带同样的 `phase`。
- GPT 在 `added` 没给、`done` 才给：`text_end` 带标记，定稿以它为准。给了不认识的值：块上没有 `phase`，会话能恢复。
- Claude `updates`：空推理块仍是 thinking；进度块变成带标记的正文；下一次请求里两块都还原成 thinking，签名与顺序不变；换成别的模型时进度变成普通正文。
- Claude 请求：Opus 5.5 发 `updates` 和两个 beta 值；Haiku 5.5 发 `summarized` 且不带新的 beta 值；Sonnet 5.5 的 `off` 仍只有 `between_tools`。
- Chat Completions：带工具调用的消息和最后一条消息，正文块都没有 `phase`。
- Chat Completions 单个调用、参数分多段：流还没结束，就已收到 `toolcall_start` 和逐段的 `toolcall_delta`。
- Chat Completions 两个调用的片段交错：每个调用的事件成组、不互相打断；定稿与今天相同。真 id 晚到时 `toolcall_start` 带的是真 id。参数坏掉只告警一次、不执行。
- GLM 两款的请求体带 `tool_stream: true`，其他家不带。
- 子 agent 与 `stop` hook 拿到的文字不含中途说明。
- 中途说明后面紧跟 ` ```ui `：终端与 `answerText` 都认得出界面块。
- `clientEvent` / `clientSnapshot` 的输出里没有 `signature` 与 `origin`。
- 没有 `phase` 的旧会话文件能恢复，下一次请求体与今天逐字节相同。
