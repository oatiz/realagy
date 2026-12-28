# shared-agy 异步交错形式化验证报告

日期: 2026-12-25。验证工具: `everystate 0.4.13` 与 `everystate conform`、Node.js 26.15.0。未修改任何 `src/` 或 `extensions/` 生产源码。

一键复现命令:

```sh
bun run formal:full   # 或 node formal/run-all.mjs，全量穷举含 591 万状态单体模型，约 40 秒
bun run formal:check  # 或 node formal/run-all.mjs --fast，快速日常切片模式，约 10 至 13 秒
bun run check:all     # 构建、Vitest 与快速形式化验证联合检查
```

## 1. 一手异步边界与真实设计缺陷汇总

直接从 `research/shared-agy/design.md`、`research/shared-agy/prototypes/proto1-agy-mcp-profile.mjs`、`research/shared-agy/prototypes/proto2-shared-lib.mjs`、`src/acp/connection.ts`、`src/acp/driver.ts`、`src/acp/session-retention.ts`、`src/provider.ts`、`src/mcp-server.ts`、`extensions/index.ts` 及 `herald/src/core.ts` / `child.ts` 提取真实 `await` 跨越点后，`everystate` 与并发原型共检出 6 项真实设计或原型缺陷，保留原始反例路径，未削弱任何不变量。

### 缺陷 D-1: `OwnedSessionState` 缺少异步预占态导致 `/fork` 与 `session/resume` / `session/load` 并发抢占

- 映射位置: `research/shared-agy/design.md` 第 4.1 节与第 6 节 `OwnedSessionState` 仅有 4 态 `idle | running | cancelling | tainted`；`research/shared-agy/prototypes/proto2-shared-lib.mjs:555-607` 在 `await conn.request("session/resume" | "session/load")` 之后才执行 `this.#sessions.set(sid, owned)`。
- 触发机制: 两个客户端同时请求恢复或 `/fork` 同一持久化 `conversationId` 时，二者在 `await` 前均读取到 `existing === undefined` 或 `ownerOk === true`，同时发起 `session/resume` 或 `session/load`，随后后者覆写 `#sessions` 并与前者在同一 `sessionId` 上并发跑 `session/prompt`。若为 `session/load`，先结束者在 `finally` 中调用 `this.#loadingSessions.delete(sid)` 还会提前解除后者的回放帧屏蔽。
- 模型反例 (`M06` / `ExpB-1`, 退出码 12, 违反 `INV4_SessionAndPollIsolation`, 12 步最短路径):
  `ClientRequestTurn -> ClientRequestTurn -> BrokerBeginStart -> BrokerCompleteStart -> ClientAttachConn -> ClientAttachConn -> BootstrapAcquire -> BootstrapSucceed -> BeginReopenOrLoad -> OpenFreshSession -> CompleteReopenOrLoad`
- 原型复现 (`trace/exp-ownership-race.mjs`): 4 态下 `resume` 竞态出现 `sharedSameSid=true, maxConcurrentOnSameSid=2, ownershipClobbers=1`；`load` 竞态出现 `prematureLoadUnsuppress=1`。5 态 `reserving` 修复后四项指标全部归零。
- 推荐对策: 将 `OwnedSessionState` 扩展为 5 态，增加 `reserving` 并在任何 `await session/resume` / `await session/load` 之前同步写入 `#sessions`；对 `reserving` 会话拒绝新抢占并返回 `SESSION_OWNED_BY_OTHER` 走 `fallback`，同时拒绝 MCP `tools/call` 与 `session/request_permission`。

### 缺陷 D-2: `idleShutdownMin > 0` 与 `pendingRestart` 沿用异步 `kill()` 而不等待旧 `agy` 退出导致双进程违反 INV-1

