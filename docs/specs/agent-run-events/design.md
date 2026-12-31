# 运行事件上报 — 设计

Spec ID：`SPEC-agent-run-events` · 基线 `6210c45`（v2.47.0）。行号是这个版本的；`act/` 指 `src/lib/activity/`。

## 1. 模式（AC-1、AC-11）

- 每个组织一个模式：`events`（运行事件）或 `activity`（今天的 `agent_activity`）。记在 `act/index.js` 的组织状态里，并写进 `runs/active.json`（`send.js` 在另一个进程里也要知道，见第 6 节）。
- 判定：`comm-bridge.js` 的 `onOpen`（`:2900` 起，和 online-report、reported-policy 同一处）调 `PUT /api/v1/agent-runs/capability`，用 `client.putForOrg`（没有就照 `postForOrg :447` 加一个），`quietStatuses: [404]`。2xx ⇒ `events`；404 ⇒ `activity`；其他 ⇒ 退避重试（1、2、4…最长 5 分钟），在结果出来前沿用上一次的模式，第一次用 `activity`。之后每 12 小时续一次（定时器随 WsClient 关闭清掉）。
- 模式变了（例如平台关了开关，续期回 404）：新登记的运行用新模式；已经开始的运行按它开始时的模式走完。
- `activity.enabled` 关 ⇒ 不声明（`act/index.js:172-184` 的空实现，今天的行为）。

## 2. 取 `run_id`（AC-2、AC-3、AC-5）

- 位置：`comm-bridge.js:1612-1621` 登记本地运行之后。`events` 模式下，`registerRun` 返回的本地运行上起一个**异步**的取号任务，不 `await`（这里可能在单聊顺序锁里，`/sync` 补拉也是逐条 `await` 的，见 facts）：
  - 请求体用 `msg.conversation_id` 和 `msg.id`——**消息本身**的，不是改投后的 `replyConvId`，也不是卡片回执的 `cardMessageId`：平台按「消息发在哪个会话、哪条消息」建运行。
  - 200 ⇒ 本地运行上记 `backend_run_id`（写进运行文件，`run-store.js` 只序列化不带 `_` 的键）。
  - 404 ⇒ 用续段接口新建（请求体的会话用本地运行的 `conversationId`，也就是回复要去的会话），记 `backend_run_id`。
  - 网络错误、5xx、429 ⇒ 1、2、4 秒退避，最多 3 次；仍失败 ⇒ 本地运行标记 `backend_run_failed`，之后不上报，回复不带 `metadata.run_id`。
- 取号完成前产生的事件照常进待发队列（第 4 节），只是不发；取到后开始发。
- **本地 id 不换**：标记 `[OM-RUN r_xxxxxxxx]`、`MARKER_RE`、`RUN_ID_RE`、`RUN_FILE_RE` 都按 `r_` 格式写死（`marker.js:31-54`、`constants.js:49`、`run-store.js:25`），换成 UUID 要改一串地方；平台的 id 只作为运行上的一个字段。
- **不处理的消息**（AC-5）：今天这些路径不登记运行（`comm-bridge.js:1223-1245` 策略丢弃、`:1255-1270` 欠费、`:1386-1400` 没有会话组、读不了、`:1481,1610` 改投、`:1655` C4 失败）。`events` 模式下，这些路径对**平台会建运行的消息**（单聊，或群里 `mentioned`——同 `shouldRegisterRun` 的条件）取一次 `run_id`，取到就上报一个收尾（C4 失败 `RUN_ERROR` `delivery_failed`，其余 `RUN_FINISHED`），`run_seq = 1`，走同一个上报器。取不到（404）就什么都不做。去重 / seq 跳过的重复投递不处理。

## 3. 续段（AC-4）

