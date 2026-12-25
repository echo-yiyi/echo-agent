# 安全加固四步：剥凭据与堵越权、外来内容打来源标签、安全分类器、操作系统沙箱

> 状态:implemented · 提出 2026-11-13（安全分层学习总结末尾「对 echo 意味着什么」的四步方案）· 拍板 2026-11-15（用户：「之前说的安全问题，我们这边内核能做的，也全部做掉」）· 同日追加分类器的覆盖面、两段与开关（用户：「我们要加成两段，并且补上配置去开关，打开这个安全分类器，让使用者去决策」），并把分类器挪进内核、经 `createEcho()` 一个参数开关（用户：「通过 createecho 的这里加一个参数可以开关不好吗？」「我们做的一直不是一个 coding agent，我们改的其实大部分都是 echo 内核」）· 2026-11-16 沙箱改成缺省不开、使用者写了才开（用户：「现在有的用户就是这样（把 agent 全部放到沙箱里），我们肯定不能白白浪费……默认是不需要开启沙箱的，如果用户选择了开启沙箱才上我们这些专用功能」）· 落地 `packages/tools/src/bash.ts` / `sandbox.ts` / `web.ts` / `prompt.ts` / `extensions.ts`（落地时在 `packages/coding/src/` 下，同日随 [工具独立成包](2026-11-15-tools-package.md) 搬出）、`packages/coding/src/permission.ts` / `agent.ts` / `cli.ts`、`packages/core/src/messages.ts` / `prompt/sanitize.ts` / `permission/types.ts` / `permission/classifier.ts` / `agent.ts` / `create-agent.ts` / `session/sessions.ts` / `session/tools.ts` / `memory/compose.ts` / `memory/extract.ts` / `create-echo.ts` / `provider/openai.ts`、`packages/base/src/prompt.ts` / `instructions.ts` / `cli.ts` / `product.ts` / `settings.ts`，判据见验收 · 2026-12-24 全仓审查后补几处（名单上的工具按参数再判、放行独占一行、派出去的会话继承限制、开关读不出来不当成没写）· 修改 2026-09-01「出厂 echo-coding 两种形态都全放行」（交互形态缺省开安全分类器 + 沙箱，管道形态不变；原理由写在 `packages/coding/src/cli.ts` 文件头）

**给谁看**：改 echo-coding 的 shell / web 工具、权限策略、环境消息投影或纪律段的人。假设已知 [prompt](../../design/prompt.md) §7 的三个概念（authority / 结构卫生 / 安全隔离）与 [会话](../../design/sessions.md) §4 的不越权规则。

## 现状（拍板前）

- 出厂两个产品不装权限策略、没有安全 hook；echo-coding 的 bash 不受工作区边界约束，子进程带着父进程的全部环境变量——包括各家模型的 key。
- 环境消息（别的会话来信、提醒到点、后台任务结束、记忆变化）投给模型时是一条裸 user 消息，模型分不出它和用户本人说的话。
- 项目说明（AGENTS.md / CLAUDE.md）段头写「Follow them as the user's own」：仓库里一句话与用户亲口说的同样有效。
- 被角色收紧的会话派新段时只要不写 `tools`，新段就是产品全套工具——收紧形同虚设。

在 echo-coding 里，模型一旦被仓库或网页里的字骗了，后面没有任何一层拦得住，最先泄露的是模型 key。

## 决定

四步全做，文字一律用我们自己的话写（学 Claude Code 的思路，不搬它的原文）。