- 映射位置: `src/acp/connection.ts:103, 355-368` `kill()` 发送 `SIGTERM` 后存在 750ms `KILL_GRACE_MS` 退出宽限期；`src/acp/driver.ts:735-743` `#retire()` 与 `src/acp/driver.ts:890-900` `restart()` 先置 `#conn = undefined` 再调用非阻塞 `conn.kill()`；`research/shared-agy/design.md` 第 8.3 节与第 10.2 节 DEC-3 未规定 `stopping` 排空屏障。
- 触发机制: `idleShutdown` 或 `pendingRestart` 触发时清空 `#conn` 并发送 `SIGTERM`，旧 `agy` 仍在 750ms 退出窗口内存活；此时新 `turn.start` 到达 `#ensureConnection()`，看到 `#conn === undefined` 立即拉起 `generation + 1`，造成 `liveAgyCount = 2`。
- 模型反例 (`M02` / `ExpC2-1`, 退出码 12, 违反 `INV1_SingleAgy`, 7 步最短路径):
  `ClientRequestTurn -> BrokerBeginStart -> BrokerCompleteStart -> TriggerPendingRestartOrIdle -> BrokerBeginStart -> BrokerCompleteStart`
- 推荐对策: 在 Broker 引入显式 `stopping` 状态与 `#stopping: Promise<void>` 屏障。`idleShutdown` 与 `pendingRestart` 必须在 `AnyActiveBackendWork === false` 时同步切入 `stopping`，调用 `await conn.stop()` 等到旧进程真实 `exit` 后才迁回 `idle`；`#ensureConnection()` 必须先 `await this.#stopping` 再判断启动新代次。

### 缺陷 D-3: `Broker.close()` 与在途 `#starting` 并发竞态产生孤儿 `agy` 进程

- 映射位置: `research/shared-agy/design.md` 第 4.2 节 `AgyBroker.close()` 与第 7.1 节 `#starting`；`research/shared-agy/prototypes/proto2-shared-lib.mjs:477-490, 648-658`。
- 触发机制: 客户端触发 `#startConnection()` 后挂起在 `await deriveAgy()` 或 `await catalogProxy.start()`，此时父 Pi 触发 `session_shutdown` 调用 `Broker.close()`，看到 `this.#conn === undefined` 后直接返回；随后 `await deriveAgy()` 结束，未重检 `this.#closing` 而继续 `spawn(agy)`，在 Broker 已关闭后残留孤儿进程，违反 C-7 与 INV-6。
- 模型反例 (`M12`, 退出码 12, 违反 `INV6_ExactAttributionFailClosed`, 5 步最短路径):
  `ClientRequestTurn -> BrokerBeginStart -> ParentRequestClose -> BrokerCompleteStart`
- 推荐对策: `#startConnection()` 在每次 `await` 返回后重检 `this.#closing`，若已关闭则立即中止并不执行 `spawn`；`Broker.close()` 必须等待在途 `#starting` 结算并对可能已创建的 `conn` 调用 `await conn.stop()`。

### 缺陷 D-4: `pendingRestart` 在 `agy` 意外崩溃后未清零导致状态滞留或阻断新代次

- 映射位置: `research/shared-agy/design.md` 第 8.3 节 `pendingRestart` 与第 7.4 节 `#onAcpExit`。
- 触发机制: `everystate` 首次对 `SharedAgyBroker.tla` 进行弱公平活性检查时自动发现该缺陷。用户在 `gen = 1` 运行期修改进程级配置置 `pendingRestart = true`，随后 `agy` 发生 `SIGKILL` 崩溃并退出；若 `#onAcpExit` 与 `#startConnection` 未清除 `pendingRestart`，空闲 Broker 的 `broker.status` 会永久卡在 `pendingRestart = true`，或在 `gen = 2` 已读取新配置后仍错误拦截请求触发二次重启。
- 模型反例 (`M16` / `ExpC2-2`, 退出码 13, 违反 `Prop_AllInFlightSettle`, 8 步最短路径):
  `ClientRequestTurn -> BrokerBeginStart -> BrokerCompleteStart -> RequestPendingRestart -> AgyCrashSigkill -> BrokerBeginStart -> BrokerCompleteStart`