- `spawnContinuation`（`act/index.js:322-343`）是同步的，且续段可能在保留期（`CONTINUATION_HOLD_MS` 60 秒）内被丢弃不显示（`attribution.js:424`、`session-events.js:~310`、`emitter.js:333-340`）。
- 做法：续段建出来时不申请；上报器收到这个续段的第一个「要发出去」的调用时（保留期结束、`unsent` / `pushEvent` 真正放行那一刻，和今天 emitter 发第一帧的时机相同）才调续段接口，取到 `backend_run_id` 后发。被丢弃的续段从未申请，平台上没有它。

## 4. 上报器（AC-6、AC-7、AC-8）

新模块 `act/run-reporter.js`，实现 attribution / session-events 今天调用 emitter 的同一组接口（`hold`、`discard`、`unsent`、`pushEvent`、`setState`、`finish` 等，接入点 `act/index.js:363`），按运行的模式选 emitter 或上报器。**不复用 emitter 的内部**：它的序号每帧加一（含心跳和丢掉的帧，`emitter.js:118`）、500 ms 合并会让结束替换未发出的开始（`:300-307`）、待发队列满了静默丢、收尾时丢掉剩下的（`:148-152`），都和「连续前缀、按运行确认」不兼容。

### 4.1 映射

| 本地 | AG-UI 事件 |
| --- | --- |
| 运行开始（状态进入 running） | `RUN_STARTED` `{threadId: 平台运行的会话, runId: backend_run_id}`，只在 `run_seq = 1` 时发；第一件事就是收尾的，不发 `RUN_STARTED` |
| 步骤开始 | `TOOL_CALL_START` `{toolCallId: 本地步骤 id e<n>, toolCallName: 分类名}` |
| 步骤结束 | `TOOL_CALL_END` `{toolCallId}`；没有对应开始的不发 |
| 收尾 done（含 `no_reply`） | `RUN_FINISHED` `{threadId, runId}` |
| 收尾 failed（`interrupted`、`runtime_restarted`） | `RUN_ERROR` `{message: 简短英文说明, code: end_reason}` |
| 插件重启时的遗留运行（`closeLeftoverRun`） | 同上，按它的本地结果 |
| 超过 24 小时的遗留运行（今天本地关、不发帧，`index.js:553-567`） | 发收尾；平台多半已失联收尾，回 `run_closed`，按被拒处理 |

- `toolCallId` 用本地步骤 id（`e<n>`，持久化在运行文件里，插件重启后还在），不用提供方的 call id（有的行里没有）。
- 收尾前，还开着的步骤各补一个 `TOOL_CALL_END`（AC-8）。
- 单个事件超 4 KiB 的可能性：只有 `RUN_ERROR.message` 是自由文本，截到 512 字节。

### 4.2 编号和待发队列

- 每个运行：`next_seq`（从 1 起）、`acked`（平台确认水位）、`outbox`（未确认的 `{run_seq, event}`，按序）。三者写进运行文件（新键，不带 `_`），每次变化落盘（已有的 `store.writeRun`）。
- 事件一产生就分配 `run_seq`、进 `outbox`、落盘，然后触发发送。

### 4.3 发送

- 每个组织一个发送循环：凑批（最多等 300 ms，最多 200 个事件、50 个运行、约 900 KiB），`postForOrg(orgId, '/agent-events', body, {timeoutMs: 10000})`。
- 每个运行只发 `outbox` 里**从 `acked + 1` 起连续的**事件；没有 `backend_run_id` 的运行不发。
- 回包：
  - `acked[run_id] = N` ⇒ 删掉 `outbox` 里 `≤ N` 的，更新 `acked`；
  - `rejected` ⇒ 删掉那些事件，记日志。`run_closed` / `event_rejected` ⇒ 这次运行在平台已收尾，清空它的 `outbox`，之后的事件不再发；`run_not_found` 同样处理；
  - 其余留在 `outbox` 的（暂缓）⇒ 下一批再发。
