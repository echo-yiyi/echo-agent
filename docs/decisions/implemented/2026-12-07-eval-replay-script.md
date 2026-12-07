# 重放单次模型调用的评测脚本：`scripts/eval.ts`

> 状态:implemented · 提出 2026-12-07 · 拍板 2026-12-07（用户在会话里批准了方案：单次调用、case 缺省不进仓库、基线重跑、只用公开导出）· 落地 `scripts/eval.ts`、`test/eval-script.test.ts`

**给谁看**：改 prompt、换模型之前想先看效果的开发者；改观测记录形状的人（这个脚本读 `context.built` 与 `prompt.assembled`）。假设已读 [可观测性](../../design/observability.md) 与 [观测白盒化](../proposed/2026-11-03-observation-white-box.md) §3–§4。

**一句话**：从观测账本里取出录下的一次模型调用，存成自包含的 case 文件，换一个模型或换一段 prompt 重放、比较输出。它是仓库里的开发脚本，不是随包发布的命令。

## 现状（拍板前）

- content 档的 `context.built` 已经能凭 blob 还原一次送模的 system、视图与工具 schema（[`readContextContent`](../../../packages/core/src/observability/context-content.ts#symbol=readContextContent)），但只用来看（`observe show --context`、面板），没有办法拿它重放。
- 想知道「改这一段 prompt、换这个模型，这一步会不会做得更好」，只能把整段会话重跑一遍。

## 决定

1. **只重放单次调用**。输入是那一次送进模型的 `{ systemPrompt, messages, tools }`（core 的 `Context`）加模型与思考档；不跑多轮、不执行工具。
2. **case 自包含，缺省不进仓库**。正文从 blob 拷进 case 文件：观测 30 天过期，case 不能指望账本还在。目录形状是 `<casesDir>/<名字>/case.json`，旁边可放 `check.ts`（`export default (out: AssistantMessage) => ({ pass, note? })`）。缺省 casesDir 是 `$ECHO_HOME/evals/`：真会话的 case 里有对话原文，而仓库是公开的。
3. **基线是重跑，不比录下的输出**。基线模型是 case 录下的 `request.model`（`--model` 换掉它），`--vs` 加一个候选，各跑 N 次（缺省 3）。不和账本里的输出比：账本里的输出是截断的，模型输出本来也随机。case 目录里有 `check.ts` 就报通过率。
4. **只用包的公开导出**。读账本走 `openObservationReader` 与 `readContextContent`（无锁、只读），消息用 `defaultConvertToLlm` 投影；不调 `createEcho()`、不取会话锁。调模型直接用 `Models.complete()`，不经 Agent。不加公共 API，不碰主循环。
5. **还原不忠实就不存**。以下情况 `save` 报错退出：run 不是 content 档；正文已被过期清扫；`context.built` 带 `unresolved`（交接丢了消息）；run 的 integrity 是 partial；那次调用用了自定义 `convertToLlm`（按缺省投影还原出来的不是当时送的那一份——这一条是实现时按前四条的同一个理由补上的）。
6. **目录变了给警告**。录下时 run 的模型绑定摘要与现在内建目录里同一个模型的 `snapshotRunModelBinding(...).configDigest` 对不上，`save` 警告 `catalog changed since recording`；目录里已经没有这个模型，警告 run 时要用 `--model`。
7. **`--section <段名>=<文件>` 按存下的段边界换段**。段边界取这次调用之前最近的一条 `prompt.assembled`，只留 system 里有字的段；切法与 `packages/base/src/observe/context-text.ts` 的 `splitPrompt` 相同（段之间一个空行），换上的文本按组装的规矩处理：trim、空段丢掉、剩下的用 `\n\n` 接起来。这次调用的 system 与组装记录对不上（比如压缩阶段自带 system）就不存段边界，对这样的 case 用 `--section` 会报错。

## 用法

```bash
bun scripts/eval.ts save <session> <run>
bun scripts/eval.ts save <session> <run> --call 3 --as first-step --dir /tmp/cases
bun scripts/eval.ts run /tmp/cases --vs deepseek/deepseek-v4-pro --runs 3 --section identity=identity.md
```

不给 `--call` 时列出这个 run 的每次模型调用（编号、用途、模型、思考档、消息数、估算与实报的 token），编号与 `observe show --context` 的「调模型 #N」一致。会话根按 `$ECHO_HOME/sessions` 找，与 `echo-agent` 同一条解析：录的时候给了 `--state-dir <目录>/sessions` 的，`save` 时设 `ECHO_HOME=<目录>`。`run` 的凭据读 `$ECHO_HOME/credentials.json`（或 provider 认的环境变量）。

## DO / DON'T

- DO：真会话的 case 放在仓库外（缺省位置就是）；要进仓库的 case 手写，或确认里面没有对话原文。
- DON'T：把重放结果当成「当时那一次的输出」。比的是基线与候选在同一份输入上的分布。

## Non-Goals

- 多轮或执行工具的重放。
- 改观测记录格式（唯一的例外是下面「键序」一节，用户另行拍板）。
- 在 `packages/base` 加 CLI 子命令。
- OpenTelemetry；让 LLM 当裁判。
- 存原来的输出。
- 把真会话的 case 提交进仓库。
- 安全分类器的模型调用：它们有意不进观测，取不出来。

## 键序（实现时发现，2026-12-07 用户拍板修掉）

**发现**：账本里的 JSON 正文原来是键排序的（canonical JSON，同一个值同一个 digest），还原出来的消息、工具 schema、工具调用参数，键序与当时送出去的不同，值都一样。重建测试只用 `toEqual` 比，不计键序，所以没拦下；白盒化 §4 的目标是「逐字节重建」。实测（DeepSeek `deepseek-flash`，一次带 22 个工具的调用）：录下时 provider 报输入 8,707 tokens，同一个 case 重放两次都报 8,693——方言按字段序列化，键序不同送出去的字节就不同。

**决定**：[`jsonBlob`](../../../packages/core/src/observability/blobs.ts#symbol=jsonBlob) 改成 `JSON.stringify` 原样写、不排键。代价是同一个值键序不同会存成两份正文（同一个消息对象每次序列化的键序相同，实际只在别的代码路径造出同值对象时多一份）。旧 blob 不迁移：改之前录下的 run 还原出来仍是排过序的，改之前存下的 case 也一样。

**守住它的测试**：[重建测试](../../../packages/core/test/observability-blobs.test.ts#test=重建content-档工具两个-run撞窗应急压缩摘要调用撞-429-重试每次调模型都能只凭账本-blob-还原成-provider-收到的那一份) 与 [save --call](../../../test/eval-script.test.ts#test=save---call存下的-case-与-provider-当时收到的那一份深相等写盘再读回也一样带段边界与来历) 都另比一次序列化后的消息与工具，修之前这两处是红的。

## 验收

- 列调用：[save 不给 --call](../../../test/eval-script.test.ts#test=save-不给---call列出这个-run-的每次模型调用编号用途模型估算-token有没有正文)
- 存下的 case 与 provider 收到的那一份深相等，消息与工具逐字节相同，写盘再读回也一样，带段边界与来历：[save --call](../../../test/eval-script.test.ts#test=save---call存下的-case-与-provider-当时收到的那一份深相等写盘再读回也一样带段边界与来历)
- 目录配置变了警告、没变不警告：[catalog changed](../../../test/eval-script.test.ts#test=save录下之后目录里这个模型的配置变了警告-catalog-changed没变不警告)
- metadata 档、编号越界、正文被清扫都报错：[还原不忠实就不存](../../../test/eval-script.test.ts#test=savemetadata-档没有正文调用编号越界正文被清扫都报错不存半份-case)
- 换段：[--section](../../../test/eval-script.test.ts#test=--section按段边界换一段trim空段丢掉其余原样不认识的段名与没有段边界的-case-报错)
- 基线、候选、N 次、送出去的是换过段的那一份、思考档照录下的、check.ts 的通过率：[run](../../../test/eval-script.test.ts#test=run基线是-case-录下的模型--vs-加候选各跑-n-次送出去的是-case-那一份换过段思考档照录下的checkts-判通过率)
- 会话根与缺省 case 目录按 `$ECHO_HOME` 找：[命令行](../../../test/eval-script.test.ts#test=命令行会话根与缺省-case-目录都按-echohome-找save-列调用存到-echohomeevals名字casejson)
- `unresolved`、integrity partial、自定义 `convertToLlm` 三条报错路径没有测试触发（脚本化的 run 造不出这三种记录），是纪律不是门。