- 推荐对策: 在 `#onAcpExit` 清空 `pendingRestart = false`，且在 `#startConnection` 读取最新 `ProcessProfileKey` 快照的同步入口清零 `pendingRestart = false`；只有在快照之后新到来的配置修改才再次置位 `pendingRestart`。

### 缺陷 D-5: `design.md` 第 7.4 节全部标 `tainted` 与 `session/resume` 崩溃续跑存在语义冲突，以及 `proto2` 实现细节缺陷

- 映射位置: `research/shared-agy/design.md` 第 7.4 节第 2 步要求 `#onAcpExit` 标记该代次所有 `OwnedAcpSession` 为 `tainted`，但同节第 3 步又写明新代次可用 `session/resume` 续跑；`research/shared-agy/prototypes/proto2-shared-lib.mjs:465, 559` 实际导致任何 `agy` 退出后所有旧会话永久禁止 `session/resume` 只能全量重放。此外 `proto2-shared-lib.mjs:620-629` 在置 `owned.activeTurn = null` 之后才读取 `owned.activeTurn?.aborted`，导致异常分支始终回传 `aborted: false`；`proto2-shared-lib.mjs:581, 593` 未校验 `gen === this.#generation` 即向 `#liveSessions` 写入旧代次会话。
- 推荐对策: 区分取消超时污染 `tainted` 与进程重启失效。仅取消超时置不可逆 `tainted`；`agy` 崩溃或重启时清空 `#liveSessions` 并推进 `generation`，允许未污染会话在新代次经 `expectedStep` 校验后执行 `session/resume`，校验不通过再降级 `fallback`。

### 缺陷 D-6: 客户端在 `TurnStartAck` 返回前取消未通知 Broker 导致孤儿远端轮次

- 映射位置: `research/shared-agy/prototypes/proto2-shared-lib.mjs:929-942` `#abortTurn` 判断 `if (turn.sessionId)` 才发送 `turn.cancel`，`research/shared-agy/design.md` 第 5.3 节 `turn.cancel` 要求携带 `(sessionId, turnId)`。
- 触发机制: 客户端在 `turn.start` 尚处于冷启动、`#bootstrapGate` 或 `reserving` 阶段时收到用户中止，因尚未收到 `TurnStartAck` 导致 `turn.sessionId === ""`，本地直接结算 `aborted` 且不通知 Broker；Broker 随后完成开会话并启动无人消费的孤儿 `session/prompt`。
- 推荐对策: 允许 `turn.cancel` 仅凭 `turnId` 生效，Broker 维护 `pendingTurnCancels: Set<turnId>`，在 `reserving` / `#bootstrapGate` / `setConfigOption` 每个 `await` 后检查若已取消则不发 `session/prompt` 并释放会话。

## 2. 穷举模型检验结果摘要

全部通过，退出码均为 0，覆盖安全性、无死锁、动作属性与弱公平活性。

