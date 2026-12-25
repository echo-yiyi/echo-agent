# 全仓机制审视之后的五处小改：不让整段对话的缓存白白作废，不让人干等

> 状态:implemented · 提出 2026-12-24（用户：「全仓看一下，这一次从性能角度，从合理性角度，思考我们的全部机制是否合理」）· 拍板 2026-12-25（用户：「那几条小改动接着做」，五条的改法与代价事先逐条说过）· 落地 `packages/core/src/task/tools.ts`、`agent.ts`、`permission/classifier.ts`、`loop/`，`packages/base/src/observe/expire.ts`，`packages/tools/src/`，判据见「验收」 · 修改 [子 agent 的回执与模式](2026-09-14-subagent-report-and-modes.md)（fork 不再带 `report`）、[镜像用完就丢](2026-11-13-context-mirror-eviction.md)（每轮注入这条通道删了）、[安全分类器](2026-11-15-security-hardening.md)（判断提前发）、[观测过期](2026-09-14-observation-off-main-loop.md)（新会话整段跳过）

**给谁看**：改循环、子 agent、权限、工具包或观测过期的人。假设已知 [prompt 的几条通道](../../design/prompt.md)（§1、§4）与 [skill 正文只进对话一次](2026-12-24-skill-body-once.md)。

**一句话**：前两条是同一个病——在请求的末尾临时贴东西、或在最前面的工具菜单上多加一件，都会让厂商缓存里的整段对话重付一次；后三条是让人白等的地方。

**Non-Goals**：

- 不改缓存断点活多久（5 分钟）与空闲清理（60 分钟）对不上的问题、不改记忆提取的频率、不改压缩的触发线与阶梯：那三件要么有明显代价、要么影响回答质量，另行拍板。
- 不给任务清单加「隔几轮提醒一次」：没有证据说明需要（见「实测」）。
- 分类器不对单个动作提前判，不改判断规则、计数与上限。

## 决定

1. **任务清单只追加，不每次重贴。** 以前每次请求都把清单临时贴在末尾、不进 transcript；要自己打缓存断点的厂商（Anthropic）把断点落在它上面，下一次它挪了位置，整段对话就按写缓存的价重付。建 / 改任务的结果本来就带全量清单，它已经在对话里了。现在每轮开头看一眼模型看得到的对话（压缩投影之后）里最近那份清单跟现状一不一致，一致什么都不做；不在了（被折掉、清掉、`/clear`）或不一致（被工具之外的人改过），才追加一条 `source: "task"` 的环境消息进 transcript（[`taskNote()`](../../../packages/core/src/task/tools.ts#symbol=taskNote)）。
   「每轮注入」这条通道没有别的使用方了，连同 `PromptSource`、`getTurnInjections`、镜像里给它的那一份一起删掉：**模型看到的东西要么在 system、要么在开头的 prompt 消息、要么在 transcript**，不再有第四种。
2. **fork 的子 agent 不带 `report`。** 工具排在请求最前面，多一件就让父的 system 与整段对话全部重付。fork 的结果就是末条正文（此前没交回执时就是这么处理的）；后台 fork 只在结束时投一次。代价：fork 没有 working / done / blocked / failed 这种明确状态与中途回执。fresh 照旧，它本来就没有父的缓存可接。
3. **一条消息里的几个安全判断一起发。** 判断只看用户原话与这一步的参数，不看前一步的结果，没有理由排队。循环在工具批开始前把这条消息里能跑的调用预告给授权 stage（`PermissionStage.announce`），要判的有两个以上就一起问模型；执行仍按原顺序，轮到谁取谁的结果。参数被 hook 改过的、提前那次出错的（一起发更容易撞限流），轮到时重新判。计数与上限仍按执行顺序算。代价：中途停下时，已经发出去的判断白花。
   判断用的思考档改成这个模型**最低的一档**：Opus 5.5、GLM-5.3、Kimi K3 关不掉思考，给它 `off` 会被忽略、按服务端缺省去想。
4. **过期清理跳过新会话。** 以前每次启动把会话根下每一段的观测全读一遍才发现没东西可删，进程要等它读完才退。规则可以多说一句「只删比这更老的」（[`SessionExpiryRule`](../../../packages/base/src/observe/expire.ts#symbol=SessionExpiryRule)，`retainRecentDays` 带着），建得比这还晚的会话只读一份 meta 就跳过。没说这句话的规则照旧全扫，meta 读不到的照样扫。
5. **联网工具常驻、可并行；没配搜索 key 就不挂 `web_search`。** 延迟加载省两份 schema（约 340 token），可一取用菜单就变、整段对话的缓存作废，还多一次往返。两件都是只读的网络等待，标 `concurrent`。`echo:web` 改成挂载时自己造工具（有没有 key 要读凭据才知道），条目的 config 从 `{ tools }` 变成 `{ credentials }`。

**公共面**：core 删 `PromptSource`、`./task` 的 `renderTaskInjection` / `taskInjections` 换成 `renderTaskNote` / `taskNote`、新增 `readSessionInfo`；base 新增 `SessionExpiryRule`；tools 的 `ECHO_WEB` 换 config、新增 `WebConfig`。没有兼容别名。

## 实测

- **花费**（本机假服务，按 Claude 官方缓存规则与 Opus 5.5 价格算账，不是真实账单）：20 轮编码会话挂着 8 件任务，$19.63 → $1.52，没有清单是 $1.50。10.3 万 token 的对话派一个 fork，首次请求从整段重写变成只写 16 个 token。
- **清单不在眼前了模型忘不忘事**（真模型 Claude Sonnet 5.6，新旧代码各 4 次，其中一半中途压缩）：建 6 件事、做完 2 件、插两段无关的活、再说「接着做」。8 次都恰好做完剩下 4 件、没有重做、状态都标完；新旧没有差别。场景不长（二十来次调用），更长的没测。
- **fork 没有 `report` 还交不交得回结果**（同一个真模型，新代码 6 次、旧代码 2 次）：派一个 fork 读三份材料、各找一条发现。每次都把三条完整交回，父转述无误；新旧没有差别。
- **过期清理**：60 段会话、每段 20 个 run，扫描从 540 ms CPU 降到 14 ms。

## 验收

- 任务清单：[挂着清单时每次请求以上一次开头](../../../packages/core/test/task-note.test.ts#test=挂着清单时每次请求都以上一次的消息开头逐字不变清单在建任务的结果里不另外补)、[压缩折掉了只补一次](../../../packages/core/test/task-note.test.ts#test=压缩折掉了清单下一次请求之前补一条进对话只补一次之后照样只往后接)，其余判据同一文件。
- fork：[整份请求以父的请求开头](../../../packages/core/test/subagent.test.ts#test=fork-的整份请求以父的请求开头逐字节相同工具菜单一件不多一件不少厂商前缀缓存接得上交不出去的几件摆的是替身点名就被拒不会真跑)
- 安全判断：[一起发、按序执行](../../../packages/core/test/safety-classifier.test.ts#test=一条消息里三个要判的动作判断一起发出去不等前一个跑完执行仍按原顺序)、[hook 改过参数的重新判](../../../packages/core/test/safety-classifier.test.ts#test=hook-改过参数的那一步按改过的重新判提前判的是原参数放行不能套到新参数上)，其余同一文件。
- 过期与联网工具：`packages/base/test/observe-expire.test.ts`、`packages/tools/test/web.test.ts`。