- 失败：网络错误、5xx、429 ⇒ 退避（1 s 起翻倍，最长 60 s；429 读 `Retry-After`）；401 由客户端现有的刷新处理；400 / 422（批不合规）⇒ 记错误，把这一批拆成单个运行重发一次，仍失败就丢掉这些运行的 `outbox`（插件的 bug，不无限重试）。
- 续传：插件启动、WebSocket 重连时，扫有 `outbox` 的运行文件继续发。运行文件超过 24 小时的照第 4.1 节最后一行处理。
- 本地运行结束后，运行文件保留到 `outbox` 清空。

## 5. 回复（AC-9、AC-10）

- `selectRun`（`act/reply.js:97-124`）今天只选 `active.gate[org] == 'open'` 的运行，而门只由 `agent_activity` 探测打开（`emitter.js:200-204,350-356`）。`events` 模式下，组织模式写进 `active.json` 后，`selectRun` 对 `events` 模式的组织不看门。
- `planReplyMetadata` 返回里加 `backendRunId`（来自运行文件）。
- 加 `metadata.run_id` 的地方：`scripts/send.js` 文本分段 `:154`、媒体 `:224`、附件 `:289`；`reply.js` `attachRunMetadata`（`:247-275`，给 `comm.send` / `[STRUCTURED]`）；`[CARD]` 的 `attachRunToCardRequest`（`:305-318`）——卡片请求接口收不收 `metadata` 先核实，不收就不加，写进 PR。和调用方的 `metadata` 合并，调用方已经给了 `run_id` 的不覆盖。
- `semanticBodyHash`（`reply.js:283-293`）在加 `run_id` **之前**算，或者把 `metadata.run_id` 和 `agent_run` 一起剔掉，保证重发时 `client_msg_id` 不变。422 退回（`:328-353`）照旧只剔 `agent_run`。
- 多段回复：每一段都带同一个 `run_id`。第一段发出后运行可能就收尾了（`send.js:168-170` 第一段后认领变成 delivered），后面的段仍然带 `run_id`；平台不校验，界面按 `run_id` 关联。
- `noRun: true` 的发送什么都不加（今天的行为）。

## 6. 跨进程

- `send.js` 和 `comm.js` 在另一个进程里，读 `runs/active.json` 和运行文件。模式（每个组织）写进 `active.json`，`backend_run_id` 写进运行文件，两者都是今天已有的文件加字段。
- 上报只在 comm-bridge 进程里做。

## 7. 其他

- `comm-bridge.js:2220` 忽略列表加 `agent_event`（AC-12）。
- 不改 zylos-core：多会话路径的工具行已带 `tool_use_id` / `call_id`（core 的 hook-activity、sanitizer、importer），本规格用本地步骤 id，不依赖它们。
- CHANGELOG `[Unreleased]`：一句话说明「平台支持时，Agent 进度改为可靠上报，刷新和断线后能补回；不支持时照旧」。

## 8. 测试

`node --test`，测试放在源码旁边。每条都要在被测逻辑去掉后会失败。

- 模式判定：200 / 404 / 500 后重试 / 续期 / 模式切换时已开始的运行不受影响（AC-1）。
- 取号：用消息本身的会话和 id（含改投和卡片回执两种情况）、404 走续段、失败重试后放弃、不阻塞投递（AC-2、AC-3）。
- 续段：保留期内丢弃不申请；放行时申请（AC-4）。
- 不处理的消息：每条路径上报对应收尾；重复投递不动（AC-5）。
- 上报器：映射表每一行；连续编号持久化；部分确认、暂缓重发、被拒清空、`run_closed` 后停发；插件重启后续传；429 读 `Retry-After`；收尾前补 `TOOL_CALL_END`（AC-6～AC-8）。用假客户端模拟平台的五条判定。
- 回复：各发送路径带 `metadata.run_id`、哈希不变、多段都带、`events` 模式下不看门（AC-9、AC-10）。
- 互斥：`events` 模式不发 `agent_activity`，`activity` 模式不调运行接口（AC-11）。
- 帧：`agent_event` 不警告（AC-12）。
- 真实平台上的验收要等平台接口上测试环境，由维护方在测试环境做，不用任何线上实例。