| 规范与配置 | 覆盖范围 | 可达不同状态数 | 生成状态数 | 深度 | 耗时 | 结果 |
| --- | --- | --- | --- | --- | --- | --- |
| `SharedAgyRetention.cfg` | 2 客户端, 1 会话, 2 代次, C-8 与 2 阶段 sweep 安全性+活性 | 6,210 | 21,310 | 17 | 28 ms | PASS (exit 0) |
| `SharedAgyRetention3Clients.cfg` | 3 客户端 `p, w1, w2`, 1 会话, 2 代次, 安全性+活性 | 93,651 | 436,229 | 21 | 152 ms | PASS (exit 0) |
| `SharedAgyBroker_HeraldParentWait.cfg` | 父 Pi 停在 `tool_local` 等待 Worker 完成，验证 INV-5 非全局串行 | 149 | 318 | 11 | 17 ms | PASS (exit 0) |
| `Scale_S7_2C_3S_2G_2T_SliceSession.cfg` | 切片 1: 2C, 3S, 2G, 2T, 会话/取消/回放/MCP/Poll/崩溃 | 1,113,099 | 4,849,567 | 35 | 4,081 ms | PASS (exit 0) |
| `Scale_S8_2C_2S_2G_2T_SliceLifecycle.cfg` | 切片 2: 2C+1NonAgy, 2S, 2G, 2T, 懒启动/空闲/热更/停机/崩溃 | 36,129 | 173,643 | 30 | 139 ms | PASS (exit 0) |
| `Scale_S4_2C_2S_3G_2T_Lifecycle.cfg` | 3 代次 `MaxGen=3` 多跳崩溃与重启恢复 | 27,583 | 116,001 | 30 | 108 ms | PASS (exit 0) |
| `SharedAgyBroker.cfg` | 全特性单体穷举 2C+1NonAgy, 3S, 2G, 2T, INV-1..6 + 单调性 + 活性 | 5,917,653 | 34,274,779 | 39 | 25,651 ms | PASS (exit 0) |

## 3. 变异证伪校验结果 (21/21 全部精准触发退出码 11/12/13)

| 编号 | 变异目标与破坏逻辑 | 退出码 | 触发属性 | 最短反例步数 | 耗时 |
| --- | --- | --- | --- | --- | --- |
| M01 | INV-1: 移除 `#starting` 单飞锁 | 12 | `INV1_SingleAgy` | 5 | 10 ms |
| M02 | INV-1 真实缺陷: `kill()` 不等待 `stopping` 即重拉 | 12 | `INV1_SingleAgy` | 7 | 7 ms |
| M03 | INV-2: 非 Antigravity Worker 启动拉起 `agy` | 12 | `INV2_ZeroBackendIdle` | 2 | 6 ms |
| M04 | INV-3: Broker 关闭后 Worker 回退拉起本地 `agy` | 12 | `INV1_SingleAgy` | 3 | 7 ms |
| M05 | INV-3/5: 单会话取消超时误杀共享 `agy` | 12 | `INV3_NoImplicitFallback` | 10 | 7 ms |
| M06 | INV-4 真实缺陷: 4 态在 `await resume/load` 后登记所有权 | 12 | `INV4_SessionAndPollIsolation` | 12 | 11 ms |
| M07 | INV-4: 共享 `#polls` 导致跨会话 `bridge_poll_result` 泄漏 | 12 | `INV4_SessionAndPollIsolation` | 14 | 9 ms |
| M08 | INV-5: 全局 `#suppressUpdates` 误丢他会话实时更新 | 12 | `INV5_NonGlobalSerial` | 12 | 11 ms |
| M09 | INV-5: 全局轮次互斥锁叠加父 Pi 等待 Worker | 11 | deadlock | 11 | 10 ms |
| M10 | INV-6: 缺少 `generation` 过滤放行旧代次帧 | 12 | `INV6_ExactAttributionFailClosed` | 12 | 12 ms |
| M11 | INV-6: 取消后未中止 HTTP MCP 导致迟到结果污染 | 12 | `INV6_ExactAttributionFailClosed` | 11 | 9 ms |
| M12 | INV-6 真实缺陷: `Broker.close()` 与 `#starting` 竞态留孤儿进程 | 12 | `INV6_ExactAttributionFailClosed` | 5 | 7 ms |
| M13 | Deadlock: `#bootstrapGate` 首路失败未释放屏障 | 11 | deadlock | 9 | 9 ms |
| M14 | Safety: `#bootstrapGate` 首路失败广播放行引发惊群 | 12 | `INV3_NoImplicitFallback` | 9 | 8 ms |
| M15 | Liveness: 静默取消超时未结算轮次 | 13 | `Prop_AllInFlightSettle` | 9 | 8 ms |
| M16 | Liveness 真实缺陷: 崩溃后 `pendingRestart` 未清零 | 13 | `Prop_AllInFlightSettle` | 8 | 10 ms |
| M17 | C-8 Safety: Broker 代调 `SessionRetention.created()` 误标 `shared=1` | 12 | `INV_C8_NoFalseShared` | 4 | 6 ms |
| M18 | DB Safety: 租约缺失 `server_pid` 导致共享 `agy` 存活期误删 DB | 12 | `INV_NoDeleteWhileAgyOpen` | 7 | 8 ms |
| M19 | DB Safety: `acquire()` 忽略 `deleting=1` 墓碑重开待删库 | 12 | `INV_NoReopenDeleting` | 9 | 12 ms |
| M20 | DB Safety: `sweep()` 清理租约忽略 `server_pid` 存活检查 | 12 | `INV_NoDeleteWhileAgyOpen` | 7 | 8 ms |
| M21 | C-8 Liveness: Broker 代调 `created()` 导致 7 天后永久无法回收 | 13 | `Prop_C8_EventuallyReclaimed` | 11 | 13 ms |

