# 决定点交同一种 `Decision`，观测只用一个投影

> 状态:implemented · 提出 2026-11-30 · 拍板 2026-11-30 · 落地 2026-11-30([`decision.ts`](../../../packages/core/src/observability/decision.ts#symbol=projectDecision);点在 loop / compaction / memory 各自的 `observe.ts`;读侧在 `packages/base/src/observe/`) · 来源:用户 2026-11-30「这些切点的提交，有问题了或者说正常或者什么，都是一套标准的对象状态提交，然后我们在观测处理那里做统一化处理，这样可扩展就能解决这个问题，我们得代码应该面向对象，而不应该面向过程」；同日「一起并进来，旧数据不迁移，先写设计文档」<br>
> 与 [观测白盒化](../proposed/2026-11-03-observation-white-box.md) 的关系:那份 §5 给每一族决定点各起一个记录名;本条改成「所有决定点同一种记录」。§5 的清单(哪些切点、各自的原因集)仍是盘点依据。形态的家是 [观测](../../design/observability.md) §7,记录目录已随实现改过。

## 导读

**给谁看。** 要拍板的人,与实现它的 agent。假设已读 [观测](../../design/observability.md) §2–§5、§7,与 [观测不进主流程](../implemented/2026-09-14-observation-off-main-loop.md)。

**解决什么。** 今天每个决定点各造一种记录,共六种,字段名也各不相同(`cause` / `reason` / `decision` / `code`)。读的一侧只能逐个认:面板的异常定义 [`digestRun`](../../../packages/base/src/observe/digest.ts#symbol=digestRun) 按记录名列了四种,面板页面又按记录名各写一套展示。每加一个决定点,观测这边就要改好几处。产生的一侧也有问题:有的决定本来是结构化的结果,却被拍扁成一句话才往下传,于是原因码只能从文字里猜(§1)。

**最终形态。** 每个决定点产出同一种值 `Decision`:哪个点、走了哪一支、封闭集里的原因码、谁做的决定、链向谁(§2)。探针把它交给观测;观测只有一个投影函数,写成名为 `decision` 的记录(§3)。读的一侧按 `outcome` 统一判异常,按 `point` 查术语表展示(§5)。以后新增一个决定点只需三步:声明一个 `DecisionPoint`、在节点上交出 `Decision`、在术语表里加词;观测和面板的代码都不用动。本条实现两件事:这套机制本身,以及把现有六种记录换过来(§4)。白盒化 §5 其余各族之后按同一机制逐族补(§7)。

**Non-Goals(已决,不做)。**
- 不改给壳的事件(`AgentEvent` / `LifecycleEvent`)、hook 通知和给模型的那句话:它们照旧在节点上各自发出,文字一个字不变。观测是插桩,不订阅事件,也不从事件派生记录([观测](../../design/observability.md) §7)。
- 不迁移旧数据:已经落盘的六种旧记录不改写,面板把它们显示成通用行(§6)。
- 这一步不补白盒化 §5 其余各族、§6 因果、§7 诊断入账,只为它们把机制准备好(§7)。
- 不改 `ObservationRecordKind`、envelope、`schemaVersion`。
- 不改 `permission.wait`:它是一段 span,表达的是等人花了多久,不是一次决定。人拒绝的结果由 `tool.permission` 的决定记录表达。
- 执行的结果(`tool.execute` 出错、`memory.extract.finished`、`context.compact.failed`)和账本状态的变化(`inbox.*`、`task.*`、`memory.mutation.*`、`schedule.*`、`agent.phase.changed`)不是决定点,不在本条范围内(§2.1 的判据)。
- 不给 extension 开决定点(拍板 1)。

**拍板(2026-11-30,用户「按推荐」)。** 提出时列为待拍板的三条,都按推荐定了:
1. **决定点先不开放给 extension**,只能在 core 里声明。理由:extension 今天本来就没有观测发口([观测的公开线](../proposed/2026-09-07-observation-public-face.md) 已经拍板要公开发口,但还没实现)。等发口落地时,再决定发口要不要带一个交 `Decision` 的方法。
2. **`tool.start`(工具一直没启动:run 停了、被中断、插话改了方向)记成 `skip`,不再算异常。** 改之前它是 `tool.rejected` 的一种,计入面板的「工具被拦」。理由:没有谁拒绝这次调用,只是情况变了、系统没去跑;run 被中断这件事在 run 的终态里已经有了。
3. **`context.compact.evaluated`(压缩判断)也一并换掉。** 用户先前拍的是四种:工具被拦(含方言丢调用)、提取跳过、整理判断、重试。压缩判断同样是带封闭原因集的决定点,一起换,免得同一类东西留下两种形状。

**验收判据。** 详见 §8。主条可以机器判定:`packages/*/src` 里不再出现六个旧记录名;一次全部放行的工具调用,主线程交给观测线程的 `tool.*` 决定是 0 次;术语表覆盖每个声明了的点和原因;读旧账本不报错;typecheck、全仓测试、docs-lint、API 快照退出码都是 0,CI 两个 runner 都绿。

## 1. 现状

六种记录,各在哪里产生:

| 记录 | 产生在 | 字段 | 读它的 |
|---|---|---|---|
| `tool.rejected` | [run-turn.ts](../../../packages/core/src/loop/run-turn.ts#symbol=skipTool) 等 11 个拦截分支 | `stage` `cause` `decidedBy`,content 档 `reason` | `digestRun`(工具被拦)、页面瀑布图 |
| `tool.call.dropped` | 循环收到方言的 warning 时 | `code` `toolName` `toolCallId` `argsChars`,content 档 `args` | `digestRun`(工具被拦)、页面 |
| `model.retry.scheduled` | 循环的重试分支 | `attempt` `maxAttempts` `delayMs` `cause` | `digestRun`(模型重试)、页面 |
| `memory.extract.skipped` | [`Agent.enqueueExtract`](../../../packages/core/src/agent.ts#symbol=Agent.enqueueExtract) | `reason` `force`,链接 `runId` | 页面活动列表 |
| `memory.dream.evaluated` | [`Agent.runDreamPass`](../../../packages/core/src/agent.ts#symbol=Agent.runDreamPass) | `layer` `decision`,链接 `runId` | 页面活动列表 |
| `context.compact.evaluated` | [`runCompaction`](../../../packages/core/src/compaction/pipeline.ts#symbol=runCompaction) | `reason`(压缩的起因)、`decision`、各项数 | 页面上下文行 |

投影各写在三个 descriptor 里:[loop](../../../packages/core/src/loop/observe.ts#symbol=loopFactDescriptor)、[memory](../../../packages/core/src/memory/observe.ts#symbol=memoryFactDescriptor)、[compaction](../../../packages/core/src/compaction/observe.ts#symbol=compactionFactDescriptor)。读的一侧,[术语表](../../../packages/base/src/observe/lexicon.ts#symbol=lexicon) 给每个名字一条,页面另有 `EXTRACT_SKIP` / `DREAM_DECISION` / `COMPACT_DECISION` 三张原因映射。

产生的一侧,两处把结构化的决定拍扁了:

- **找不到工具。** `resolveTool` 返回的是 `{ ok, reason, message }`,[`explainMissingTool`](../../../packages/core/src/loop/run-turn.ts#symbol=explainMissingTool) 把它拼成一句英文就丢了结构,探针只能记 `not_found`。
- **方言丢调用。** 「到最后都没有名字」和「参数 JSON 不可解析」用的是同一个 `code: "tool_call_dropped"`,两者只在 message 文字里有区别;无主片段是另一个 code `tool_call_fragment_dropped`。

已经是对象形状的有两处,只是名字各起各的:[`dreamGate`](../../../packages/core/src/memory/harness.ts#symbol=dreamGate) 返回 `{ run, decision }`;`runCompaction` 里的 `evaluated(decision, numbers)`。

每个拦截节点今天并排做三件事:交探针、发通知(hook / 壳事件)、拼一条给模型的工具结果。本条只改第一件。

## 2. 形状

下面一个块前半是 core 的新文件 `observability/decision.ts`(纯 Web-standard),后半是节点上的用法;最后四行是反证,写错会编译不过。

```ts
// ── observability/decision.ts ──

/** 决定点走了哪一支。封闭集,改它要改本条记录。 */
export type DecisionOutcome =
  | "pass"     // 放行:按常规路径往下走
  | "reject"   // 拒绝:一个请求(模型的工具调用、外来的输入、投递)不被接受,请求方会收到拒绝
  | "skip"     // 跳过:系统自己的一件事这次不做(提取、整理、压缩、没启动的工具)
  | "rewrite"  // 改写:放行,但内容被改了(开压、hook 改参数 / 改上下文)
  | "retry"    // 重试:失败后再来一次
  | "give_up"  // 放弃:失败后不再试
  | "degrade"; // 降级:决定本身出了错,按缺省继续(hook fail-open 这类)

/** 算异常的结局。面板的异常只看它,不看点名。 */
export const ANOMALOUS_OUTCOMES: ReadonlySet<DecisionOutcome> = new Set<DecisionOutcome>(["reject", "retry", "give_up", "degrade"]);

/** 一个决定点的声明,与产生它的模块放在一起(loop 的在 loop/observe.ts,记忆的在 memory/observe.ts……)。 */
export type DecisionPoint<R extends string = string> = Readonly<{
  /** `<领域>.<切点>`,沿用该领域已有的记录名前缀:`tool.lookup`、`model.retry`、`memory.extract`、`context.compact`。 */
  id: string;
  /** 偏离常规那几支的原因,封闭集。放行没有原因。 */
  reasons: readonly R[];
  /** 放行要不要成记录。后面已经有记录能证明放行的填 `"drop"`(放行的工具调用会有 `tool.execute`)。 */
  pass: "record" | "drop";
  /** 按拍反复判的点填 `"on_change"`(2026-12-02 加,§7 第 3 步第 4 小步):观测侧按「点 + attrs」只记变化。 */
  repeat?: "on_change";
}>;

/** 谁做的决定。即今天的 `ToolDecidedBy`,搬到这里,loop 改为引用它。 */
export type DecidedBy = "hook" | "policy" | "human" | "timeout";

/** 投影写进 attributes 的固定键,点自己的 attrs 不许重名。 */
type ReservedKey = "point" | "outcome" | "reason" | "by" | "toolCallId" | "triggeredBy" | "startedRunId";

type DecisionCommon<R extends string> = Readonly<{
  point: DecisionPoint<R>;
  by?: DecidedBy;
  /** 这个点自己的标识与数(attempt、delayMs、layer、used / target……)。只放标量,metadata 档就记。 */
  attrs?: Readonly<Record<string, string | number | boolean>> & Readonly<Partial<Record<ReservedKey, never>>>;
  /** 链向谁:白盒化「因为谁」落在决定点上的那一段。 */
  links?: Readonly<{ toolCallId?: string; triggeredBy?: string; startedRunId?: string }>;
  /** 自由文本:hook / 人给的理由、被丢调用的参数原文。只在 content 档投影,按正文预算截断。 */
  note?: string;
}>;

/** 放行不带原因;其余几支必须带一个,且取自 `point.reasons`(`NoInfer` 让原因只从点推断,不反过来放宽)。 */
export type Decision<R extends string = string> = DecisionCommon<R> &
  (Readonly<{ outcome: "pass"; reason?: never }> | Readonly<{ outcome: Exclude<DecisionOutcome, "pass">; reason: NoInfer<R> }>);

/** 节点上造决定都经它:按点推断原因集,做类型检查;运行时原样返回,不拷贝。 */
export function decide<R extends string>(d: Decision<R>): Decision {
  return d;
}

// ── 用法:以「找不到工具」为例 ──
declare function probe(fact: { kind: "decision"; decision: Decision }, turnId: string): void; // 循环的探针(loopProbeFor)
declare const use: { id: string; name: string };
declare const turnId: string;
declare const textForModel: string; // explainMissingTool 的返回值,给模型的话照旧

// loop/observe.ts:点与产生它的模块放在一起
export const TOOL_LOOKUP = { id: "tool.lookup", reasons: ["not_found", "not_visible"], pass: "drop" } as const satisfies DecisionPoint;

// run-turn.ts:找不到时交拒绝(notify 与 toolResultMessage 不变);找到了也交一次放行,记不记由投影按 point.pass 决定
probe({ kind: "decision", decision: decide({ point: TOOL_LOOKUP, outcome: "reject", reason: "not_found", attrs: { toolName: use.name }, links: { toolCallId: use.id }, note: textForModel }) }, turnId);
probe({ kind: "decision", decision: decide({ point: TOOL_LOOKUP, outcome: "pass", links: { toolCallId: use.id } }) }, turnId);

// @ts-expect-error 原因不在这个点的原因集里
decide({ point: TOOL_LOOKUP, outcome: "reject", reason: "typo" });
// @ts-expect-error 偏离常规的那几支必须带原因
decide({ point: TOOL_LOOKUP, outcome: "reject" });
// @ts-expect-error 放行不带原因
decide({ point: TOOL_LOOKUP, outcome: "pass", reason: "not_found" });
// @ts-expect-error attrs 不许用投影保留的键
decide({ point: TOOL_LOOKUP, outcome: "pass", attrs: { point: "x" } });
```

### 2.1 什么算决定点

**判据:** 决定点是节点上一次「常规路径走不走、怎么走」的判断,结局在判断的那一刻就定下了。以下三类不是决定点:

- **执行的结果**:事情做了,结果是成或败(`tool.execute` 的 `isError`、`memory.extract.finished`、`context.compact.failed`、`memory.mutation.*`)。
- **账本或状态的变化**:`inbox.*`、`task.*`、`schedule.*`、`agent.phase.changed`、`agent.equipment.changed`。
- **时长**:`permission.wait` 这类 span。

只有一个边界情况:`agent.input.blocked`(hook 拦下一条输入)是决定点,但它属于 [输入的生命周期](../implemented/2026-11-05-input-lifecycle.md) 那组记录,跟 hook 那一族一起换(§7)。

## 3. 投影与记录

**挂接。** 每个 owner 的事实 union 加一个成员 `{ kind: "decision"; decision: Decision }`,它的 descriptor 遇到这个成员就交给同一个函数(下面是已有文件里的片段,不单独编译):

```ts ignore-check
// observability/decision.ts
export function projectDecision(
  d: Decision,
  at: Readonly<{ occurredAt: number; scope: ObservationFactScope }>,
  policy: ObservationCapturePolicy,
): ObservationFactProjection | null;

// loop/observe.ts 的 projectLoopFact 里多一个分支(memory、compaction 同样)
case "decision": {
  const call = fact.decision.links?.toolCallId;
  return projectDecision(fact.decision, { occurredAt: fact.at, scope: scopeOf(fact, call === undefined ? {} : { toolCallId: call }) }, policy);
}
```

身份(scope)仍由各 owner 给:循环和压缩里的决定挂在发出它的循环实例的 run / turn 下,带 `toolCallId` 的再挂到这次调用上。记忆的决定和今天一样是 **run 之外的活动**(scope 为空),通过 `triggeredBy` / `startedRunId` 链回 run。

**`projectDecision` 的规则(唯一一份):**

1. `policy` 是 `off` 时返回 `null`。
2. `outcome === "pass"` 且 `point.pass === "drop"` 时返回 `null`。返回 `null` 就不会交给观测线程,所以放行的节点在主线程上只多一次函数调用。
3. 其余情况:`kind: "event"`、`name: "decision"`;`attributes` 是 `{ point: point.id, outcome, reason?, by?, ...attrs, toolCallId?, triggeredBy?, startedRunId? }`;`body` 与 `attributes` 相同,content 档再加 `note`(按 `MAX_PROJECTED_TEXT_BYTES` 截断,截断了带 `noteTruncated: true`)。
4. 三个 owner 的 instrumentation `version` 从 `"1"` 升到 `"2"`:body 的形状变了。

**公开读面新增**(`@echo-agent/core/observability`,与 `RUN_BOUNDARY_NAMES` 同一处;API 快照要更新):

- 常量 `DECISION_RECORD`,值是 `"decision"`;
- 类型 `DecisionOutcome` 与常量 `ANOMALOUS_OUTCOMES`(§2 那一份);
- 常量 `DECISION_POINTS`,类型 `readonly Readonly<{ id: string; reasons: readonly string[] }>[]`:core 声明的全部决定点,读的一侧据此认点、检查术语表覆盖。

`DECISION_POINTS` 在 `public.ts` 里汇总各模块的点常量(`observability/` 不反过来 import loop / memory / compaction)。`Decision`、`DecisionPoint`、`projectDecision` 不公开:写面在内部([观测的公开线](../proposed/2026-09-07-observation-public-face.md))。

### 3.1 承重约束

**DO**
- 节点上的 `Decision` 一律经 `decide()` 造,原因集由类型检查(§2 末尾四条反证)。
- 节点上交的 `Decision` 只含手上已有的值:模块里的点常量、原因码、标量、id。`note` 引用的是已经存在的字符串(给模型的那句话、hook 给的理由),不新拼。
- 放行也交。记不记由 `point.pass` 决定,决定发生在投影里,节点不管。
- 原因必须从结构化的值来。方言丢调用的原因按 `code` 加上「有没有名字」来分(§4),不解析 message 文字。
- 给模型的话、壳事件、hook 通知照旧各自发,文字一个字不变。

**DON'T**
- 在节点上按点名写分支去决定记不记(那是投影的事)。
- 往 `attrs` / `note` 里放上下文、工具参数或结果的正文。正文仍然走上下文镜像 / blob(白盒化 §2)。
- 交决定时 `await`,或在主线程上哈希、`JSON.stringify`、深拷贝。
- 在读的一侧按点名硬编码异常。

## 4. 六种记录怎么换过来

| 旧记录(条件) | point | outcome | reason(封闭集) | by | attrs | links | pass |
|---|---|---|---|---|---|---|---|
| `tool.rejected` stage `lookup` | `tool.lookup` | reject | `not_found` `not_visible` | — | `toolName` | `toolCallId` | drop |
| `tool.rejected` stage `arguments` | `tool.arguments` | reject | `bad_params` | — | `toolName` | `toolCallId` | drop |
| `tool.rejected` stage `preToolUse` | `tool.preToolUse` | reject | `blocked` `bad_params`(hook 改坏了参数) | hook | `toolName` | `toolCallId` | drop |
| `tool.rejected` stage `permission` | `tool.permission` | reject | `denied` `cancelled` `aborted` | `denied` 带 policy / human / timeout;`cancelled` `aborted` 不带 | `toolName` | `toolCallId` | drop |
| `tool.rejected` stage `start` | `tool.start` | skip(拍板 2) | `aborted` `interrupted` `superseded` | — | `toolName` | `toolCallId` | drop |
| `tool.rejected` stage `postToolUse` | `tool.postToolUse` | reject | `blocked` | hook | `toolName` | `toolCallId` | drop |
| `tool.call.dropped` | `tool.parse` | reject | `no_name` `bad_json` `orphan_fragment` | — | `code` `toolName?` `argsChars` | `toolCallId?` | drop |
| `model.retry.scheduled` | `model.retry` | retry(2026-12-01 起还有放弃 / 改写 / 跳过,见 §7 第 1 步) | `retryable`(见下面逐条说明) | — | `errorCode` `attempt`(即将开始的那次) `maxAttempts` `delayMs` | — | drop |
| `memory.extract.skipped` | `memory.extract` | skip | `ExtractSkipReason` 九种 | — | `force` | `triggeredBy` | drop |
| `memory.dream.evaluated` | `memory.dream` | pass(`due`)/ skip | `in_progress` `too_soon` `few_writes` `few_turns` `few_files` `locked` | — | `layer` | `triggeredBy` `startedRunId` | record |
| `context.compact.evaluated` | `context.compact` | pass(`below_target`)/ skip / rewrite(`run`) | skip:`no_stage` `no_window` `cooldown` `hook_blocked`;rewrite:`run` | `hook_blocked` 时为 hook | `compactionReason`(`auto` `overflow` `manual` `idle`)及 `used` `window` `target` `goal` `calibration` `overhead`(有算才带) | — | record |

逐条说明:

- **`tool.start`。** 原因直接用 [`skipCauseOf`](../../../packages/core/src/loop/run-turn.ts#symbol=skipCauseOf) 的三个值。今天的探针把 `interrupted` 并进了 `aborted`,这次分开记,不再拍扁。
- **`tool.parse`。** 原因在循环收到 warning 的地方按结构化字段分:`code === "tool_call_fragment_dropped"` 记成 `orphan_fragment`;否则没有名字的记成 `no_name`,其余记成 `bad_json`。这个优先级与 openai 方言一致:没有名字的调用不解析参数,直接丢。`ProviderEvent` 不改。
- **`model.retry`。** 只在失败之后才会判,所以没有放行。2026-11-30 落地时 reason 装的是失败那次的错误码(全部 `ErrorCode`——provider 可以把别的码显式标成可重试,openai 方言把 `protocol` 标成可重试);**2026-12-01 补齐出口时改了**:reason 是为什么走这一支,错误码挪到 attrs 的 `errorCode`(见 §7 第 1 步)。原来那份错误码清单与对齐它的编译期断言随之删掉。
- **`memory.extract`。** 放行这一支由提取子循环的 run 和 `memory.extract.finished` 来证明,所以填 `drop`。
- **`memory.dream`。** 开整(`due`)今天就记,继续记成放行,用 `startedRunId` 链到那次整理。
- **`context.compact`。** 今天每次判断都记(白盒化 §5 写明这是「放行不记」的例外),继续 `record`。`hook_blocked` 记成 `skip` 而不是 `reject`:压缩是系统自己的事,不是谁发来的请求。今天的属性名 `reason`(压缩的起因)改叫 `compactionReason`,把 `reason` 留给决定的原因。

## 5. 读的一侧

- **`digestRun`。** 异常分三类:`decision`(所有 `outcome ∈ ANOMALOUS_OUTCOMES` 的决定记录,带 point,页面按 point 分组显示)、`toolError`(`tool.execute` 出错)、`gap`(记录缺口)。原来的 `retry` / `toolRejected` 两类并进 `decision`。步骤序列**也只按结局**:重试算一格等待,拒绝算一格失败;放弃与降级只计异常、不占格(2026-12-01:放弃时那次失败的生成已经画了一格失败,再画一格是重复);放行 / 跳过 / 改写不进步骤序列——落到今天的点上就是「`model.retry` 的重试是等待、`tool.*` 的拒绝是失败」,而 `digest.ts` 里不出现任何点名。
- **术语表。** 删掉六个旧记录名的条目,加一条 `decision`,再加三张表:七种结局各一个词;每个点一个词;每个点的每个原因一个词。页面里的 `EXTRACT_SKIP` / `DREAM_DECISION` / `COMPACT_DECISION` 三张映射删掉,统一从术语表取。新词照 [面板重做](../implemented/2026-11-30-observe-panel-redesign.md) 的 DO 登记,四个字段齐全。
- **页面。** 瀑布图和活动列表里,决定记录按 point 归位,画面与改之前保持一致:`tool.*` 的拒绝是一行没有执行段的工具行(`tool.start` 的跳过同样没有执行段,标「没启动」、中性色);`model.retry` 是模型行上的退避;`context.compact` 汇总进 run 结束那一行;`memory.*` 进活动列表,按点名前缀归类,点开能回到链向的 run(`startedRunId` 优先,其次 `triggeredBy`)。异常按「点 · 结局」分组显示,组名取术语表。不认识的点(比如将来新加、术语表还没登记的)显示成通用行,标签就是点名原文。
- **`observe show`。** renderer 本来就不按记录名特殊处理,不用改;快照测试随新记录名更新。

## 6. 旧数据

不迁移。已经落盘的 `tool.rejected` 等六种记录照原样保留,读面不报错,页面显示成通用行(名字来自术语表;删掉之后就是原文),它们不再计入异常。产品的过期规则(各 30 天)照常清理。

## 7. 之后:白盒化 §5 其余各族

机制落地后,白盒化 §5 的每一族都只是「声明点 + 节点交 `Decision` + 术语表加词」,§5 表里给每族起的那些记录名(`agent.input.refused`、`admission.rejected`、`hook.decided`、`model.retry.stopped`、`inbox.skipped`、`schedule.rejected` …)不再使用。按以下顺序逐族开工,每族单独拍板:

1. **已做(2026-12-01,用户拍板「keyi」)** `model.retry` 补齐放弃的那几支。拍板的取舍:reason 统一成「为什么走这一支」,失败那次的错误码挪到 attrs 的 `errorCode`(此前 reason 装的就是错误码,补上放弃后同一字段会有两种意思,`aborted` 两边都有还会撞名)。失败之后的出口与记法:
   - 错误可重试、次数没到:重试 · `retryable`,attrs 带即将开始的 `attempt` 与 `delayMs`;
   - 次数到顶:放弃 · `max_attempts`;错误本来就不可重试:放弃 · `not_retryable`(最后一次恰好是不可重试的错,记 `not_retryable`——再给次数也不会重试;撞窗本可应急,算次数到顶);
   - 撞窗、应急压缩压成了:改写 · `recover`(换了上下文再来,不算重试;压缩自己的判断另有 `context.compact`);压不动或这一轮已应急过:放弃 · `recover_failed`;
   - 失败那一刻、或退避等着的时候 run 被停:跳过 · `aborted`——是谁停的,不是这道门放弃,不算异常。
   面板:模型行上「重试 N 次」与退避只数重试那几条,其余几支各标一个「结局 · 原因」;放弃算异常但不在步骤条上占格(§5)。验收:[失败之后的每个出口](../../../packages/core/test/observability-decisions.test.ts#test=模型调用失败之后每个出口各交一个-modelretry-决定重试-次数到顶-不可重试-应急压缩后再来-压不动-run-被停)。
2. **已做(2026-12-01,用户拍板「按推荐」)** hook 一族,范围是 `preToolUse` / `postToolUse` / `userPromptSubmit` 三种。拍板的两条:
   - **决定点经拦截结果知道 hook 出错**:公开类型 [`Interception`](../../../packages/core/src/hooks/runtime.ts#symbol=Interception) 加可选字段 `failures`(`{ hookId, error }[]`),运行时把抛错 / 超时的 hook 写进结果;此前出错只走一个没人接的 `onHookFailure` 回调,账本里一点痕迹都没有。没选「把 `onHookFailure` 接到一条单独的记录」:那样不知道出错发生在哪个点、哪次调用。
   - **`agent.input.blocked` 删掉**,换成 `input.userPromptSubmit` 决定点(声明在 `agent-observe.ts`)的拒绝;给宿主的诊断 `user_prompt_blocked` 不动。旧数据不迁移。
   各点的出口:`tool.preToolUse` 加改写 · `patched`(改了参数且合法)与拒绝 · `hook_failed`(这个点 fail-closed,出错按拦下处理,此前与 hook 主动拦下混在一起);`tool.postToolUse` 加改写 · `patched`、降级 · `bad_patch`(改出来的结果写坏、退回工具自己那份)与降级 · `hook_failed`(出错当它没说话);`input.userPromptSubmit` 是拒绝 · `blocked`、改写 · `patched`、降级 · `hook_failed`,放行不记。出错的 hookId 进 attrs 的 `failedHooks`,异常原文只进 content 档的 `note`;改动前后的参数 / 结果 / 话是正文,不进决定。面板:工具行上只有拒绝与跳过算「被拦 / 没启动」,改写与降级在行上另标、调用照常。当时不在这一步的 `contextBeforeBuild`、`stop`、`preCompact` 三种 hook **已做(2026-12-02)**,都是 fail-open:新点 `turn.contextBeforeBuild`(拒绝 · `blocked`,这次不发、run 以中止收场;改写 · `patched`;降级 · `hook_failed`,attrs 带 `attempt`)、`reply.stop`(拒绝 · `blocked`,run 开一条 `stop_hook` 回应接着干,attrs 的 `continuation` 是第几次;放弃 · `max_continuations`,想拦但次数到顶、照常收尾;降级 · `hook_failed`),都声明在 `loop/observe.ts`;`preCompact` 拦下本来就是 `context.compact` 的跳过 · `hook_blocked`,出错不另开点——出错的 hookId 进这次判断的 `failedHooks`、原文进 note,一次判断仍只有一条决定。只通知不拦截的 hook 出错仍不在这里。验收:[其余三种 hook](../../../packages/core/test/observability-decisions.test.ts#test=其余三种-hook2026-12-02contextbeforebuild-拦下-改写-出错stop-拦下接着干-次数到顶-出错各记一个决定出错原文只在-content-档)、[preCompact 出错](../../../packages/core/test/observability-context.test.ts#test=precompact-出错2026-12-02fail-open照常判不另开点出错的-hook-进这次-contextcompact-决定的-failedhooks原文进-note)。同日补了压缩逐阶段的结局(白盒化 §5 压缩那一行):`context.compact` span 结束的 body 带 `stageResults`(每个阶段 `applied` / `no_change` / `not_smaller` / `failed` / `skipped_goal_met` / `skipped_aborted`),`not_smaller` 是白盒化清单外补的一种——自动或空闲压缩时改出来的不比原来小、没采纳,与「没改动」不是一回事。这是字段补充,不是决定点。验收:[逐阶段的结局](../../../packages/core/test/observability-context.test.ts#test=压缩逐阶段的结局2026-12-02span-结束带上每个阶段没改动-抛错-没变小没采纳-采纳-压到目标后没轮到)。验收:[拦截结果带上出错的 hook](../../../packages/core/test/observability-decisions.test.ts#test=拦截结果带上出错的-hookfail-open-出错当它没说话接着跑后面的fail-closed-出错即拦下没出错就没有-failures)、[工具的两道 hook](../../../packages/core/test/observability-decisions.test.ts#test=工具的两道-hook改了参数-结果是改写pretooluse-出错是拒绝hookfailedposttooluse-改坏或出错是降级出错原文只在-content-档)、[userPromptSubmit](../../../packages/core/test/observability-decisions.test.ts#test=userpromptsubmit拦下是-inputuserpromptsubmit-的拒绝不再有-agentinputblocked改了这句话是改写出错是降级原话照进-transcript)。
3. 受理与 admission、收件闸门、定时、工具 lookup 的细分原因。2026-12-01 盘点后拆成五小步,依次做、各自一个 PR:
   1. **已做(2026-12-01)工具 lookup 细分**:[`explainMissingTool`](../../../packages/core/src/loop/run-turn.ts#symbol=explainMissingTool) 返回原因码,给模型的话从它派生、一字不变;`tool.lookup` 的 `not_found` 拆成 `unknown`(开头名单里就没有)/ `unloaded`(池里没了)/ `disabled` / `deferred` / `not_yet_available`(中途才可用),`not_visible` 不变。给壳的事件仍是 `toolUseFailed{cause:"not_found"}`。验收:[五种原因](../../../packages/core/test/observability-decisions.test.ts#test=找不到工具分五种原因2026-12-01开头就没有-池里没了-禁用-还没取-schema-中途才可用给模型的话从原因派生一字不变)。
   2. **已做(2026-12-02,用户拍板「按推荐」)受理**:所有入口共用一个点 `agent.request`(声明在 `agent-observe.ts`),入口记在 attrs 的 `method`(prompt / continue / steer / followUp / compact / reload / requestReload / equip / reset / watchInbox,换装备另带 `field`);只记拒绝。[`refuseWorkReason`](../../../packages/core/src/agent.ts#symbol=Agent.refuseWorkReason) 返回原因码与那句话(九支收成 busy / inbox_pending / inbox_failed / lease_lost / stopping / stopped / not_running / no_responder),各入口自己的拒绝各给一个码,共 22 个。**公开 API 的拒绝原因仍是那句话**(`prompt` 抛的错误、`compact` / `reload` / `watchInbox` 返回的 reason、`availability_changed` 事件都不变),原因码只进观测,那句话进 note(content 档)。热部署的拒绝在 `createEcho` 里判,经 Agent 的内部方法 `noteRequestRefused` 记。不在这一步:四处各写一份的「忙」判断合并、换装备不看相位与锁(像缺陷,改行为,另开)。验收:[受理](../../../packages/core/test/observability-decisions.test.ts#test=受理2026-12-02请求被拒记-agentrequest-的拒绝入口在-method原因是封闭码给调用方的话不变原话只在-content-档)。
   3. **已做(2026-12-02,用户拍板「按推荐」)admission**:新点 `run.admission`(`agent-observe.ts`):拒绝 · `stopping` / `lease_lost`(`paused` 在 `AgentAdmissionResult` 里声明、standalone 不产生),attrs 的 `source` 是 user / inbox;admission 自己没有探针,拒绝回到 `Agent.admitUserRun` 与 `consumeInbox` 两处记。放行不记。**排队时长**拍板放进 `run.accepted` 的 body(而不是另记一条放行决定):公开类型 [`RunAcceptedBodyV1`](../../../packages/core/src/observability/draft.ts#symbol=RunAcceptedBodyV1) 加可选 `waitedMs`,Sequencer 的边界 body 校验从「恰好 `{ header }`」放宽到 `{ header, waitedMs? }`(waitedMs 须为非负有限数);入队时在 slot 上记 `Date.now()`、颁发 permit 时相减。隔离子循环不排队、不带。验收:[admission](../../../packages/core/test/observability-decisions.test.ts#test=admission2026-12-02runaccepted-的-body-带排队时长-waitedmsadmission-关门后提交的-run-记-runadmission-的拒绝leaselostsource-user)、Sequencer 的 body 校验(`observability-sequencer.test.ts`)。
   4. **已做(2026-12-02,用户拍板「按推荐」)收件**。拍板的是每秒一拍的跳过怎么记:**观测侧去重**。[`DecisionPoint`](../../../packages/core/src/observability/decision.ts#symbol=DecisionPoint) 加可选字段 `repeat: "on_change"`;节点每拍照常交决定,[`projectDecision`](../../../packages/core/src/observability/decision.ts#symbol=projectDecision) 按「点 + attrs」记住上一次的「结局:原因」,一样就返回 null,变了才记;放行也算一次变化(忙 → 扫了一拍 → 又忙,第二次忙照记)。去重状态 [`DecisionMemo`](../../../packages/core/src/observability/decision.ts#symbol=DecisionMemo) 每个探针 sink 一份,由 [`factSinkToThread`](../../../packages/core/src/observability/fact-sink.ts#symbol=factSinkToThread) 建,经 descriptor 的 `project` 传给 `projectDecision`;它在观测这一侧,主线程不多等、不多算。这类点的 attrs 只放标识,不放会变的数。没选「节点自己记上一次的值」:每个按拍的节点各写一份比较,且节点为观测多存状态。四类点:
      - **`inbox.ingress`(新)**:一条投递收不收,声明在 `inbox/observe.ts`。拒绝 · `lease_lost` / `stopping` / `stopped` / `not_ready` 是 Agent 的生命周期闸(`ingressGate` 的原码换成下划线写法,在 `acceptInboxRecord` 记),`empty_dedupe_key` / `message_shape` / `inbox_sealed` 是账本的校验(在 `InboxStore.accept` 记,此前记成 `inbox.rejected{invalid-request}`);同一个 dedupeKey 还有没处理完的是跳过 · `duplicate`(此前记成 `inbox.accepted{deduplicated:true}`,本进程投的与扫盘发现的都改),attrs 带 `via` 与已有那条的 `existingId`。放行不记,收下的仍是 `inbox.accepted`。**`inbox.rejected` 以后只表示落盘失败**(写不进去、序号溢出),是执行的结果;`deduplicated` 字段从收件事实里删掉。给调用方的结果(`DurableDeliveryResult`、`InboxAcceptOutcome`)不变。
      - **`inbox.poll`(新,`on_change`)**:轮询这一拍扫不扫(`Agent.pollInbox`,每秒一拍),跳过 · `not_running` / `busy` / `inbox_pending` / `inbox_failed`,经 Agent 的探针交;此前四种都是静默 return。
      - **`inbox.refresh`(新,`on_change`)**:扫盘时没收进来的记录,跳过 · `bad_record`(读不出来,本进程此后不再读它)/ `legacy_record`(旧格式,每拍都会读到,靠去重只记一次)/ `ack_barrier`,attrs 只有 `recordId`。
      - **`session.send`(新)**:发给另一段会话被拒,声明在 `session/observe.ts`;拒绝 · `invalid` / `not_found` / `closed` / `unreachable`,attrs 的 `to` 只放校验过的会话 id(`invalid` 的那串是模型填的,只随那句话进 note)。`EchoSessions` 没有探针,经依赖里的 `decided` 出口交给 Agent 的内部方法 `noteDecision`(`createEcho` 接线),记成 run 之外的活动。写不进对方 inbox(`store-error`)是执行的结果,不在这里。(2026-12-02 因果那一步改为**放行也记**,带 `to` / `ref` / `recordId`、链回那次工具调用,见[白盒化 §6](../proposed/2026-11-03-observation-white-box.md) 第 5 条。)

      不在这一步:`consumeInbox` 的几种不消费(它的提前返回与 `inbox.poll` 判的是同一组条件,admission 拒绝已是 `run.admission`,`assertAcceptsWork` 拒绝走诊断 `inbox_consume_refused`);旧格式记录每拍重读一遍的开销(盘点时记下的,是行为问题,另开)。验收:[去重机制](../../../packages/core/test/observability-decisions.test.ts#test=按拍反复判的点只记变化repeat-onchange2026-12-02去重在观测这一侧每个-sink-一份同一个点按-attrs-分开记放行也算一次变化没声明的点每次都记)、[刷新跳过的记录](../../../packages/core/test/observability-decisions.test.ts#test=刷新跳过的记录2026-12-02旧格式每拍都撞上只记一条-inboxrefresh坏档记一条之后本进程不再读它)、[闸门与轮询](../../../packages/core/test/observability-decisions.test.ts#test=收件2026-12-02生命周期闸拒掉的投递记-inboxingress-的拒绝轮询每拍都交-inboxpoll忙着的那几拍只记头一条放行不记)、[发给会话](../../../packages/core/test/observability-decisions.test.ts#test=sessionsend2026-12-02发给另一段会话被拒记-sessionsend-的拒绝收件人校验过才进-attrs给工具的话只在-content-档)、[重复投递与校验拒绝](../../../packages/core/test/inbox-observe.test.ts#test=内存账本accept-accepted同-key-再投-决定-inboxingress-跳过-duplicate空-key-决定-拒绝-emptydedupekeyreserve-noteconsumed-consumedack-acked-带-runidrelease-带-reason)。反证(实现时做过):把去重那一行改成永不命中,前三条变红。
   5. **已做(2026-12-02,用户拍板「按推荐」)定时**。拍板的是 `schedule_create` 工具自己的三条前置校验也并进 `schedule.add`(对模型来说和创建闸是同一件事:这个定时没建成)。三个新点都声明在 `schedule/observe.ts`,经定时自己的探针交:
      - **`schedule.add`**:建不建。拒绝 · `duplicate_id` / `limit_reached` / `empty_prompt` / `interval_too_short` / `in_past` / `bad_cron`(创建闸 `addSchedule`),`bad_trigger` / `bad_time` / `bad_interval`(工具的前置校验)。两处都经 [`refuseSchedule`](../../../packages/core/src/schedule/harness.ts#symbol=refuseSchedule):记决定、返回原样的错误;给模型的那句英文一字不变,也进 note(content 档)。attrs 有 `scheduleKind`(知道的时候)。放行不记,建成的有 `schedule.created`。
      - **`schedule.tick`(`on_change`)**:这一拍走不走。上一拍还卡在投递上就跳过 · `in_flight`(不许重入),此前是静默 return;每拍都交,放行也交,卡住的那一段只有头一条。
      - **`schedule.fire`**:到期的这条投不投。周期任务欠着的那次超了窗是跳过 · `missed`(every 超窗对齐到下次、cron 超宽限游标跳到现在;tick 与重启补跑都会判),attrs 带 `scheduleId` / `scheduleKind` / `via`。**`schedule.missed` 删掉**,它本身就是这次跳过的判断;旧数据不迁移,面板术语表也删了它的词条(旧库里的显示成通用行)。放行也交、不记,投进去的有 `schedule.delivered`。

      盘点时担心的「投递被拒每拍重复」已经不在了:丢锁、收件账本封了、暂停交接这三种会拒收的情况都先停定时器(`stopSchedule`)。剩下的落盘一直失败时每拍一条 `inbox.rejected` + 诊断 `schedule_fire_failed`,那是执行的结果,不在这里。不在这一步:`ensureLoaded` 把缺 id / prompt 的条目静默丢掉(缺陷,改行为,另开);`schedule_cancel` 找不到那条。验收:[建定时任务被拒](../../../packages/core/test/observability-decisions.test.ts#test=建定时任务被拒2026-12-02创建闸与-schedulecreate-工具的前置校验都记-scheduleadd-的拒绝给模型的那句英文一字不变也进-note)、[这一拍](../../../packages/core/test/observability-decisions.test.ts#test=定时器这一拍2026-12-02上一拍卡在投递上时每拍都交-scheduletick-的跳过只记头一条走完一拍之后再卡住照记到期放行不记)、[跳过欠账](../../../packages/core/test/observability-decisions.test.ts#test=跳过欠账2026-12-02投影成-schedulefire-的跳过-missed带-scheduleid-schedulekind-via不再有-schedulemissed-记录)、[tick 里的跳过欠账](../../../packages/core/test/schedule.test.ts#test=cron-欠着的那次超过宽限仍投不进去不投游标跳到-now记-schedulefire-跳过-missedtick下一次照常)。反证(实现时做过):拿掉 `schedule.tick` 的 `repeat: "on_change"`,「这一拍」那条变红。

   至此第 3 步的五小步都做完了。
4. **已做(2026-12-02)授权拒绝细分与 `tool.execute` 结束标记**(白盒化 §5「工具」那一行的其余部分)。
   - **`tool.permission` 加两个原因**,都是循环自己分得清的分支、都按拒绝处理(fail-closed)、`by` 仍是 policy:`invalid_verdict`(裁决形状不对)与 `authorize_threw`(authorize 抛了)。非法裁决由 [`normalizeVerdict`](../../../packages/core/src/permission/ledger.ts#symbol=normalizeVerdict) 一律换成同一个对象 [`INVALID_VERDICT`](../../../packages/core/src/permission/ledger.ts#symbol=INVALID_VERDICT),第二道验形原样放过;Agent 的 stage 先验过一次、交给循环的就是它,循环按对象身份认出来,不解析那句话。`denied` 不拆:策略 / 人 / 超时由 `by` 分开(超时是 `by: "timeout"`,不另起原因)。给模型的那句话、`AgentEvent`、`permission.wait` 都不变。
   - **Agent 的 stage 替策略定的三支(2026-12-02,用户拍板「按推荐」)**:「策略要问人、但声明了没有应答方(`responder:"none"`)」「声明了宿主应答、却没人订阅 lifecycle」「安全分类器拦下」此前都折成一条普通拒绝、记成 `denied`。公开的 [`PermissionVerdict`](../../../packages/core/src/permission/types.ts#symbol=PermissionVerdict) 的拒绝加可选的 `cause`([`PermissionDenyCause`](../../../packages/core/src/permission/types.ts#symbol=PermissionDenyCause):`no_responder` / `no_subscriber` / `safety_classifier`),stage 在这三处填上,循环据它记原因(by 仍是 policy);`normalizeVerdict` 只认这三个值,别的丢掉、照常是 `denied`。给模型的话不变。验收:[授权拒绝的分类](../../../packages/core/test/observability-decisions.test.ts#test=授权拒绝的分类2026-12-02permissionverdictcause没有应答方记-noresponder安全分类器拦下记-safetyclassifier裁决带的-cause-只认封闭集)。反证:循环不看 `cause` 时这条变红。
   - **`tool.execute` 的 `span_end` 加两个标量**,只在为真时给:`crashed`(工具违约:抛了、或交回来的不是一份结果,结果是循环替它写的那条错误;与工具自己交回 error 结果分开)、`spilled`(结果超了上限,进对话的只有说明加头尾预览,全文另存;存不下也算)。外存在 `tool_ended` 之后才做,所以「超不超上限」挪到探针之前判一次,探针与外存共用这一个结果([`spillOversized`](../../../packages/core/src/tools/output.ts#symbol=spillOversized) 是不再重判的那一半),主循环不为观测多数一遍字。面板工具行:崩溃的显示「工具崩溃」,外存的加一个「结果已外存」标记。
   验收:[授权拒绝细分](../../../packages/core/test/observability-decisions.test.ts#test=授权拒绝细分2026-12-02策略交回的裁决不合法记-invalidverdictauthorize-抛了记-authorizethrew都是-fail-closedby-policy给模型的话不变)、[执行结束的两个标记](../../../packages/core/test/observability-decisions.test.ts#test=toolexecute-结束的两个标记2026-12-02工具抛了记-crashed与工具自己交回-error-分开结果超上限被外存记-spilled正常结束两者都没有)。反证(实现时做过):把拒绝原因写死回 `denied`、拿掉 `spilled`,两条都变红。

§6 因果、§7 诊断入账不走这套机制,另行处理。

## 8. 验收

1. `grep -rnE '"(tool\.rejected|tool\.call\.dropped|model\.retry\.scheduled|memory\.extract\.skipped|memory\.dream\.evaluated|context\.compact\.evaluated)"' packages/*/src` 没有输出。
2. 原来那些决定点测试改成断言 `decision` 记录,每条的 point / outcome / reason / by / links 与 §4 表一致:[找工具](../../../packages/core/test/observability-decisions.test.ts#test=模型点了一个不存在的工具记-toollookup-的拒绝unknown不发-toolexecute)、[策略拒绝](../../../packages/core/test/observability-decisions.test.ts#test=策略直接拒绝记-toolpermission-的拒绝deniedby-policy理由只在-content-档进-body-的-note)、[插话撤掉的调用](../../../packages/core/test/observability-decisions.test.ts#test=输入-这一轮-这一轮的工具调用turnexecute-记引出它的-inputid插话收下有一条-agentinputaccepted被它撤掉的调用记-toolstart-的跳过superseded)、[`tool.start` 分开 `interrupted`](../../../packages/core/test/observability-decisions.test.ts#test=中断落在一批工具中间没启动的那个记-toolstart-的跳过interrupted与-run-被停aborted分开记)、[`tool.parse` 三种原因](../../../packages/core/test/observability-decisions.test.ts#test=方言丢掉的工具调用记-toolparse-的拒绝哪种丢法哪个调用参数多长-metadata-档就记参数原文只在-content-档)、[提取的跳过](../../../packages/core/test/observability-memory.test.ts#test=提取没跑的原因逐条入账话太少-tooshort轮数没攒满-toofewturns前台这条自己写过记忆-overlaprun-之外的活动triggeredby-链回触发它的那个-run)、[整理的判断](../../../packages/core/test/observability-memory.test.ts#test=整理每一层判了什么回到-idle-后每层一个-memorydream-决定层结论链回触发它的-run)、[压缩的判断](../../../packages/core/test/observability-context.test.ts#test=压缩每判一次交一个-contextcompact-决定没阶段-没窗口跳过-没到线放行-开压改写带上压缩本来就算的那几个数)。
3. **放行不过线程。** [交接层计数](../../../packages/core/test/observability-decisions.test.ts#test=放行不过线程投影对点声明了-drop-的放行返回-null交给观测线程-0-次拒绝交-1-次):放行交 0 次、拒绝交 1 次;[端到端](../../../packages/core/test/observability-decisions.test.ts#test=一次全部放行的工具调用几道门都交了放行点声明了放行不记账本里一条-tool-决定都没有):全部放行的调用跑完,账本里没有 `tool.*` 决定。反证(实现时做过):把 `TOOL_LOOKUP.pass` 改成 `"record"`,这两条连同另外五条工具测试一起变红——循环确实交了放行,是投影挡下的。
4. **别的输出不变。** 断言给模型的工具结果文字、`AgentEvent`、hook 通知的现有测试(`loop-layers`、`input-lifecycle`、`orphan-tool-use`、`openai` 等)断言一行没改,照样通过。
5. **术语表覆盖。** [术语表覆盖决定点](../../../packages/base/test/observe-serve.test.ts#test=术语表覆盖决定点2026-11-30core-声明的每个点每个原因都念得出七种结局都有词术语表里没有-core-不声明的点)。反证(实现时做过):删掉 `tool.parse` 的 `orphan_fragment` 一词,测试变红并报出缺的是 `tool.parse.orphan_fragment`。
6. **旧账本。** [旧账本](../../../packages/base/test/observe-serve.test.ts#test=旧账本2026-11-30-之前的六种决定记录不迁移摘要读得出不计入异常页面没有它们的专门画法当通用行):六种旧记录摘要读得出、不计入异常,页面没有它们的专门分支;页面加载旧账本不抛错由第 9 条的截图核对。
7. **异常只按结局判。** `digestRun` 的异常与步骤序列只看 `ANOMALOUS_OUTCOMES` 与结局,`digest.ts` 里不出现任何点名;[摘要与异常](../../../packages/base/test/observe-serve.test.ts#test=run-摘要与异常重试工具出错工具被拦各记-seqsession-列表的合计run-列表的计数apirunsiddigest-是同一份)断言异常里只有重试与拒绝,每轮的压缩跳过不算;`tool.start` 的跳过不计入异常(拍板 2)。
8. **门禁。** `bun run typecheck`、`bun test`、`bun scripts/docs-lint.ts`、API 快照、分发门的退出码都是 0;推上去以后 CI 两个 runner 都绿。
9. **画面。** 用无头 Chrome 截图演示 run:被拦的工具行、模型行上的重试退避、压缩判断、活动列表里的提取和整理,与改之前的截图逐项对得上。

## 9. 涉及的文件

- core:新增 `observability/decision.ts`;改 `loop/observe.ts`、`loop/run-turn.ts`、`compaction/observe.ts`、`compaction/pipeline.ts`、`memory/observe.ts`、`agent.ts`(两处记忆的门)、`observability/public.ts`。
- base:`observe/digest.ts`、`observe/lexicon.ts`、`observe/page.html`(`observe/sessions.ts` 只用 `anomalyCount`,不用改)。
- 测试:`packages/core/test/` 下的 `observability-decisions`、`observability-memory`、`observability-render`(及其快照)、`observability-projection`、`observability-runtime`、`observability-context`、`loop-layers`、`invariants`、`openai`;`packages/base/test/observe-serve.test.ts`。
- 文档:[观测](../../design/observability.md) §7 的记录目录与「决定点」「记忆后台的门」两段;[观测白盒化](../proposed/2026-11-03-observation-white-box.md) §5 表头注明记录名改由本条决定。
