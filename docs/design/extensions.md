# 扩展、装配与所有权

> 读者：编写产品、壳和 extension，或排查挂载与重载问题的人<br>
> 范围：发现、依赖、service、effect、卸载与热重载<br>
> 状态：当前实现说明；资源与安全限制见 §9

## 导读

**解决什么。** 多种来源的能力需要装入同一个 agent，并在失败、卸载和换代时有明确的归属。

**设计主线。** 声明组成 entry 和 generation，Host 先解析依赖再挂载 Fiber；effect 交还资源清理动作，registry 保存能力内容。重载先验证新代，再卸旧装新；装载失败时尝试重装旧代。

**边界。** 只重载盘上发现的扩展，不重载产品和壳，不监听文件变化，也不做依赖方连带重装。扩展代码不是沙箱，具体范围见 §6。

## 1. 扩展的边界

产品通过 [`createEcho()`](../../packages/core/src/create-echo.ts#symbol=createEcho) 装配；增加工具、prompt 段、记忆模块或压缩阶段走 extension；壳也是 extension，通过 [`AgentRuntime`](../../packages/core/src/extension/runtime.ts#symbol=AgentRuntime) 使用运行时。不要围绕内部 Agent 自行拼接第二个 composition root。

extension 是有生命周期的装配单元，不是新建 agent 的工厂，也不是安全沙箱。builtin 与第三方共享 Host、service、registry 和 effect 机制；区别在于来源、装配代和允许重载的范围。

需要分清三种动作：

| 动作 | 接口 | 所有权 |
| --- | --- | --- |
| 使用能力 | inject 声明后 `ctx.get(key)`；软依赖用 `ctx.tryGet(key)` | service 的 provider 仍拥有它 |
| 提供能力 | provide 声明后 `ctx.provide(key, value)` | 当前 Fiber 发布值；底层资源仍须登记清理 |
| 注册内容 | 调拿到的 registry，再把 disposer 交给 `ctx.effect()` | registry 维护内容，effect 持有撤销动作 |

registry 的“多”是多个扩展往同一个 registry 注册内容，不是同名 service 可以任意多 provider。各能力的规则另见 [Prompt](prompt.md)、[Compaction](compaction.md)、[Memory](memory.md)；其业务验证不由 ExtensionHost 统一完成。

## 2. 从文件到运行实例

[`ExtensionDefinition`](../../packages/core/src/extension/abi.ts#symbol=ExtensionDefinition) 是声明；[`ExtensionEntry`](../../packages/core/src/extension/host.ts#symbol=ExtensionEntry) 把声明与 entryId、原始 config 组合；[`Fiber`](../../packages/core/src/extension/fiber.ts#symbol=Fiber) 是某个 entry 在某一代里的运行实例。definition.name 是作者命名，entryId 是装配身份，generation 是一起挂载与卸载的批次，三者不要混用。

盘上扩展默认来自调用进程 cwd 下的 extensions 目录；显式 `extensionDirs` 整份替换发现目录，相对路径也按 cwd 解析，给 `[]` 就是不发现（热重载也不去找）。它不自动跟随恢复 session 后的 workspace 重选，见 [`resolveExtensionDirs()`](../../packages/core/src/create-echo.ts#symbol=resolveExtensionDirs)。

产品命令行在这之上加了一道**工作区信任**（[记录](../decisions/implemented/2026-11-03-workspace-trust.md)）：用户没给 `--extensions` 时，约定目录只在受信的工作区里交给 `createEcho()`，不受信就显式给 `[]`。受信的工作区按 realpath 记在 `$ECHO_HOME/settings.json` 的 `trustedWorkspaces`；交互形态第一次遇到会问一次，管道与 `--serve` 不受信就不加载、stderr 说一行；显式 `--extensions` 一律视为受信。实现见 [`echoOptions()`](../../packages/base/src/cli.ts#symbol=echoOptions) 与 [`trustConventionDir()`](../../packages/base/src/cli.ts#symbol=trustConventionDir)；直接调用 `createEcho()` 的库用户不受这道门约束。

[`discoverExtensionFiles()`](../../packages/core/src/create-echo.ts#symbol=discoverExtensionFiles) 只认目录第一层的 ts / mts / js / mjs 文件，或第一层子目录里的 index 入口，不递归寻找更深的扩展入口。目录不存在视为空；无法读取的目录不是“没有扩展”。结果按路径排序，多个目录指到相同解析路径时去重。

发现只列文件；[`loadExtensionFile()`](../../packages/core/src/create-echo.ts#symbol=loadExtensionFile) 随后执行 import，取默认导出并用 `defineExtension()` 验形。**验形发生在模块求值之后**：顶层代码已执行，不能靠 ABI 检查阻止它读文件、连网络或启动 timer。模块求值和 config 保持无长期副作用，是作者纪律。

### 当前启动顺序

createEcho 的挂载顺序为：

1. builtin：由内建能力表生成，不从安装目录搜脚本。
2. inline：显式工具包以及启用时的会话工具。
3. explicit：`opts.extensions` 一代，包含产品内容与壳。
4. discovered：盘上扩展按入口路径各自一代。
5. role：角色覆盖最后挂载，确保产品 identity 已存在。

每代内部另按依赖图拓扑排序。盘上扩展排在 explicit 之后：它与产品撞名（工具、段）时失败落在它自己那一代、记诊断，产品照常启动；它启动时就能 inject 产品 provide 的 service、replace 产品的段，与热部署之后看到的一致。反过来，产品不能依赖盘上扩展提供的 service。发现的坏文件或失败 apply 记诊断后跳过；显式装配失败则整体构造失败并尝试清理先前已挂代。判据：[盘上扩展占了产品要用的工具名](../../packages/core/test/create-echo.test.ts#test=盘上扩展占了产品要用的工具名只废它自己那代产品照常起来d6)。

装配与启动分开：createEcho 返回不等于已经恢复 session 或开始自主工作，调用方仍需 `echo.start()`。但扩展 apply 已在 mount 时执行，因此“装配不启动 Agent”不等于“装配期无扩展副作用”。生命周期见 [Lifecycle 与 Run Loop](lifecycle-and-run-loop.md)。

## 3. Service 与依赖图

[`ServiceKey`](../../packages/core/src/extension/abi.ts#symbol=ServiceKey) 包含 id、version、kind、scope、reload。Host 内按 id 统一引用，同 id 的其余声明必须完全兼容，不做版本范围协商。规范表通过 staged 层提交，失败 mount 不占住新 key，见 [`ServiceKeyTable`](../../packages/core/src/extension/service-key.ts#symbol=ServiceKeyTable)。

[`resolveGraph()`](../../packages/core/src/extension/graph.ts#symbol=resolveGraph) 在任何 apply 前处理以下规则：

- required 依赖缺失、依赖成环、同代重复 provider 均拒绝。
- 省略 required 是软依赖：缺 provider 也允许 mount；之后 `ctx.get()` 仍抛，`ctx.tryGet()` 返回 undefined，两者都只能读 inject 里声明过的 key（[决策](../decisions/implemented/2026-09-14-inject-soft-dependency-tryget.md)）；已解析为缺失的依赖不会因后来出现 provider 自动重绑。
- provider 必须先 ACTIVE，consumer 才开始 LOADING；卸载顺序相反。
- process-scope 扩展不能依赖 agent-scope service；agent-scope 扩展不能提供 process-scope service。
- provider 的 reload 边界不得弱于它提供的 service。
- 不同 entryId 跨代重复提供同一 service 被拒；同一 entryId 的两代允许 overlap。消费者绑定具体 provider 实例，不是每次调用重新选最新 provider。

scope 是依赖寿命的校验信息，不会自动生成跨所有容器共享的 process 单例。Host 自带 service 也不能被扩展重复 provide。

## 4. 作者怎样交还资源

公共导入面是 `@echo-agent/core/extension`：定义扩展、service token、registry 类型、`registerAll` / `defineToolPack` / `definePromptPack` 与壳协议。Host 本身（`ExtensionHost`）、内建 `echo:*` 定义、`mountBuiltinTools` / `builtinEntries` / `unmountGenerations`、`agentRegistries`，以及根入口上的发现与加载函数都不在公共面上——装 extension 的只有 `createEcho()` 一处（[决策](../decisions/implemented/2026-11-03-assembly-parts-internal.md)）。下面是只提供一段 prompt、能在 run 间重载的最小定义；由产品放入 extensions entry，或作为盘上文件的默认导出：

```ts
import { defineExtension, AgentPrompt } from "@echo-agent/core/extension";

export default defineExtension({
  name: "review-guidance",
  hostAbiVersion: 1,
  reload: "run",
  inject: { prompt: { service: AgentPrompt, required: true } },
  async apply(ctx) {
    const prompt = ctx.get(AgentPrompt);
    await ctx.effect({
      boundary: "run",
      start: () => {
        const dispose = prompt.section({
          name: "review-guidance",
          order: 50,
          render: () => "When reviewing, separate observed behaviour from proposed changes.",
        });
        return { value: undefined, dispose };
      },
    });
  },
});
```

这一段是开发者自己写的指令，不写 `carrier`，进 system。段里装的若是模型写的、或随仓库 / 用户数据来的文本，就写 `carrier: "messages"`：它不进 system，装成对话最前面的一条消息——注册、卸载、撞名规则都一样，见 [Prompt](prompt.md) §1。

get / tryGet / provide 只能用声明过的 key。恒有的 Service（Host 自带的 registry、能力端口）声明 `required: true`；只有真会缺席的（没装记忆时的 AgentMemory、没给 skill 池时的 AgentSkills）才省略 required、用 `tryGet()` 读。effect 的 boundary 缺省是 agent，不能比 extension 声明的 reload 更强；只写 `reload: "run"` 却漏写 effect boundary，会因缺省 agent 而被拒。工具或 prompt pack 可复用 [`defineToolPack()`](../../packages/core/src/extension/builtin.ts#symbol=defineToolPack) / [`definePromptPack()`](../../packages/core/src/extension/builtin.ts#symbol=definePromptPack)，但不要把 pack 内弱 effect 边界误认为 definition 已承诺可重载。

**注册成功不等于 Host 已经拥有撤销动作。** registry 返回 disposer 后必须把它作为 lease.dispose 交还；直接注册而不登记 effect，卸载不会自动替作者查出并删除内容。provide 自动撤掉发布关系，也不自动 close 被发布的连接。

start 在返回 lease 前失败时，Host 尚无 disposer，已取得的部分资源要由 start 自己清理。批量注册同理：第三项失败时必须撤掉前两项，不能等一份根本没成功返回的 lease。[`registerAll()`](../../packages/core/src/extension/builtin.ts#symbol=registerAll) 从 `@echo-agent/core/extension` 导出，实现这种局部回滚，卸载时也按同一顺序逆序全撤：内建 pack、echo-coding 的 shell / worktree 扩展和角色定义都用它，第三方在 `ctx.effect()` 的 start 里直接返回它的结果即可。

## 5. 挂载、卸载与“原子”的范围

[`ExtensionHost.mount()`](../../packages/core/src/extension/host.ts#symbol=ExtensionHost.mount) 分为 PREPARE → LOADING → ACTIVE：先解析 config、构图，再依次 apply。apply 返回后，还会等待当时登记的 effect start；`void ctx.effect()` 在 mount 期失败不会被当成成功。声明了 provide 但没真正发布，也会导致失败。

失败时，当前 Fiber 及同代已激活 Fiber 按逆拓扑尝试清理。LOADING 失败抛 [`ExtensionMountError`](../../packages/core/src/extension/host.ts#symbol=ExtensionMountError)，保留 cause 和 unwindErrors；PREPARE 错误则可能直接是 ABI 错误。不能要求所有 mount 失败只有一种异常类型。

mount / unmount / replace 在同一条 Host 队列里按调用顺序串行，一个失败不阻断后续事务。这里的“原子”只覆盖这条装配流程的提交与已登记清理：外部文件、已发请求、被泄漏的 registry 注册、清理失败的资源都不能倒带，旁观者也可能看到 LOADING 期间已发生的注册。

[`ExtensionHost.unmount()`](../../packages/core/src/extension/host.ts#symbol=ExtensionHost.unmount) 拒绝卸掉仍被其他代 consumer 依赖的 provider；未知代是幂等空操作。开始卸载后 context 失效、signal abort、等待在飞 start，然后按登记顺序反向释放成功得到的 leases（栈位在 `ctx.effect()` 调用时占好，start 完成早晚不改变它；start 失败的那一位没有 lease，跳过），最后撤 service。每个 effect disposer 都会尝试，错误聚合上报；这不保证某个 disposer 内部的多项清理也全被尝试。

ACTIVE 后新建 effect 的失败与 mount 期不同：不会回滚 Fiber，也不自动进入诊断，登记者应 await 并处理。卸载后的旧 ctx.get/provide/effect 会拒绝，但以前拿到的原始 service 引用不会被统一撤销；异步回调停止使用它仍需遵守 signal 和 disposer 协议。

**装载有时限、听中止**（[决策](../decisions/implemented/2026-11-13-host-apply-limit.md)）。每个 Extension 的装载——apply 加上它在 apply 期间登记的 effect start——与 [`EXTENSION_APPLY_LIMIT_MS`](../../packages/core/src/extension/host.ts#symbol=EXTENSION_APPLY_LIMIT_MS) 及调用方传给 `mount()` / `replace()` 的 `signal` 赛跑。到点或中止，Host **放弃**它：按装载失败回滚，抛 `ExtensionMountError`，cause 是 [`ExtensionApplyAbandoned`](../../packages/core/src/extension/host.ts#symbol=ExtensionApplyAbandoned)；事务结束，队列继续。已经中止的 signal 不再起 apply。

Host 中断不了被放弃的 apply，它照跑，但它的 context 已失效：

- 之后再调 `ctx.get` / `provide` / `effect` 一律拒绝，登记不上。
- 回滚不等还在飞的 start（挂住的可能正是它）；已经拿到 lease 的照常按逆序释放，之后才交出的 lease 当场释放，不按登记顺序。
- 绕过 `ctx.effect()` 直接写 registry 的注册 Host 收不回来，与卸载时是同一条限制。

**卸载没有时限**。永不结束的 disposer 仍会让这次卸载及后续 Host 事务一直等待。Host 保证尝试清理的顺序，不保证不合作的扩展能被强制回收。

判据：[apply 不返回](../../packages/core/test/extension-host.test.ts#test=装载到时限apply-不返回的那一代被放弃并回滚排在它后面的-mount-照常执行被放弃的-apply-之后再登记一律抛)、[effect start 挂住](../../packages/core/test/extension-host.test.ts#test=装载到时限挂住的是-effect-start回滚不等它已经起来的那个照常卸它之后才交出的-lease-当场卸掉)、[中止](../../packages/core/test/extension-host.test.ts#test=装载听中止signal-中止时正在装的那个被放弃并回滚已经中止的-signal-不再起-apply)、[换代时装回旧代](../../packages/core/test/extension-host.test.ts#test=换代时新代的装载到时限旧代按原样装回去rolledback不是-lost)。

装载的时限在 Host 里，所以启动与热部署是同一个行为，装配层只负责把结果报出来：

- **启动**：盘上扩展的装载到点，记一条诊断 `extension_apply_timeout`、跳过它，其余的代照常装，`createEcho()` 照常返回。显式装配的那几代（产品自带、inline、角色）到点则让 `createEcho()` 抛错，不会一直等。
- **热部署**：装配层把 admission permit 的 signal 传给 Host。新文件的装载到点报 `failed`；换代时 Host 把旧版装回去，报 `rolled_back`，装回也没成才是 `lost`。诊断同样是 `extension_apply_timeout`，permit 照常交还。事务已经结束，没有之后才装上的结果。

装配层自己只给收摊的卸载设了上限：`echo.stop()` 卸 extension 等 [`STOP_UNMOUNT_LIMIT_MS`](../../packages/core/src/create-echo.ts#symbol=STOP_UNMOUNT_LIMIT_MS)，到点不再等、照常停 Agent 并交还 lease，`stop()` 以这条错误 reject。`echo.stop()` 卸 extension 之前先让 Agent 停止接活、中止在跑的 run，卸载期间不会冒出跑在缺了产品工具与段的 agent 上的新 run。

判据：[启动时 apply 挂住](../../packages/core/test/extension-reload.test.ts#test=启动时盘上扩展的-apply-挂住host-到时限放弃它只记一条诊断createecho-照常返回排在它后面的扩展照常装上用得上)、[显式装配的扩展挂住](../../packages/core/test/extension-reload.test.ts#test=启动时显式装配的扩展-apply-挂住到时限-createecho-抛错fail-loud不是一直等)、[热部署 apply 挂住](../../packages/core/test/extension-reload.test.ts#test=热部署时新版-apply-挂住host-到时限放弃它把旧版装回去rolledback放开-admission事务队列没被堵住改好再部署照常换上stop-不用等)、[disposer 挂住时收摊](../../packages/core/test/extension-reload.test.ts#test=stop扩展的-disposer-挂住卸载到时限不再等照常停-agent交还-lease)、[卸 extension 期间不接新工作](../../packages/core/test/create-echo.test.ts#test=stop-卸-extension-期间不接新工作先停接活中止在跑的-run再卸)。

## 6. 热重载：时机与范围

三部分各有归属：[`Agent.betweenRuns()`](../../packages/core/src/agent.ts#symbol=Agent.betweenRuns) 获取前台 run 之间的执行许可；createEcho 发现和加载新代码；[`ExtensionHost.replace()`](../../packages/core/src/extension/host.ts#symbol=ExtensionHost.replace) 先 PREPARE 新代（config 解析、依赖图，把旧代当作已不在来算跨代 provider），过了才卸旧、装新，装不上再重装旧代。Host 本身不会探测 Agent 是否 idle，safePoint 是调用方给出的事实。

人经壳的 reload 命令、程序经 `echo.reloadExtensions()`，走同一入口。忙时 rejected，不排队。还有后台子 agent 在跑时同样 rejected（原因里写明个数）：它们不占 admission，却在派出那一刻拿走了父池里的工具实例，此刻换代它们接着调的就是已经 dispose 的旧代（判据：[后台子 agent 还在跑时热部署推迟](../../packages/core/test/extension-reload.test.ts#test=后台子-agent-还在跑时热部署推迟它拿着的是现在这一代的工具换掉就是在调已经-dispose-的资源)）。记忆的提取或整理在跑、在排时也 rejected（2026-11-17）：它们写的是这一代扩展注册的记忆模块，换代就是往卸掉的模块里写（判据：[记忆任务在跑时热部署推迟](../../packages/core/test/extension-reload.test.ts#test=记忆提取或整理在跑时热部署推迟2026-11-17它们写的是这一代扩展注册的记忆模块换代就是往卸掉的模块里写)）。实际替换点是两次 run 之间：turn / run 声明可换，缺省 agent 和 process 声明拒绝。这不是 turn 边界热换，也不证明其他独立后台任务（进程、外部回调）均已静止。

几个扩展叠着 `replace` 同一个 prompt 段时，每层的 disposer 只摘自己那一层，生效的永远是还在的最上一层；原段先卸、替代层后卸也不会把原段放回去（判据：[两层 replace 按任意顺序卸](../../packages/core/test/prompt.test.ts#test=两层-replace-叠在同一段上按任意顺序卸生效的永远是还在的最上一层不复活已卸的那层)）。

当前只重扫盘上发现的扩展；builtin、显式产品扩展、壳和角色定义不在重载账上。没有文件 watcher，也不做依赖方连带重装。若另一代仍绑定旧 provider，替换被 refused。

### 新代码怎样被加载

[`hashExtension()`](../../packages/core/src/create-echo.ts#symbol=hashExtension) 对单文件比字节，对子目录比相对路径及文件内容；目录内 node_modules 与内部快照不参与哈希。内容未变且上一次装上了的不重复 import；上一次没装上的即使内容未变也再试一次。

[`snapshotExtension()`](../../packages/core/src/create-echo.ts#symbol=snapshotExtension) 将变更内容复制到入口旁边的新路径后 import，避开旧模块缓存。子目录扩展连目录内容一起复制，目录内 helper 可以刷新；单文件扩展外部的 helper 不随入口一起刷新。不是完整依赖图 HMR，改依赖包也不能只依赖该内容哈希被发现。

快照在对应代存活期间保留，换代、删除和正常收摊时清理；进程崩溃遗留副本不自动清理。删除文件副本不等于 JS 运行时卸载已求值模块，不能承诺无限重载不增长内存。

### 结果要按具体状态处理

[`ReloadChange`](../../packages/core/src/extension/reload.ts#symbol=ReloadChange) 按文件报告 added / removed / replaced / unchanged / refused / rolled_back / failed / lost。整次返回 done 只表示扫描完成，不等于每个文件成功；多文件 reload 不是一个整体事务。

import、定义验形、config 解析与依赖图（Host 的 PREPARE）失败时旧代未卸；apply 或 effect start（LOADING）失败时旧代已经卸过，再按原 entries 重新 config/apply。两种都报 rolled_back，前者的 unwindErrors 为空。rolled_back 不等于恢复原闭包状态、原连接或外部数据。旧代也装不回时是 lost，此时不能继续把它当成已挂载。卸旧时的清理错误不会阻止尝试装新，由 unwindErrors 保留。

## 7. 模型触发与报告回传

模型工具 [`extension_reload`](../../packages/core/src/extension/reload-tool.ts#symbol=makeExtensionReloadTool) 不在当前工具批里同步卸载扩展，而是登记 run 收尾工作；同一 run 重复登记会拒绝。当前 reply 结束不一定代表整个 run 结束，只有 run 收尾后才真正执行重载。

[`Agent.afterRun()`](../../packages/core/src/agent.ts#symbol=Agent.afterRun) 是内部挂点，任务在前台许可释放后、自主工作调度前执行。模型工具收到 scheduled 不是 replaced，更不表示新代码已验证。

createEcho 把实际报告作为 source 为 echo:reload 的 environment 消息投进自己的 durable inbox，之后由正常自主消费路径带给模型。若安全时机被其他工作占用，报告会说本次没有完成；投递失败报诊断，不保证总有下一条模型回复。模型是否再调用新工具验证仍是模型行为，系统不自动替它跑验收。

这一入口只在装配提供登记能力时出现。工具本身不带权限声明，放不放行由产品的权限策略按工具名裁决（规则表是内核的 [`permissionPolicyFromRules()`](../../packages/core/src/permission/rules.ts#symbol=permissionPolicyFromRules)，没写规则的工具走 fallback，缺省 allow；echo-coding 的缺省表见 [`DEFAULT_PERMISSION`](../../packages/coding/src/permission.ts#symbol=DEFAULT_PERMISSION)）；这不是代码沙箱，加载任意扩展代码仍使用宿主进程权限。完整取舍见 [热重载决策](../decisions/implemented/2026-09-14-extension-hot-reload.md) 与 [模型触发决策](../decisions/implemented/2026-09-14-model-triggered-reload.md)。

## 8. 观测与排障

Host 探针区分挂载成功、PREPARE / apply 失败、卸载拒绝、卸载完成及清理错误，见 [`probeExtension()`](../../packages/core/src/extension/observe.ts#symbol=probeExtension)。Echo 的 extensions 与 diagnostics 反映当前装配账；它们不证明业务注册都正确，也不证明失败回滚清空了外部资源。

排查时先区分：没发现文件、import 失败、依赖图拒绝、apply/start 失败、卸载被依赖方阻挡、disposer 失败、重新装回旧代失败。不要把这几种都归为“加载失败”；对应行动分别是检查发现根、模块导出、service 声明、资源获取、代间依赖和清理代码。

## 9. 当前限制与关键保证

effect 在登记时预留栈位，异步 start 完成后填入 lease；卸载按登记顺序逆序进行，不取决于完成顺序。start 失败且没有 lease 的槽位跳过。判据：[并行 start 按登记序逆序卸](../../packages/core/test/extension-host.test.ts#test=并行的-effect-start栈位按登记顺序占卸载是登记序的逆序先登记后完成的那个后卸)。

replace 在卸旧前验证新代 config 和依赖图；PREPARE 失败保留旧代原实例。只有进入 LOADING 后失败才需要重新装回旧代。判据：[PREPARE 没过旧代不动](../../packages/core/test/extension-host.test.ts#test=replace新代-prepare-就没过config-抛-required-依赖没-provider-rolledback但旧代根本没卸过也没重装)、[新代只能绑到卸旧之后还在的 provider](../../packages/core/test/extension-host.test.ts#test=replace新代-inject-的-service-只有旧代自己-provide-prepare-把旧代当作已不在它马上要卸rolledback-且旧代原样)、[账本里没有「卸了又装回」](../../packages/core/test/extension-observe.test.ts#test=replace-新代-prepare-就没过config-抛只记-mountfailedprepare没有-unmounted旧代原样账本里也没有卸了又装回)。

以下边界仍需调用方处理：

- 非法 replace 参数可以抛异常；业务结果联合不覆盖 API 误用。
- LOADING 失败后的回滚是重装，不恢复外部副作用或原连接状态。
- 已拿到的原始 service 引用不会统一撤销，回调须遵守 signal 与 disposer 协议。
- start / dispose 不合作时，Host 没有通用强制回收和超时保证。
- 多文件重载逐项执行，不是整批原子替换；模块求值后的内存也不能由删除快照释放。
- 扩展里没接住的 Promise rejection 不归 Host 管：库调用方（直接 `createEcho()`）自己决定进程怎么办。产品命令行的入口（[`mainFor()`](../../packages/base/src/cli.ts#symbol=mainFor)）装了进程级 `unhandledRejection` 处理器，stderr 打一行（消息与栈的第一帧）、进程继续；同步抛出、没人接的 `uncaughtException` 保持缺省，进程退出——两个可执行文件因此不在顶层 `await`：停在那里时 Bun 对定时器里抛出的错误只打印、不退出（[记录](../decisions/implemented/2026-11-03-process-unhandled-rejection.md)）。

历史复核探针见 [记录](../code-review/2026-09-15-doc-probes.md)，本文只维护现行契约与测试入口。

## 10. 验证与人工责任

验证分两层：Host 测试使用受控扩展验证依赖、effect 和事务；重载测试走 createEcho 与临时目录里的真实文件，验证发现、加载、安全时机和回传。真实文件测试也不等于证明任意第三方扩展安全。

```bash
bun test packages/core/test/extension-host.test.ts \
  packages/core/test/extension-reload.test.ts \
  packages/core/test/extension-reload-tool.test.ts \
  packages/core/test/extension-cleanup.test.ts \
  packages/core/test/extension-observe.test.ts \
  packages/core/test/create-echo.test.ts
bun scripts/docs-lint.ts
bun test test/docs.test.ts test/export-jsdoc.test.ts
```

人工仍需确认：顶层/config 不泄漏长期副作用、start 失败自清理、disposer 能结束、旧回调停止使用资源、reload 边界与真实资源寿命一致、代码来源可信。机器能检查声明和执行路径，不能证明扩展作者说的寿命、权限或副作用范围是真的。