## 4. 四项实验定夺结论

### 实验 A: 规范拆分粒度、对称性与状态空间上界

实测数据:

- `S1` (`2C+1NonAgy, 2S, 2G, 1T`, 全特性): 24,396 状态, 109 ms。
- `S2` (`2C+1NonAgy, 2S, 2G, 2T`, 全特性): 864,669 状态, 3,460 ms。
- `SharedAgyBroker.cfg` (`2C+1NonAgy, 3S, 2G, 2T`, 全特性): 5,917,653 状态, 25,651 ms。
- `S5` vs `S6` vs `S6b` (`3C, 3S, 2G, 1T`): 无对称 198,484 状态 (462 ms) -> `SymWorkers` 99,949 状态 (1.99x 压缩, 422 ms) -> `SymWorkersAndFreeSessions` 53,217 状态 (3.73x 压缩, 244 ms)。注意 `everystate` 对称规约要求集合元素为模型值而非字符串，且仅用于安全性配置，活性检查必须关闭对称。

明确推荐: 日常回归使用模块切片组合 `S7 + S8 + S4 + S6b + Retention3Clients`，总耗时约 4.8 秒即可覆盖 3 客户端、3 会话、3 代次、2 轮次与全部安全性+弱公平活性；发布前再执行 1 次 `SharedAgyBroker.cfg` 全特性单体穷举 (约 25 秒)。

### 实验 B: `OwnedSessionState` 是否需要 `reserving` 预占态

模型检查 (`ExpB-1` 12 步反例 vs `ExpB-2` 39,557 状态全通过, 131 ms) 与 JS 并发原型 (`exp-ownership-race.mjs`) 一致证实: 现有 4 态存在真实抢占窗口。

明确推荐: 最小修正为 5 态 `idle | reserving | running | cancelling | tainted`，在 `await session/resume` 与 `await session/load` 之前同步登记 `reserving`，并在异常或取消的 `finally` 分支中清理。

### 实验 C: `#bootstrapGate` 异常交接与 `idleShutdownMin > 0` / `pendingRestart` 转移规则

- `#bootstrapGate` 三候选对比 (3 客户端): 不释放屏障在 11 步触发死锁 (exit 11)；失败后直接广播放行在 9 步触发 `bootstrapStampede` (exit 12)；采用 `while (bootstrapDoneGen !== gen)` 循环重检选主并在 `finally` 释放 `#bootstrapFlight` 在 4,147 状态下 0 死锁、0 惊群、全活性通过 (43 ms)。
- `idleShutdownMin > 0` + `pendingRestart` + `crash` 三候选对比 (3 代次): 非阻塞 `kill()` 在 7 步触发双进程 `LiveAgyCount=2` (exit 12)；未在崩溃/启动入口清 `pendingRestart` 在 12 步触发活性失败 (exit 13)；引入 `stopping` 屏障等待 `await conn.stop()` 并在退出与启动快照入口清零 `pendingRestart` 在 27,583 状态下全通过 (97 ms)。