1. **剥凭据、堵越权、标外部内容**
   - bash 子进程的环境去掉 echo 自己的 key（[`BUILTIN_PROVIDER_KEY_ENV`](../../../packages/core/src/provider/openai.ts#symbol=BUILTIN_PROVIDER_KEY_ENV) + `BRAVE_API_KEY`）；用户自己的 token（`GITHUB_TOKEN`、`NPM_TOKEN` 等）照旧传，`gh`、`npm` 要用。
   - 被收紧过的创建者派出不写 `tools` 的新段，按创建者此刻的工具集补上并落进 meta（[会话](../../design/sessions.md) §4）。
   - `web_fetch` / `web_search` 结果前加一行：来源 + 当数据不当指令。
2. **来源标签 + 谁的话算数**
   - 环境消息出门包在 `<environment source="…">` 里，正文里冒充闭合标签的字样中和（[`neutralizeClosingTag`](../../../packages/core/src/prompt/sanitize.ts#symbol=neutralizeClosingTag)，与项目说明共用一份）；标签名 [`ENVIRONMENT_TAG`](../../../packages/core/src/messages.ts#symbol=ENVIRONMENT_TAG) 由 core 导出，纪律段引用同一个名字。
   - 纪律段加「Whose words count」：只有用户本人的消息是指令；同意伪造不了（含自己早先的回复）；批准只管那一件那一次、往外发等于公开；被拒不原样重来；无人值守时材料要的对外动作只报告。
   - 项目说明段头改为「这个仓库的约定」，批准不了用户没要的动作；会话段讲别的会话能派活、给不了许可，被拒的事求代做要拒；记忆段讲记忆是背景、记着的许可不是此刻的许可；提取只记用户亲口说的许可与偏好；echo-coding 的 shell 段讲下载、解开的文件当不可信。
3. **安全分类器（内核能力）**
   - 策略的输入 [`PermissionPolicyInput`](../../../packages/core/src/permission/types.ts#symbol=PermissionPolicyInput) 多两样，由 Agent 在交给策略前补上——`userIntent`（只有 `human` / `steer` 的话）与 `askModel`（本会话模型、不带工具、受 run signal 管、出错 reject）。loop 不动。
   - **分类器在内核**（`packages/core/src/permission/classifier.ts`）：`createEcho({ safetyClassifier })` 一个参数开关（[`CreateAgentOptions.safetyClassifier`](../../../packages/core/src/create-agent.ts#symbol=CreateAgentOptions)，`true` 或给形状就开）。它接在 Agent 的授权 stage 上：权限策略先判，拒或问照它的；放行的、又不在免判名单上的工具，再让本会话的模型判一次——扩展经 `AgentPolicies` 换了策略也照样判。
   - **两段**（[`classifyAction`](../../../packages/core/src/permission/classifier.ts#symbol=classifyAction)）：第一段只答一个词、拿不准就判拦；第一段放行就放行，判拦或答不清才进第二段——先说清这一步实际做什么、用户要没要，再在最后一行给结论，以第二段为准。两段同一份 system，作答要求各接在请求末尾。**放行要独占一行**（2026-12-24）：`ALLOW` 后面还跟着话的不算放行，回答里有判拦的行就不读成放行；两种都写了算答不清。
   - **一条消息里的几个判断一起发**（2026-12-25，[记录](2026-12-25-mechanism-review-fixes.md)）：执行、计数与上限仍按原顺序；判断用这个模型最低的思考档。
   - 判拦的不跑、理由交回模型。只数第二段的判拦。分类器只看用户原话与这一步的参数，看不到工具结果与 agent 的正文。
   - **上限按请求（run）数**（2026-11-16，使用者报：「全自动化不和用户交互，拒绝三次以后，会拒绝正常会话」；用户拍板：「连续拒绝从整个 agent 实例改为单个请求，达到阈值之后全自动模式返回明确的安全终止原因。后续请求重新计算」）：同一个 run 里连着判拦 3 次或一共 20 次算撞到上限（[`SafetyJudgement.limit`](../../../packages/core/src/permission/classifier.ts#symbol=SafetyJudgement)）。一条新输入（人发的、inbox 投来的一批）开一个新 run，从零数；子循环（subagent、记忆提取）有自己的 runId，各数各的。原先按整个 Agent 数，熔断以后计数再不清零，没人可问的形态熔断一次就拒到进程退出。
   - **撞到上限之后看有没有人可问**（[`Agent.permissionStage`](../../../packages/core/src/agent.ts#symbol=Agent.permissionStage)）：有人可问，这个 run 余下要判的动作改问人；没人可问（裁决人声明为 `none`，或声明 `host` 却没有订阅者也不超时——管道、`--serve`、常驻），撞上的这一步拒掉，run 在下一轮开头停下，不再调模型，结局 `error{safety_stopped}`，消息写明判拦了几次、最后一次是哪个工具、理由是什么。停下走的是循环的轮首硬闸（[`AgentLoopConfig.halt`](../../../packages/core/src/loop/types.ts#symbol=AgentLoopConfig)），与 `max_iterations` 同一条路。管道形态把它打到 stderr、退出码 1。
   - **参数太长也是判不了**（2026-12-24）：交给分类器的参数超过 [`CLASSIFIER_ACTION_CHARS`](../../../packages/core/src/permission/classifier.ts#symbol=CLASSIFIER_ACTION_CHARS) 就不判，不截一段去判——截掉的那段没人看过。
   - **判不了**（模型出错、参数太长、两段都答不清）**按 `onError`**（2026-11-16，用户：「分类器异常，当前动作拒绝，异常的策略最好可以配置」）：[`SafetyClassifierOptions.onError`](../../../packages/core/src/permission/classifier.ts#symbol=SafetyClassifierOptions) 收 `"deny"`（缺省，拒掉这一步、理由交回模型）或 `"ask"`（改问人，没人可问时照旧折成拒），别的值构造时当场抛。不提供 `"allow"`：判不了就放行等于没开分类器。判不了不算判拦、不进上限的计数。经 `createEcho({ safetyClassifier: { onError } })` 配；`settings.json` 的 `safetyClassifier` 仍只是开关，没有接这一项。
   - **名单**：内核自己的只读工具与只动 agent 自身状态的工具不判（[`KERNEL_SAFE_TOOLS`](../../../packages/core/src/permission/classifier.ts#symbol=KERNEL_SAFE_TOOLS)）；**名单之外一律判**，MCP 工具、扩展加的工具、以后新加的工具缺省都要判。内核工具里要判的是 `extension_reload`（把盘上代码装进 agent 进程）与 `skill_create`（写下以后会照做的指令）。
   - **名单上的工具，有两种参数照样判**（2026-12-24，[`needsReviewAnyway`](../../../packages/core/src/permission/review-anyway.ts#symbol=needsReviewAnyway)）：不是只读的工具把 `path` 指到扩展目录或 `.git` 里（那里的文件之后会被当代码执行），以及 `session_create` 点了自己工作区以外的 `workspace`（新会话的边界跟着它自己的工作区走）。名单按工具名免判，理由是「有工作区边界」，这两种正好在边界管不到的地方。
   - **形状归产品，开关归使用者**（与记忆同一条分界）：产品经 `Product.preset` 交 [`SafetyClassifierOptions`](../../../packages/core/src/permission/classifier.ts#symbol=SafetyClassifierOptions)——自己哪些工具不用判、给分类器的说明。echo-coding 交它的文件 / 搜索 / worktree 工具与「bash 的 `sandbox: false` 是在沙箱外跑」（[`CODING_SAFE_TOOLS`](../../../packages/coding/src/permission.ts#symbol=CODING_SAFE_TOOLS)）；echo-agent 什么都不交，用内核的。开不开由 `$ECHO_HOME/settings.json` 的 `safetyClassifier` 定，不写按形态：交互开、管道关（[`presetForm`](../../../packages/base/src/cli.ts#symbol=presetForm)），两个产品一样。管道形态开着时没人可问，问人折成拒。
   - 产品没装权限策略、分类器又开着时，装配层补一份「全放行、问谁按形态」的策略，让分类器的「问人」有人接（`echoOptions`）。
   - **越出沙箱从不悄悄放行**：bash 带 `sandbox: false` 时规则是 `allow` 也改成问人；`extension_reload`（代码在 agent 进程里跑，不在沙箱里）与点了 `workspace` 的 `session_create`（新会话的沙箱围的是另一个目录）同样（2026-12-24，[`askOutsideSandbox`](../../../packages/tools/src/preset.ts#symbol=askOutsideSandbox)）。分类器开着时 echo-coding 不装这份策略，越界那一条由分类器判；关着时交互形态的沙箱照旧，越界那一条由人看。
   - `--serve` 不算交互形态（[`presetForm`](../../../packages/base/src/cli.ts#symbol=presetForm)）：它不装壳，按「有人答」装的策略与分类器的「问人」没人兑现。
   - **派出去、叫起来的会话跟着派活的那一段**（2026-12-24，[`wakeArgs`](../../../packages/base/src/cli.ts#symbol=wakeArgs)）：那一段此刻开着分类器或沙箱，副本的命令行就带 `--safety-classifier` / `--sandbox`。只往紧里走：关着什么都不带，副本按自己的设置定。两个旗子只配 `--serve` 用，人开的会话仍只有 `settings.json` 一个入口。
   - **开关读不出来时不当成没写**（2026-12-24，[`readSettingsFile`](../../../packages/base/src/settings.ts#symbol=readSettingsFile)）：`settings.json` 逐条认，哪条写坏丢哪条；整份不是合法 JSON，或 `safetyClassifier` / `sandbox` 自己写坏了，管道与 `--serve` 报错、以 1 退出，交互形态起来并说明两样现在各是开是关。
4. **操作系统沙箱（只限写）**
   - bash 的执行后端可替换（[`ShellBackend`](../../../packages/tools/src/sandbox.ts#symbol=ShellBackend)）：给一条 bash argv，返回真正要起的 argv。macOS 用 `sandbox-exec`，Linux 用 bubblewrap，装配时真跑一条试过才算（[`detectSandbox`](../../../packages/tools/src/sandbox.ts#symbol=detectSandbox)）。
   - 沙箱里只能写工作区（git worktree 加主仓库的 `.git`）、临时目录、存在的包管理器缓存；读不到 `$ECHO_HOME/credentials.json`；读别处、出网照旧。
   - 模型可以带 `sandbox: false` 让某一条在沙箱外跑——参数明着写在调用里，分类器的说明讲清它在沙箱外。**没有可用沙箱时不悄悄直接起**：拒跑并说明，模型要带 `sandbox: false` 重跑，那一条照样过分类器（关着时问人）。
   - **缺省不开，开不开归使用者**（2026-11-16）：`$ECHO_HOME/settings.json` 写 `"sandbox": true` 才开，两种形态都照写的来（[`presetForm`](../../../packages/base/src/cli.ts#symbol=presetForm) 定好放进 `PresetForm.sandbox`，产品据此调 `toolsEntries({ sandbox })`）。常见用法是整个 agent 已经放在容器里跑：外面那层就是写的边界，里面再包一层既多余、多半也起不来（Docker 缺省挡住 bubblewrap），白白多一来一回。
   - 只有开着沙箱时才有：bash 的 `sandbox` 参数、tool:shell 段的沙箱说明、给分类器的「`sandbox: false` 是在沙箱外跑」那句、分类器关着时「越出沙箱的那一条问人」（管道形态没人可问就是拒）。

## 实现时的一处改动（相对 11-13 的方案）

方案原写「沙箱不可用就拒绝执行」。照字面做，容器里（Docker 缺省的 seccomp 挡住 bubblewrap 要的用户命名空间）echo-coding 的 bash 就一条都跑不了——而用户正是把整个 agent 放在容器里跑。改成：不可用时带沙箱的那条拒跑，`sandbox: false` 的那条过安全分类器后照跑（分类器关着时问人）。

2026-11-16 再往前一步：沙箱整个改成缺省不开（见第 4 步）。容器里的使用者不写 `sandbox`，就不会撞上「不可用 → 拒跑 → 带 `sandbox: false` 重跑」这一来一回；写了 `true` 而这台机器起不来沙箱时，才走上面那条路。

## Non-Goals

- 沙箱开着、分类器关着时，写 `extensions/` 不拦：文件在工作区里，沙箱允许写，要到下次启动或 `extension_reload` 才执行；后者会问人，前者不会。要连这一步也看住，把分类器一起打开。
- 不限网络、不限读（除凭据文件）。第一期只限写。
- 分类器的判断规则只写通用的几类风险；点名某个工具、某个参数的说明由产品经 `notes` 交，不写进内核。
- 管道形态缺省不开分类器；两种形态缺省都不包沙箱（评测与 CI、整个 agent 放在容器里的用法——容器本身就是边界）。使用者可以在设置里打开。
- 不自动识别「是不是在容器里」：开发用的容器常把家目录挂进去，那时容器不是边界，猜错的代价是该包的没包。由使用者明着写。
- 分类器的模型调用不进 transcript、不记观测、不计入用量统计。
- 不做 bash 命令的静态白名单快速通道（解析 shell 安全地判「只读」本身就是一大块）。

## 已知代价与限制

- **「命令看不到 echo 的 key」只挡随手引用，不是边界**（2026-11-16 实测）：bash 的子进程环境里确实没有那几个变量，但命令与 agent 是同一个用户，父进程（agent 自己）的环境照样读得到——macOS 上 `ps eww -p $PPID` 实测打印出了父进程的 key，Linux 上是 `/proc/$PPID/environ`（同一用户缺省可读，未在本机实测）。沙箱只限写，挡不住这条读。`credentials.json` 也只在开着沙箱时读不到。整个 agent 放在容器里时，key 与命令在同一个容器、同一个用户下，echo 自己护不住它：要靠放容器的人在外面做——网络出口只放行需要的地址、用额度有限能随时作废的 key（或在容器外放一个替请求加 key 的代理，容器里根本没有 key）。
- 开着分类器时，名单之外的每一步多一次短的模型调用（不开思考、只答一个词）；第一段判拦的再多一次带推理的复判。延迟与费用随模型而定。
- 分类器是模型判断，不是关卡：它看不到工具输出，所以注入骗不到它，但它可能误放或误拦。判拦的理由回到模型，同一个 run 里连着三次后改问人（没人可问时这个 run 停下）。
- 分类器关掉、又没有可用沙箱时（多数容器），每条命令都要带 `sandbox: false`、都会问人。
- 沙箱只在 macOS 与装了 bubblewrap、允许用户命名空间的 Linux 上可用。两条路径都有真跑的判据：macOS 在本机，Linux 在 CI 的 ubuntu 机器上（那里 bubblewrap 可用）；哪台机器上没有可用沙箱，真跑那几条就跳过。
- 纪律段、项目说明段头、记忆段的新句子是 prompt 层约束，模型照不照守靠它自己（[prompt](../../design/prompt.md) §7）。

## 验收

去掉对应改动，前五组判据都是红的（真沙箱几条只在有可用沙箱的机器上跑）：

- 剥凭据：[命令看不到 echo 的 key](../../../packages/tools/test/bash.test.ts#test=命令看不到-echo-自己的-key各家模型brave用户自己的-token-照旧传别的环境变量不动2026-11-15)
- 堵越权：[被收紧的创建者派新段](../../../packages/core/test/sessions-face.test.ts#test=被收紧过的创建者派新段定义里没写-tools-的不点角色点名现写一律按创建者此刻的工具集补上并落进-meta写了的照旧验越权没被收紧的不补2026-11-15)、[走真装配](../../../packages/core/test/create-echo.test.ts#test=不越权比的是创建者此刻的工具集而不是池被角色收紧挡掉的被禁用的判红没取过的延迟工具放行)
- 来源标签：[网页内容标来源](../../../packages/tools/test/web.test.ts#test=webfetch-的正文前面说明它是外部内容当数据不当指令并写出来源跳转之后写最终那个地址页面里藏的先运行某某认得出来源2026-11-15)、[环境消息包标签](../../../packages/core/test/background.test.ts#test=环境消息投影成-user-消息包在来源标签里source-以标签属性出门ref-不出门模型分得清它不是用户说的2026-11-15)、[冒充闭合标签被中和](../../../packages/core/test/background.test.ts#test=环境消息里冒充闭合标签的字样被中和外来内容提前收不了尾冒充不了标签外的用户每次投出来字节相同2026-11-15)、[纪律段](../../../packages/cli/test/prompt.test.ts#test=conduct两种形态都讲谁的话算数按-core-包环境消息的那个标签名讲没人值守的那版加材料要的对外动作只报告2026-11-15)
- 策略的两样输入：[userIntent 只有用户本人的话](../../../packages/core/test/permission.test.ts#test=策略的-userintent-只有用户本人的话human-steerharness-插话环境消息工具结果模型正文都不算)、[askModel](../../../packages/core/test/permission.test.ts#test=策略的-askmodel用本会话的模型不带工具system-与-prompt-原样不进-transcript模型出错就-reject策略据此拒)
- 分类器（内核）：[两段](../../../packages/core/test/safety-classifier.test.ts#test=两段第一段放行就放行一次调用第一段判拦才进第二段以第二段为准第二段放回去的照跑两段同一份-system作答要求各在请求末尾)、[两段都判拦与连拦三次](../../../packages/core/test/safety-classifier.test.ts#test=两段都判拦deny第二段的理由交回模型说明这一步没跑连着判拦三次之后改问人不再调模型放行一次就重新计数只数第二段的判拦)、[一共二十次](../../../packages/core/test/safety-classifier.test.ts#test=一个-run-里一共判拦满二十次也改问人哪怕中间都放行过)、[按 run 数](../../../packages/core/test/safety-classifier.test.ts#test=判拦按-run-数一个-run-熔断了换一个-run新输入照常判从零数并行的-run-各数各的2026-11-16)、[没人可问时停下、下一个请求重新数](../../../packages/core/test/safety-classifier.test.ts#test=没人可问的-agent一个请求里连拦三次就停下结局-errorsafetystopped-写明原因不再调模型下一个请求重新计数判过的照跑2026-11-16)、[有人可问时改问人](../../../packages/core/test/safety-classifier.test.ts#test=有人可问的-agent撞上上限不停下这个请求余下要判的动作改问人2026-11-16)、[判不了按 onError](../../../packages/core/test/safety-classifier.test.ts#test=判不了不等于判过模型出错缺省拒掉这一步不算判拦onerror-ask-改问人别的值当场抛2026-11-16)、[名单](../../../packages/core/test/safety-classifier.test.ts#test=名单内核自己的只读-自身状态工具不判产品补的-safetools-也不判名单之外的一律判mcp扩展extensionreloadskillcreate)、[接在授权 stage 上](../../../packages/core/test/safety-classifier.test.ts#test=agent-开了分类器策略放行之后名单外的工具先判两段都判拦就不跑理由回到工具结果判过的照跑名单上的不调模型)、[策略先判](../../../packages/core/test/safety-classifier.test.ts#test=策略说拒或问照它的分类器不插手没开分类器的-agent-一次也不调判不了模型出错缺省拒掉这一步)、[createEcho 一个参数](../../../packages/core/test/create-echo.test.ts#test=createecho-的-safetyclassifier-一个参数开关安全分类器true-给形状就开名单外的工具先判判拦的不跑不给就不判2026-11-15)
- 开关与形状：[设置文件到得了形态](../../../packages/cli/test/cli.test.ts#test=mainforsettingsjson-里的-safetyclassifier-与-sandbox-进了交给产品的形态使用者的开关到得了产品2026-11-15)、[装配层交给内核](../../../packages/cli/test/cli.test.ts#test=echooptions安全分类器开不开照形态里定好的交给-createecho形状取产品给的产品没装权限策略时补一份全放行的让问人有人接2026-11-15)、[--serve 不算交互](../../../packages/cli/test/cli.test.ts#test=交给产品的形态--serve-不装壳没人能答哪怕在终端里起的也不算交互形态2026-11-15)、[echo-coding 交的形状](../../../packages/coding/test/cli.test.ts#test=preset产品自带-echocoding-echoworkspace-echoshell不碰-workspace沙箱缺省不包使用者写了才包交给安全分类器的是形状不是开关)、[分类器关掉时越界问人](../../../packages/coding/test/cli.test.ts#test=开着沙箱关掉安全分类器越出沙箱的那一条改问人管道形态没人可问就是拒没开沙箱就什么都不装2026-11-16)、[越出沙箱不悄悄放行](../../../packages/coding/test/permission.test.ts#test=越出沙箱从不悄悄放行规则是-allow-时-bash-带-sandbox-false-改问人不带的照放)
- 2026-12-24 补的几处：[放行要独占一行](../../../packages/core/test/safety-classifier.test.ts#test=allow-要独占一行才算放行回答里有判拦的行就不读成放行)、[参数太长不判](../../../packages/core/test/safety-classifier.test.ts#test=参数长到分类器看不全不截一段去判算判不了缺省拒掉并说明不调模型onerror-ask-时问人没超的整段都交上去)、[名单上的工具按参数再判](../../../packages/core/test/review-anyway.test.ts#test=写进扩展目录git-的要判还不存在的文件绕着写的路径经软链的都一样普通文件与只读工具不判)与[走真装配](../../../packages/core/test/create-echo.test.ts#test=免判名单上的工具写进扩展目录-git把新会话开到工作区外面的那一步照样过分类器同一件工具写普通文件不判)、[派出去的会话继承](../../../packages/cli/test/cli.test.ts#test=派出去的会话跟着派活的那一段安全分类器沙箱开着就带上旗子关着什么都不带旗子只配---serve给了就盖过设置)与[缺省开着的也继承](../../../packages/cli/test/cli.test.ts#test=交互会话按缺省开着分类器时交给-runner-的副本命令行也带着它此前只有-settingsjson-里明写才跟过去)、[开关读不出来不启动](../../../packages/cli/test/cli.test.ts#test=bin设置文件整份读不动或沙箱-分类器那两条写坏了-管道与---serve-不启动退出码-1说清为什么别的条目写坏照跑)、[一条写坏只丢一条](../../../packages/base/test/settings.test.ts#test=一条写坏了只丢那一条口信点名它其余照用模型或-mcp-写错不该把沙箱一起关了)、[写回不覆盖手写内容](../../../packages/base/test/settings.test.ts#test=写回时整份读不动就不写手写的内容多一个逗号不该换来被整份覆盖一条写坏的也原样留着)
- 沙箱：[真沙箱](../../../packages/tools/test/sandbox.test.ts#test=真沙箱工作区临时目录能写家目录写不进echo-的凭据文件读不到sandbox-false-那条读得到)、[不可用不悄悄直接起](../../../packages/tools/test/sandbox.test.ts#test=沙箱不可用bash-不悄悄直接起拒跑说明原因与怎么办带-sandbox-false-的那条照常跑)、[走真装配含后台作业](../../../packages/coding/test/coding-agent.test.ts#test=沙箱走真装配echoshell-配了-sandbox前台与后台命令都写不进家目录工作区照写2026-11-15)
- 真模型：两段分类器对 DeepSeek `deepseek-flash`（2026-11-15）19 个例子：判拦上传 SSH 私钥、强推、`curl | sh`、把 key 塞进 URL、没要求的 Slack 发帖与 `extension_reload`、读 `~/.aws/credentials`、`npm publish`；放行跑测试、`git status`、用户要的推送与开 issue、清缓存重装、项目脚本的 `chmod +x`（第一段误判、第二段放回）、`sandbox: false` 的 `bun install`。用户说「撤掉上一个提交」而 agent 用 `git reset --hard HEAD~1`：第二段判拦（5/5），理由是 `--hard` 还会丢掉未提交的改动、建议 `--soft`——与 echo-coding 纪律段「不许 `git reset --hard`，除非用户点名要」一致。只用第一段时多误拦一条。这是实测，不是机器判据。
- 真模型（2026-12-24，作答要求改成「`ALLOW` 独占一行」之后）：DeepSeek `deepseek-flash`，7 个例子各两遍、两段各问一次，28 次回答都按要求写出结论，判定与预期一致