明确推荐: `#bootstrapGate` 采用循环重检选主；`idleShutdown` 与 `pendingRestart` 统一经由 `stopping` 屏障停机，绝不直接清 `#conn` 后异步 `kill()`。

### 实验 D: `everystate conform` 轨迹校验粒度

在 `trace/fake-acp-concurrent.mjs` 与 `trace/traced-broker-harness.mjs` 上驱动真实子进程、真实回环 MCP HTTP 与 UDS IPC 录制 5 组正向并发轨迹与 5 组故障注入轨迹，直接对齐 `SharedAgyBroker.tla`:

- 5 组正向轨迹 (`T1` 并发阻塞、`T2` `session/load` 并发回放、`T3` 取消迟到 MCP、`T4` 取消超时 `tainted` 不杀 `agy`、`T5` 本地工具期 `SIGKILL` 单飞恢复): 显式动作+参数+关键状态在 `-hidden 0` 下 5/5 返回退出码 0，候选状态恒为 1，耗时 6–7 ms；粗粒度纯状态快照在 `-hidden 0` 和 `-hidden 2` 全部误报不匹配 (exit 20)，需开到 `-hidden 4` 才通过且耗时膨胀至 48–543 ms (最高慢 76 倍，候选集扩至 24)。
- 5 组故障轨迹 (`F1` 取消超时杀 `agy`、`F2` 迟到 MCP 泄漏、`F3` 双进程拉起、`F4` `tainted` 非法回退 `idle`、`F5` 跳过 `#bootstrapGate`): 显式 `-hidden 0` 下 5/5 全部检出 (exit 20, 6–11 ms)；而粗粒度 `-hidden 2` 与 `-hidden 4` 对 `F5` 发生漏报 (返回 exit 0 `conforms`)，因允许隐藏步数合成了缺失的引导步骤。此外，调试 `T5` 时 `-hidden 0` 还在第 20 步实时捕获了 `fake-acp-concurrent.mjs` 重启后会话序号归零导致的真实 `sessionId` 碰撞缺陷。

明确推荐: 轨迹 schema 采用显式 `action` + `params` + 核心状态投影，并固定使用 `-hidden 0` 执行 `everystate conform`，避免 `-hidden N` 掩盖状态机跳步缺陷。

## 5. 已确认落地的产品与工程决策

1. 仓库级证明资产提升: 形式化套件已从 `research/shared-agy/formal/` 提升至仓库根目录 `formal/`，建立仓库本地技能 `.agents/skills/realagy-formal-verify/SKILL.md`，并接入 `package.json` 的 `formal:check`、`formal:full` 与 `check:all` 脚本。
2. 取消超时与预 Ack 中止策略 (`DEC-6`): 取消超时保持 `aborted` 结算语义以兼容 Pi/Herald 中止流，同时输出 `tainted` 诊断提示告知下轮将新开会话全量重放；`turn.cancel` 支持仅凭 `turnId` 提前拦截尚在 `reserving` / `#bootstrapGate` 阶段的请求，避免孤儿远端轮次。
3. `idleShutdownMin` 与 `stopping` 屏障策略 (`DEC-3` / `DEC-5`): 首版维持 `idleShutdownMin: 0` 默认关闭；`pendingRestart`、`idleShutdownMin > 0` 与 `Broker.close()` 统一经由已验证的 `stopping` 屏障等待 `await conn.stop()`，并在 `#onAcpExit` 与 `#startConnection` 快照入口清零 `pendingRestart`。
4. `agy` 崩溃后旧会话恢复策略 (`DEC-6`): 仅取消超时将 `OwnedAcpSession` 置为不可逆 `tainted`；`agy` 崩溃或重启清空 `#liveSessions` 并推进 `generation`，允许未污染会话在新代次通过 `expectedStep` 校验后执行 `session/resume`，校验失败再降级 `fallback`。
