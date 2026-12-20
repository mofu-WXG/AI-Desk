# AI Desk · Phase 1 工程契约基线（SPEC.md v0.5-draft）

> 本文件从 [docs/ai-desk-v1.1/design.md](docs/ai-desk-v1.1/design.md) 提炼并固化第一阶段（W1～W4 · V0.5 研发感知副屏）的接口契约、数据模型、状态机、时延预算与安全红线。
> 任何跨模块字段或状态机变更须先更新本文件并经主控端评审，再同步至实现与测试。

---

## 1. 一期目标与硬性验收边界

- **目标主机**：Mac mini M4（`Mac16,10`，16 GB RAM，macOS 26.2），单进程核心服务（Node.js + Fastify + `better-sqlite3` + `EventEmitter`）。
- **展示终端**：WOKYIS M5 5 英寸副屏（W1 实测原生分辨率 **`1280 × 720 @ 60Hz`（16:9）**，`Mirror: Off`；原设计参考画布为 `800 × 480`，W3 副屏 UI 以实机 `1280 × 720` 与 5 英寸远距可读性为主验收基准）。
- **核心能力（仅限 V0.5 范围）**：
  1. 单一已核验研发真源的只读观测（W1 从 T3 Code / Codex / Orca 中择一）；
  2. Mac mini 本地主机指标采样（CPU / 内存 / 磁盘；实机 APFS 数据卷 228 GiB，需统一 `/System/Volumes/Data` 占用口径）；
  3. SQLite 事务落库 + 进程内实时事件推送至 `/desk`（无触控副屏）与 `/console`（桌面历史/健康/诊断）；
  4. SQLite `outbox` 异步投递至唯一已授权手机推送通道：**飞书群自定义机器人 Webhook + HMAC-SHA256 签名校验**（Webhook URL 与签名密钥仅存 macOS Keychain；该通道无服务端业务幂等去重键，`uncertain` 态严禁自动重发）。
- **唯一硬性验收判据**：真实研发任务进入终态（`T0`）至副屏渲染（`T2`）与手机锁屏可见（`T4`），满足 **`T4 - T0 ≤ 5.0 秒`**，且项目、运行号、终态准确、无重复、可恢复。
- **不在一期范围内**：多平台并行接入、手机审批/回写操作、Home Assistant、摄像头、Windows 电源、语音与 Obsidian 备忘。

---

## 2. 采集器最小契约（`apps/server/adapters/agent-watcher`）

唯一启用的研发真源适配器已锁定为 **`T3 Code (Beta) 0.1.13`**（只读 `~/.t3/userdata/statev2.sqlite`，W1-02 两条真实轨迹与 W1-03 27 项恢复测试验证通过，Grok 4.7 复审 `APPROVE`）：

- `probe()`: 使用 SQLite `mode=ro` + `PRAGMA query_only = ON` 短读事务校验主库与 WAL/SHM 可读性、表与 `application_event_version=2`、事件与 `thread-projections` 水位（**严禁对实时变动库使用 `immutable=1`**）；返回来源产品标识、版本、读取方式、已验证能力与健康状态。
- `snapshot()`: 在同一只读事务内获取事件高水位、`thread-projections` 水位及运行/尝试/项目投影，建立初始基线（历史终态仅补齐视图）；若无法证明当前活动集合完整，必须显式返回未知/不完整标记，不得伪造待机或完成。
- `watch(cursor)`（监听 + 定时兜底，单飞不重入）: 监听主库/WAL/父目录变化触发单飞读取（W1-02 实测 WAL 可见延迟 **3～4 ms**），并在 rename/error 后自动重新挂接文件监听；按 `orchestration_events.sequence > cursor` 升序分页，默认兜底轮询 `250 ms`（可配置最高 `1000 ms`）；游标记录数据库世代、来源 `sequence`、事件锚点与已终结尝试 `terminalTimes`（重同步与 `superseded` 路径均保留历史终态去重记忆）。

### 2.1 已锁定真源字段映射（T3 Code 0.1.13 · W1-02 实测通过）
- `source`：固定 `agent-primary`（`probe()` 报告 `T3 Code (Beta) 0.1.13`）。
- `projectId` / `runId` / `attempt`：`project_id`（通过 `thread_id` 关联，存储主键与防重仍统一使用 SHA-256 不透明 ID）、运行事件 `payload.id`、`payload.activeAttemptId` 关联尝试投影取得 `attemptOrdinal`；字段缺失或投影落后时保持未知待对账。
- `projectName` / `taskTitle`（**变更点 1 · 家庭工作室直显**）：直接读取 `projection_projects.title`（项目名称）与 `orchestration_v2_projection_threads.title`（任务/线程标题），经控制字符清洗与显示长度截断后展示在 `/desk`、`/console` 与飞书通知中；支持通过本地项目别名覆盖 `projectName`。
- `modelProvider` / `modelId`（**V0.6 · 任务模型图标**）：直接读取运行级 `payload_json.providerInstanceId` 与 `payload_json.modelSelection.model`（严禁静默回退到线程当前 `default_provider`，因实测 35/130 条运行与线程当前默认模型不同）；品牌图标按 `modelId` 优先映射（支持 `antigravity / claude-opus-5-5` 映射为 Claude），`/desk` 与 `/console` 展示品牌 SVG 图标，飞书纯文本通知附带轻量 Emoji（`✨` Gemini / `🧠` Codex / `🟠` Claude / `⚡` Grok / `🐋` DeepSeek / `🤖` 未知）。
- **右侧可切换多面板与模型用量/配额（V0.6）**：
  - `/desk` 右侧卡片升级为插件化面板槽（默认启用「主机资源」与「模型用量与期限」，预留 V1.0「智能家居」槽位），支持自动轮播（默认 15s）、锁定当前面板、键盘 `←`/`→` 切换与原生 `AI Desk.app` 菜单栏切换；
  - 独立低频只读采样器（默认 60s 周期，严禁阻塞 `agent-watcher`）：从 `~/.t3/caches/<instanceId>.json` 只读解析 Codex 配额窗口（`usedPercent` / `remainingPercent` / `windowMinutes` / `resetAt`，过期显式标 `stale`），从 `~/.t3/userdata/usage-scan-cache-v17.json` 与 `usage-model-rates.json` 聚合本地今日/近 7 天已观测 Token 与费用（`Asia/Shanghai`）；对无本地官方余量源的厂商（Grok / Antigravity / OpenCode-DeepSeek）严格标注「余量/期限不可读」，严禁伪造余量。
- `type`：首次可信 `running` → `task.started`；运行级 `completed` → `task.completed`；运行级 `failed` → `task.failed`（允许直接失败）；`interrupted` → `task.updated`（退出活动数，不推送）；单步 `tool_call`/`command_execution` 失败不触发运行级失败。
- **排队与准备**：T3 的 `queued`、`preparing`、`starting` 归入 `pending` 快照状态。轮询读过这些事件后推进来源游标，待明确运行再纳入活动数。
- `sourceTime` / `observedAt`：`startedAt` / 首次运行终态 `completedAt`（UTC ISO 8601 毫秒）作为候选 `T0`，`observedAt` 记录采集器首次读到该事件的 UTC 时间；同一尝试的后续重复终态事件保留首次 `sourceTime` 并抑制二次通知。
- `summary`：优先使用“项目名称（`projectName` 或本地别名，缺失时回退 12 位短 ID）+ 任务标题（`taskTitle`，缺失时回退 12 位短运行号）+ 固定状态短句”；`workspace_root` 原始文件路径、提示词正文、源码与原始命令输出仍严禁进入查询或响应；仅经白名单校验的 `failure.class`/`failure.code` 可细化短原因（当前 0.1.13 失败载荷无 `failure` 对象，默认输出“任务失败”）。

---

## 3. 状态判定、展示优先级与时间初值

### 3.1 状态机规则
- **待机（`idle`）**：来源健康且完整快照无活动任务；副屏显示最后观测时间；不发通知。
- **运行中（`running`）**：可信开始记录或当前快照明确运行；显示项目、任务与基于可信开始时间的运行时长；默认不发手机通知。
- **完成（`completed`）**：同一 `attempt` 收到明确成功终态；副屏使用待机色系短暂突出展示，**生成 1 条完成通知**。
- **失败（`failed`）**：同一 `attempt` 收到明确失败终态（**允许未先进入 `running` 即直接进入 `failed`**）；副屏使用告警色系展示短原因（活动任务数仍单独显示），**生成 1 条失败通知**。
- **中断（`interrupted`）**：运行被人工中止或显式中断；退出活动任务计数并在副屏显示中断状态，**不触发完成或失败手机推送**（通过 `task.updated` 传递状态语义）。
- **来源异常 / 未知（`stale` / `unknown` / `offline`）**：源失联、权限被撤销、格式不可解析或副屏连接超时时，**保留上次观测与任务并冻结任务计时**，显式标记过期/未知/离线。保留的活动任务数显示为「上次运行」，**严禁推断任务为完成或失败**。
- **乱序与重放保护**：已达终态（`completed` / `failed`）的 `(source, projectId, runId, attempt)` 不得被晚到的 `running` 覆盖；即使源平台对同一尝试产生带新 `event_id` 的后续终态更新，也不得重复建立业务通知（按 `(source, projectId, runId, attempt, terminalState)` 幂等限次）；同一运行的新尝试须使用经证实的新 `attempt`。

### 3.2 副屏展示优先级
`来源失联 / 未知` > `新失败告警` > `活动任务` > `最近完成 / 待机`（同级多任务按最后可信状态变化时间倒序）。

### 3.3 时间参数初值（W1 实测后修订）
| 参数 | 初值 | 说明 |
| --- | --- | --- |
| 轮询备选周期 | `1s` | 仅在无事件订阅时启用，单飞不重入 |
| 读取器健康心跳 | `2s` | 日志无新增时依靠健康探测与快照核对判定源存活 |
| 数据过期阈值 | `6s` | 超过显示“过期”并冻结任务计时 |
| 来源离线阈值 | `15s` | 超过或明确断开显示“离线” |
| 终态突出展示窗口 | `15s` | 失败告警亦可在 `/console` 手动标为已读 |
| 主机 CPU/内存采样 | `2s` | 内存显示 `总内存 - 可用空闲内存` 及总量 |
| 主机磁盘采样 | `30s` | 指定数据卷已用与总量；不可读项显示 `—` |

---

## 4. SQLite 数据模型与事务一致性

4 张核心表：
1. `runs`：主键 `(source, projectId, runId, attempt)`，字段含 `state`、`sourceTime`、`lastObservedAt`、`summary`、`updatedAt`。
2. `events`：单调自增本地 `seq`、唯一约束 `eventKey`、`runKey`、`type`、`sourceTime`、`observedAt`、脱敏 `summary`、`schemaVersion`。
3. `source_offsets`：`source`、文件身份（inode/path hash）或订阅位点、最后完整行边界、上次成功快照时间。
4. `outbox`：唯一约束 `(eventKey, channel)`、`state`（`pending` / `sending` / `accepted` / `failed_retryable` / `failed_permanent` / `uncertain`）、`attempts`、`nextTryAt`、`providerAckAt`、`errorClass`。

**事务与恢复铁律**：
- 单事务原子写入顺序：`events` → `runs` → `outbox` → `source_offsets`；**仅在 SQLite 事务成功提交后再触发 `EventEmitter` 实时广播**。
- 磁盘满或事务失败时停止推进游标并上报存储异常，不得对外广播未落库事件。
- 首次接入先建基线，历史终态仅补齐视图不补发通知；重启从已提交游标续读，停机期间发生的可证终态补发时标注“延迟通知”。
- 日志截断/轮转先对账再切换新文件游标；半行保留至下次读齐。
- 默认事件保留期 `30 天`；清理任务不得删除仍有未完结 `outbox` 或在近期防重窗口内的记录。

---

## 5. 内部事件格式与 HTTP / WS 接口契约

### 5.1 归一化事件载荷（`schemaVersion: 1`）
```json
{
  "schemaVersion": 1,
  "seq": 184,
  "type": "task.failed",
  "source": "agent-primary",
  "projectId": "ai-desk",
  "runId": "example-17",
  "attempt": 1,
  "sourceTime": "2026-12-01T03:12:04.100Z",
  "observedAt": "2026-12-01T03:12:04.620Z",
  "summary": "契约测试任务失败"
}
```
事件类型基线：`task.started`、`task.updated`、`task.completed`、`task.failed`、`source.health`、`notify.delivery`。

### 5.2 接口清单
| 入口 | 契约 | 故障与安全约定 |
| --- | --- | --- |
| `GET /api/v1/desk` | 返回同一快照的 `seq`、活动任务数、重点任务、主机指标、分项健康、新鲜度与最新提醒 | 单项缺失返回 `null` 及原因，其余栏目照常返回 |
| `GET /api/v1/events?after=<seq>` | 返回授权范围内按 `seq` 递增的一页事件与后继游标 | 游标早于保留窗口时返回需全量重同步标记 |
| `WS /api/v1/stream?after=<seq>` | 先订阅实时缓冲、再补齐持久事件并按 `seq` 去重；主机指标仅推最新值 | 断线冻结最后观测并退避重连，重连后先补事件再核对快照活动数 |
| `GET /api/v1/health` | 返回服务、SQLite、采集器、通知通道分项状态与上次成功时间 | 局部故障标注具体组件；严禁回显路径、令牌或 Webhook |
| `POST /api/v1/notify/test` | 本地 `/console` 经用户确认后发送带“测试”标记的通知，返回诊断 ID | 强制本机管理会话、同源 `Origin` 校验与限流；不计入任务验收 |

---

## 6. 通知投递与 5 秒时延预算

- 手机通知即时报告主任务终态，每个 T3 运行默认最多一条；可识别的子任务、已被取代的尝试和已知额度续接前的失败只留在本地事件。同一运行出现新尝试或更新的有效终态时，废弃待发或可安全重试的旧通知。已发起且结果未定、已受理或受理状态未知的记录保留，后续终态继续更新本地历史；**唯一例外（NOTIFY-02）**：当旧记录为 `failed` 终态且处于 `uncertain`（含已核对），而同一运行更高 `attempt` 转为 `completed` 终态（关键状态反转）时，保留原 `uncertain` 审计记录的同时放行最多 1 条 `completed` 通知（同终态重试、`completed` 后再转其他终态、或已有非 `failed/uncertain` 投递记录时均继续拦截）。父子关系来自 T3 登记或明确的委派标记。主任务正文可附子任务的完成、失败及其他状态数量。推送时间按每次实际尝试使用北京时间，延迟补发额外显示任务结束时间。
- **分段预算**（定位瓶颈用，非实测承诺）：
  - `T0 → T1`（源终态发现并落库）：`≤ 1.0s`
  - `T1 → T2`（广播并渲染到副屏）：`≤ 0.3s`
  - `T1 → T3`（首次发出到服务商受理）：`≤ 0.7s`
  - `T3 → T4`（服务商到手机锁屏可见）：`≤ 3.0s`
  - 总计：`T4 - T0 ≤ 5.0s`。
- **重试与不确定语义**：
  - 限流/瞬态故障按退避重试并尊重渠道 `Retry-After` 与上限；鉴权错误立即暂停通道并上报；
  - 请求可能已发出但响应丢失（或进程在 `sending` 中重启）标为 `uncertain`：仅在渠道支持可信幂等键时自动重发，否则等待人工核对，严禁盲目重复轰炸。

---

## 7. 本地安全与脱敏红线

1. 服务默认仅监听 `127.0.0.1`，不向局域网或公网暴露写入口。
2. 推送与家居凭据/令牌（飞书 Webhook/签名密钥、Home Assistant Base URL 与 Long-Lived Access Token）仅存 macOS Keychain；SQLite、仓库、浏览器响应与日志中均不得出现明文密钥、Token 或凭据 URL。
3. 返回给 `/desk`、`/console` 与手机推送的项目展示信息允许直接显示清洗后的项目名称（`projectName`）与任务标题（`taskTitle`），但仍严禁泄露 `workspace_root` 等原始文件路径、用户提示词正文、源码片段、访问凭据与原始命令输出。
4. 浏览器写接口（如 `POST /api/v1/notify/test`、告警标为已读、`POST /api/v1/home/action`）必须校验同源 `Origin`、本地管理会话（Bearer Token）与服务端限流。
5. 可选局域网 HTTPS 控制台单独监听指定的私网 IPv4。可使用固定地址，或配置 `AI_DESK_LAN_INTERFACE` 与证书 SAN 中的 `AI_DESK_LAN_MDNS_HOST`，用该网口的唯一私网 IPv4 监听，并按约 5 秒检查地址变化。网口失联、地址冲突或 TLS 启动异常时，本机回环服务继续运行。地址变动时关闭旧监听及其活动连接。局域网登录采用单管理员用户名与密码（`scrypt` 随机加盐哈希存 macOS Keychain `com.ai-desk.lan-auth` / `admin`，严禁明文保存或回显，不再在局域网输入 64 位令牌），未配置账号时默认 fail-closed（`503 lan_auth_not_configured`）；会话 Cookie 仅在 SQLite `lan_sessions` 表保存 SHA-256 摘要（默认 30 天持久会话，不选保持登录时 12 小时），服务重启可保持登录，修改密码或主动退出时立即作废旧会话并断开活动 WebSocket。
6. 语音壳体可在 `~/.ai-desk/logs/voice-diag.jsonl`（逐级校验目录属主并拒绝符号链接、`0600` 常规文件、2 MiB 轮转且轮转失败即停写）写入只读结构化诊断日志用于排查收音与吞字问题；**绝不落盘任何转写正文**（仅记录字符长度、状态机事件、分段起止时序与错误码），且不暴露给浏览器接口或手机推送。

---

## 8. V1.0 Phase A（W5～W6 · Home Assistant 家居与 L0～L4 权限中枢契约）

### 8.1 权限分级与不可绕过红线（服务端强制执行）
| 级别 | 范围 | 服务端强制规则 |
| --- | --- | --- |
| `L0` | 只读查询 | 读取已接入 HA 的家居区域、允许发现的实体状态、白名单设备能力、HA 健康与审计记录 |
| `L1` | 预授权普通灯光（`light`） | 仅放行白名单内灯光 `turn_on` / `turn_off` / `set_brightness(0..100)` |
| `L2` | 空调（`climate`）与窗帘（`cover`） | 仅放行白名单内实体；空调校验模式在实体 `supportedHvacModes` 内、温度在 `[max(16, minTemp), min(30, maxTemp)]` 安全区间内；窗帘 `set_position(0..100)` 校验 `supportsPosition`；实体 `unavailable`/`unknown` 一律拦截 |
| `L3` | Windows 受控正常关机（Phase B） | 逐次人工确认并拦截活动任务/本地会话/过期状态 |
| `L4` | 门锁、安防、燃气阀、高风险电热设备 | **硬禁止**：任何 `lock.*`、`alarm_control_panel.*`、`valve.*` 或名称/设备类命中门锁/燃气/电热红线的实体即使被误配进白名单也必须由服务端拒绝（`403 forbidden_l4_device`） |

### 8.2 Home Assistant 适配与三阶段回读审计（`apps/server/adapters/ha-client`）
- 凭据仅存 macOS Keychain（service `com.ai-desk.ha`，accounts `base-url` 与 `access-token`）；`base-url` 仅允许本机回环或局域网私网地址（`127.0.0.1` / `localhost` / `10.x` / `172.16-31.x` / `192.168.x` / `*.local`），禁止公网 SSRF 与重定向跟随（`redirect: "error"`）。
- 设备白名单由本机配置文件（默认 `~/.ai-desk/home-entities.json`）显式声明 `entityId`、`alias`、`room`、`category`（`light` / `climate` / `cover`）与 `readback`（`confirmed` / `unconfirmed_ir`）。
- **全屋只读目录（H02-01）**随现有状态轮询自动发现。轮询 `/api/states`，通过服务端固定的 `/api/template` 只读模板读取 HA 区域名和成员。区域未配置、无法读取或无法可靠归属时实体保持 `area: null`，禁止按名称猜测。区域目录取用 L0 权限，自动发现实体不会获得控制授权。
- `SmartHomeSnapshot.inventory` 可选，含 `areas` 和 `entities`。只发现 `light`、`climate`、`cover`、`switch`、`fan`、`humidifier`、`media_player`、`vacuum`、`sensor` 和 `binary_sensor`，通过现有 L4 策略过滤实体 ID、设备类和名称。仅投影脱敏名称、区域、类型、可用性、已知状态和白名单单位的数值特性。原始属性和自由文本状态留在 HA 适配器内。HA 失联时保留上一次目录并标记实体不可用。
- `/desk` 智能家居面板按区域展示可用整机的名称与工作状态；详情与滚动交互见 §9.7。现有 `/console` 受控设备区继续使用控制白名单。语音查询支持按区域、设备名称或类型查目录，概览给出准确计数，离线或连接异常时说明无法确认当前状态。
- 动作执行三阶段记录：`requestedAt`（用户请求）→ `haAcceptedAt`（HA 服务受理）→ `confirmedAt`（回读确认）；单向红外或无回读设备返回 `outcome: "accepted_unconfirmed"`（文案「已发送，设备状态未确认」），不得伪装为已确认。
- 接口扩展：
  - `GET /api/v1/home`：返回脱敏后的 `SmartHomeSnapshot`（不含 HA URL / Token / 本地路径）；
  - `GET /api/v1/home/connection`：控制台管理员会话鉴权（`writeAccess(request, true)`，`Cache-Control: no-store`），返回 `{ baseUrl: string | null, accessTokenConfigured: boolean }`（仅返回已校验规范化的私网地址与令牌配置状态，绝不返回 `access-token` 明文）；
  - `POST /api/v1/home/connection`：控制台写鉴权与限流（同源 `Origin` + 管理员令牌 + 限流，`Cache-Control: no-store`），接受 `{ baseUrl: string }`，经私网/回环/`*.local` 校验与规范化后写入 macOS Keychain（`com.ai-desk.ha` / `base-url`），变更地址时清除旧连接缓存并立即触发重连采样，返回更新后的 `{ baseUrl, accessTokenConfigured }`；
  - `POST /api/v1/home/action`：执行经 L0～L4 策略与能力校验的 `L1`/`L2` 动作，写入脱敏 `home.action` 审计事件并通过 WS 广播；
  - `GET /api/v1/desk` 新增可选 `home?: SmartHomeSnapshot`；`WS /api/v1/stream` 新增 `{ kind: "home", home }`；
  - `/desk` 右侧多面板注册表启用第 3 面板 `smart_home`（「智能家居」），`AI Desk.app` 菜单栏同步支持锁定/切换。

---

## 9. V1.1（优先阶段 · 语音交互、唤醒词与大模型对话中枢契约）

> 计划调整（2026-12-03）：Home Assistant 实体部署与摄像头 Phase B 顺延，优先接入本机外接 USB 麦克风（实机已确认 `UGREEN USB MIC-CM769` + `Mac mini扬声器`）与 Apple Silicon 原生离线语音引擎，打通「免手唤醒 / 快捷键说话 → 本地离线中文识别 → 大模型多轮对话与本地工具调用 → 原生 TTS 播报」。

### 9.1 端侧采集、唤醒与防回声（`apps/desk-shell`）
- **双触发模式**：
  - **免手语音唤醒**：常驻使用 `AVAudioEngine` + `SFSpeechRecognizer(locale: "zh-CN")`（`requiresOnDeviceRecognition = true`，~45s 无缝滚转规避 60s 限制），默认主唤醒词「你好小桌」，也可在句首直接称呼「小桌」（兼容「小桌小桌」「嘿小桌」「你好小卓」「小卓小卓」「你好小左」「AI Desk」，支持 `AI_DESK_WAKE_WORDS` 覆盖），支持一步直达（如「你好小桌，现在有什么任务」自动剥离唤醒词前缀）。
  - **快捷键说话与静音**：支持快捷键立即说话（`⌘⇧Space`）与一键静音开关（`⌘⇧M`，关闭后立即释放 `AVAudioEngine` 音频采集并上报 `muted`）。
- **静默端点与防自听回声**：
  - 明确收尾的问句在转写停更 `0.95s` 后可提交，一般文字等待 `1.55s`，两个字以内等待 `2s`。本地输入音量仍较高时最多多等 `0.65s`，音频留在内存，单轮最长 `25s`。
  - 单独唤醒先等待 `280ms`。麦克风近期有声音时，可以再等最多三次，每次 `240ms`。检测到命令正文时取消唤醒应答，否则播一次「我在，请说」。仅识别到唤醒称呼、同音短片段、应答回声或空结果时，撤销上一版问题候选和静默提交计时。有内容的问题可以紧随唤醒词连说。等待默认 `8s`，无有效输入时静默回到待命。副屏区分快捷键没听清、回复超时和暂时无法回复。
  - ASR 错误未携带转写时保留上一版正文候选，携带转写时按同样的修订规则处理。识别任务意外结束、音频配置变更或引擎中断时，已有的有效正文提交一次。无正文时在原唤醒窗口内重建采集，沿用应答状态和截止时间。会话切换时保持音频引擎运行，使用硬件时钟对齐最近约 `650ms` 的本机内存音频，在替换识别任务时补交有效采样。播报与备忘会话隔离其音频。旧识别任务的回调随任务替换失效。
  - 免手唤醒开启且权限可用时，准备回复及播报期间使用端侧播放控制识别。使用「小桌闭嘴」「小桌停止说话」「小桌别说」结束播报，或放弃正在等待的语音回复。使用「小桌暂停」「小桌继续」暂停和恢复当前播报。播报控制口令要求以「小桌」开头。播报识别的音频和转写留在端侧，识别候选与当前播放位置附近的文本比对以过滤回声。macOS 系统音色使用合成器报告的字词位置，Edge 音色从音频进度估算。暂停最多 `60s`，到时结束本轮播报。新响铃会结束暂停并开始提醒。播报结束后保留回声保护延时，快捷键和菜单也可打断。
- **权限诚实态**：`micPermission` 与 `speechPermission` 如实上报 `granted` / `denied` / `not_determined` / `unavailable`，未授权时严禁伪装成正常监听。

### 9.2 对话大脑、凭据安全与工具边界（`apps/server`）
- **凭据隔离**：LLM 凭据仅存 macOS Keychain（service `com.ai-desk.voice-llm`，accounts `api-key`、`base-url`、`model`；默认推荐 DeepSeek `https://api.deepseek.com/v1` + `deepseek-chat`，支持任意 OpenAI 兼容 HTTPS 端点或本机回环 `http://127.0.0.1` / `localhost` 端点如 Ollama，拒绝公网明文 HTTP 与重定向 `redirect: "error"`）；提供 `pnpm --filter @ai-desk/server voice:keychain`（stdin `security -i` 写入，零明文命令行参数）。
- **回环写鉴权**：
  - 浏览器 `/console` 调用 `POST /api/v1/voice/turn`、`POST /api/v1/voice/clear` 必须校验同源 `Origin` + Bearer `adminToken` + 限流；
  - 原生 `AI Desk.app`（无 `Origin` 头）使用服务端自动生成的 `0600` 本地桥接令牌文件 `~/.ai-desk/voice-bridge.token`（`Authorization: Bearer <token>`，`timingSafeEqual` 校验，严禁暴露给浏览器、SQLite 或 plist）。
- **多轮对话与严格工具白名单**：
  - 保留最近 20 轮内存多轮上下文（支持 `/api/v1/voice/clear` 清空）；
  - 仅暴露脱敏安全的本地工具：`get_desk_status`（研发任务与 T3 Code 进程状态）、`get_host_metrics`、`get_model_usage`、`get_smart_home_status`、`switch_desk_panel`（`host_metrics` / `model_usage` / `smart_home` / `next` / `auto`）与 `control_smart_home`（强制经由同一套 L0～L4 策略引擎，**语音严禁暴露或执行 L3 关机与 L4 门锁/安防/燃气/电热**）；
  - 发送给外部 LLM 的工具输出必须已脱敏（不含 `workspace_root`、原始提示词、源码、凭据与原始命令输出）；
  - **离线/未配置降级**：未配置 LLM Key 或远端不可达时，高频本地确定性语音指令（查任务/状态、T3 Code 开关、主机资源、模型用量、切换副屏面板、当前时间）仍可离线零延迟作答，其余自由对话诚实提示配置模型凭据。

### 9.3 接口与实时流扩展
- `GET /api/v1/voice`：返回脱敏 `VoiceSnapshot`（绝不含 API Key、Base URL、bridge token 或本地路径）；
- `POST /api/v1/voice/state` 接收 `AI Desk.app` 上报的语音状态、权限、麦克风名称与普通语音实时字幕。原生端以 250 毫秒间隔合并普通增量，状态切换立即上报。省略 `liveTranscript` 保留当前字幕，显式 `null` 清空，服务将脱敏快照通过 HTTP 和 WebSocket 发布。备忘会话按 §10.1 清空字幕。
- `POST /api/v1/voice/turn`：处理一次语音/控制台对话，执行 LLM 对话或本地降级并写入脱敏 `voice.turn` 审计事件后广播，返回 `{ ok, turn, replyText, speechText, panelCommand? }`；
- `POST /api/v1/voice/clear`：清空多轮对话上下文；
- `GET /api/v1/desk` 新增可选 `voice?: VoiceSnapshot`；`GET /api/v1/health` 可选新增 `components.voice`（不拉低核心研发 `overall`）；`WS /api/v1/stream` 新增 `{ kind: "voice", voice }` 与 `{ kind: "panel_command", command }`。

### 9.4 拟人音色（Edge Neural TTS）、零延迟唤醒应答与长期记忆系统（V1.1 体验升级）

- 对正文已确定的长回复，Edge 可先合成并播放独立首句，同时合成余文；中止会取消剩余播报，后续音频失败时按剩余文字回退到本机音色。播放前为选定音频输出留出短启动时间。普通语音回复播报中，可以单独说「小桌，听我说」，等提示进入聆听后继续说。口令在本机识别并过滤自身播报。自动接话八秒内允许无正文的识别任务按原截止时间恢复。播报删除开头独立的「嗯」，对「重复」「重要」等已知读音用同音字提示合成器，显示和历史保留原文。真实扬声器首音节和收益仍需录音验收。
- **免费神经拟人 TTS 与热连接**：
  - 服务端内置纯 TypeScript `EdgeTtsService`（`Sec-MS-GEC v2` 握手、时钟偏移自动修正、持久化预热 WebSocket 长连接），支持切换 **`zh-CN-XiaoxiaoNeural`（晓晓，默认）** 与 **`zh-CN-YunxiNeural`（云希）**；
  - `POST /api/v1/voice/tts`（回环 + `voiceWriteAccess` 鉴权）输出 `audio/mpeg` 供 `AI Desk.app` 经 `AVAudioPlayer` 播放，异常/断网时端侧无缝回落 macOS `AVSpeechSynthesizer`；
  - `GET /api/v1/voice` 的 `wakeTtsVoice` 提供唤醒应答音色。最近一次全局音色选择或「其他」角色音色改动决定应答音色，其他角色各自按原设置播报。旧设置优先使用已改过的「其他」音色，否则沿用全局音色。
  - 端侧在启动、系统唤醒后和运行期间后台同步音色，从回环 `GET /api/v1/voice/wake-audio?index=1&voice=<音色>` 预取固定提示 MP3。该接口保留 `index=0..2` 用法，未命中时返回 `204`，后台预热仅合成固定语句。唤醒时直接使用已下载且音色匹配的音频。选择 macOS 中文声、缓存缺失或音频无法启动时，立即使用本机合成。预取只发送索引和音色，播放与收音不等待网络。
  - 缓存应答在播放中解码失败时，清除对应缓存。在原唤醒窗口内仍等待正文时，最多回退到本机合成一次。主动停止应答会使旧播放器回调失效。
- **三层个人记忆系统（SQLite 持久化）**：
  - 在 `desk.sqlite` 增设 `voice_memories` 表（`preference` / `fact` / `note`，最多 100 条，严格拒绝写入密钥/Token/原始路径）与 `voice_settings` 表（持久化 `ttsVoice`）；
  - 为大模型新增白名单工具：`remember_memory`、`forget_memory`、`list_memories` 与 `set_voice_persona`；每轮对话自动将已保存的长期记忆注入系统提示词；
  - 暴露 `GET /api/v1/voice/memories`、`POST /api/v1/voice/memories`、`DELETE /api/v1/voice/memories/:id` 与 `POST /api/v1/voice/settings`，在 `/console` 提供可视化音色切换与记忆增删管理。

### 9.5 语音闹钟与时间提醒（V1.1-08～V1.1-10）
- **持久化存储与精确调度（`apps/server`）**：
  - 在 `desk.sqlite` 增设 `voice_reminders` 表（`id`、`kind: "alarm" | "reminder"`、`label`、`fireAt`、`status: "scheduled" | "ringing" | "acknowledged" | "expired" | "cancelled"`、`repeatIntervalSec`、`maxRepeats`、`ringCount`、`nextRingAt`、`lastRingAt`、`acknowledgedAt`、`ackReason`、`source`、`createdAt`、`updatedAt`），有效待响/响铃上限 50 条；
  - 服务端 1s 单飞调度器按 UTC 时间戳触发提醒：首次到点置为 `ringing`、`ringCount = 1`、`nextRingAt = now + repeatIntervalSec`；之后在未收到应答前每隔 `repeatIntervalSec`（默认 **15 秒**，范围 `5..120`）递进 `ringCount`，直至第 `maxRepeats`（默认 **10 次**，范围 `1..20`）播报后经过最后一个间隔仍无应答，自动置为 `expired`（`ackReason = "max_repeats_reached"`）停止；
  - 停机错过保护：重启时对已过期超过 10 分钟的 `scheduled`/`ringing` 条目直接标为 `expired`（`ackReason = "missed_offline"`），避免隔夜误响；
  - 新增 4 个白名单工具（总计 16 项）：`set_reminder`、`list_reminders`、`cancel_reminder`、`ack_reminder`，并在系统提示词中注入精确的当前北京时间（`Asia/Shanghai` + 星期几），同时保留离线中文自然语言解析兜底；
  - 暴露回环路由：`GET /api/v1/voice/reminders`、`POST /api/v1/voice/reminders`、`POST /api/v1/voice/reminders/:id/ack`、`POST /api/v1/voice/reminders/ack-all`、`DELETE /api/v1/voice/reminders/:id`（写入口全部走 `voiceWriteAccess` + 限流），并通过 `VoiceSnapshot`（`activeRemindersCount`、`nextReminder`、`ringingReminder`）经 `WS /api/v1/stream` 实时同步。
- **循环播报与免唤醒应答（`apps/desk-shell` + `/desk` + `/console`）**：
  - `AI Desk.app` 监听活跃响铃，按 `(id, ringCount)` 严格去重，每轮切至端侧播放控制识别 → 播放轻提示音 + 当前 Edge Neural 音色播报提醒内容（失败无缝回落本地语音）→ 等待 250ms 防回声后自动开启**免唤醒应答监听窗**；
  - 响铃期间用户直接说出应答词（如「知道了」「好的」「收到」「停」「停止」「关闭」「取消」「别响了」「我醒了」「OK」等）、喊唤醒词、点击菜单栏「停止当前闹钟/提醒」或点击 `/console` 停止按钮，均立即停播并调用 `ack-all` 结束提醒；
  - `/desk` 响铃时顶部呈现醒目脉冲提醒横幅（显示第 `N/10` 次与标题），平时轻量提示下一条提醒时间；`/console` 提供新建闹钟/倒计时、响铃一键停止与待响/历史列表管理。

### 9.6 `AI Desk.app` 持久化本机代码签名（免重复麦克风/语音授权）
- `apps/desk-shell/setup-signing.sh` 在用户登录钥匙串一次性生成并信任 10 年期本机自签名 Code Signing 证书（默认 CN：`AI Desk Local Code Signer`），私钥仅存 macOS Keychain，严禁写入仓库或日志；
- `apps/desk-shell/build.sh` 自动检测该证书并使用固定证书指纹的 Designated Requirement 签名（`designated => identifier "com.mofu-wxg.ai-desk.shell" and certificate leaf = H"<sha1>"`），彻底消除每次重编译因 `cdhash` 变化导致的 macOS TCC 麦克风与语音识别权限重置；未初始化证书时平滑降级 ad-hoc 并给出提示。

### 9.7 副屏设备概览、语音详情与角色（H02-02）

- 只读设备目录新增可选 `inventory.devices: HomeInventoryDevice[]`。每项为 `{ id, alias, area: string | null, entityIds: string[], available: boolean, activity: "idle" | "working" | "fault" | null }`。id 为本地不透明键。按 HA 登记的物理设备归并，组件保留在 entities 中。可独立辨识的整机可单列，归属不明的部件仅供查询。概览显示可用设备，以主空调实体的模式、整机活动、可用读数为状态依据。红线与权限沿用 §8.2。
- `DeskRole = "resources" | "work" | "home" | "other"`，`DeskRoleVoice = VoiceTtsVoiceId | "macos"`。内置形象以四个角色 ID 命名。默认资源用 macOS 中文声，研发用云希，家居和其他用晓晓。每轮按实际问题或工具确定角色，返回的 `VoiceTurnResponse.roleVoice?` 专供该轮端侧播报。旧客户端仍可沿用全局声音。
- `VoiceSnapshot.deskPreferences?: DeskPreferences` 包含 `bubbleSeconds`（8，2～120）、`detailSeconds`（20，5～300）、`scrollSecondsPerRow`（2，0.5～10）、`bubbleMotion`（true）和 `roles: Record<DeskRole,{avatar: DeskRole | "custom", voice: DeskRoleVoice, avatarRevision?: string}>`。GET /api/v1/voice 返回快照。POST /api/v1/voice/desk-preferences 接受部分更新，roles 按角色和已提供字段合并。POST /api/v1/voice/avatars/:role 接受 JSON { dataUrl } 的 PNG/WebP 小图，验证后选择自定义形象；GET 同路径返回图片，revision 用作缓存版本。写操作沿用控制台鉴权与限流。
- `VoiceTurnRecord.presentation?` 为 `{ role: DeskRole, bubbleAnswer: string, detail?: { title: string, rows: Array<{label: string,value: string}>, sampledAt: string | null }, scrollCommand?: "pause" | "resume" | "back" }`。显示与播报采用同一轮结果。家居详情按已确认设备查相关字段，支持紧邻的「它」追问；同名且无法消歧时询问区域。长详情须完整展示，可分段获取。普通设备列表和详情均可纵向滚动，首尾各停两秒，详情至少展示一遍再自动返回。
- 左侧状态标题旁固定展示一个角色。待机、聆听、思考、播报、完成及异常对应不同表情。已上传形象同样占用这个位置。气泡保留最近一轮的问题和回复，接话提示来自原生麦克风状态。问题一行、回答两行，优先保留结论、数值与单位。轻微上浮一次，播报结束后计时，无播报的控制台对话从结果到达计时。新轮替换旧轮。语音和控制台均能调整时长、速度、动画和角色绑定，设置在重启后恢复。

### 9.8 控制台唤醒词和设备授权（H02-03）

- `GET /api/v1/voice/wake-words` 返回 `{words:string[]}`。`POST` 同一路径接受 `{words:string[]}`，以 SQLite 持久化并返回保存后的同一结构。写入口须使用控制台同源与管理员令牌。侧边应用在空闲时同步生效。最多 16 条，单条 2～32 个字母、数字、组合符或空格，去重。空列表恢复 App 自带及启动配置的词表。自定义词追加到该词表，播报控制口令使用 §9.1 的固定前缀。
- `GET /api/v1/home/allowlist` 返回 `{entries: HomeAllowlistEntry[]}`。`POST` 同一路径接受 `{operation:"add", entityId, alias, room, readback}` 或 `{operation:"remove", entityId}`，成功返回 `{entries}`。两个入口使用控制台同源鉴权和管理员令牌（GET 可过同源校验的浏览器请求）。`HomeAllowlistEntry = {entityId:string, alias:string, room:string, category:HomeDeviceCategory, readback:HomeReadbackMode, blocked?:true}`。界面从已发现目录选择实体，以名称、区域和回读方式确认。旧授权被实时安全策略封禁时，管理员可通过占位条目撤销授权。
- 使用现有本机授权 JSON，保留旧条目。添加仅接受当前 HA 目录中可用且经过安全检查的 `light`、`climate`、`cover`，类别由服务端确定。L4 拒绝添加。撤销在写成功后即生效，配置修改与控制动作不得交叠。原文件失效时报告错误，保存使用同目录原子替换。授权操作本身只更新配置，一切设备动作走 §8.2。

- 本机原生语音可说「把设备名称加入白名单」或「把设备名称从白名单移除」。服务端从实时目录或已授权条目解析唯一设备，复述房间、名称、操作及三个随机数字。在 45 秒内用原生麦克风另说一轮「确认白名单」加对应数字后才写入。说「取消」、收到错误数字、开始其他本机语音轮次或重启即失效。一次确认只使用一次。浏览器和模型不能代替确认；麦克风确认不做声纹识别。
- 确认时重新校验待加入实体的身份、状态与安全规则，移除时核对已确认条目仍未变化。空调语音新增默认标记回读未确认，灯光及窗帘沿用 HA 状态回读。白名单变更不向 HA 发送设备控制，控制台认证与 L4 封禁沿用原规则。语音历史记录处理结果，白名单交互不进入模型上下文。

### 9.9 家居语音统计与设备检索（H02-04）

- 单轮使用同一份 Home Assistant 快照。整机、实体与控制白名单分开统计，响应区分范围总数、符合筛选条件的项数、有可用数据、不可用和未知。使用 HA 明确的连接证据判断在线或离线。无证据、证据冲突、采样超过 35 秒或 HA 读取失败时说明无法确认当前状态。
- 明确的空调状态查询走只读路径。查询所有空调时逐台报送，查询单台时使用匹配实体的开关或模式。设定模式与 HA 上报的实际工作动作分别展示和播报。副屏设备概览优先展示已知模式、工作状态或可用读数。
- 刚发送且尚未回读确认的指令，可在目标明确的开关状态追问中单独回读一次。单实体回读不得推进全屋采样时间；回读前后的状态不能混在控制动作的回复里。
- 整机的可用状态以主要功能实体为准。可选 `availabilityUnknown` 标记主要功能缺少状态证据。主实体明确不可用时，仍可单独查询该设备有数据的传感器。
- 设备检索使用 HA 区域、登记的原名、用户命名、品牌、型号及清洗后的 `ai_desk_aliases` 属性。目录可选字段 `inventory.devices[].aliases` 最多 8 条。只有明确报告连接状态的二值传感器才投影可选 `inventory.entities[].connected`。不同 HA 设备登记保持独立。打印机可通过类别、品牌和型号简称查询。
- 多个候选时播报可区分的名称或区域。用户可回复型号、区域或序号，选定后继续用「它」「刚才那台」查询同一条记录。墨粉余量取该设备的读数，累计卡纸数与当前是否卡纸分别回答。
- 本地能匹配时直接查询。其他家居查询可由模型生成工具筛选条件，播报和副屏的设备名、数量、状态和读数取自工具结果。沿用 §8.2 的只读数据策略和控制白名单。
- 对明确的家居控制指令，本轮没有控制结果时须明确告知未下发。只读查询结果和模型生成的文字不能充当控制回执。只有控制工具返回 Home Assistant 已受理时才可报告已发送，设备状态按实际回读确认。
- 原生小桌发送 `homeReceipts: true` 时，家居设备控制先返回简短下发回执。支持回读的操作返回可选 `homeReceiptIds`，原生应用使用本机桥令牌查询 `GET /api/v1/voice/home-receipts/:id`。受理后先说「已下发」，确认后再简短播报实际结果。未下发时简短告知，过期或没有回读证据时不得播报完成。确认播报避开聆听和提醒。
- 同一设备的新一轮指令在下发时使旧回执失效，控制台和场景也遵循此规则。同一轮内兼容的模式、温度等目标各自回读，后一步不覆盖前一步。原生应用只在能播报时获取确认文案，用户停止播报时清空待播回执。

### 9.10 默认天气城市

- 控制台「语音 → 默认天气城市」读写持久化设置。写入口沿用同源管理员鉴权和写限流，保存有效省市供下轮使用。未配置时默认上海，已设的旧启动参数 `AI_DESK_DEFAULT_CITY` 在可识别时仍可作为初始值。天气查询不再通过 IP 推断默认城市。
- 明确的天气问句直接调用天气工具。用户说出城市时优先查询该城市，查不到时明确说明。上海、烟台等城市先匹配本地省市目录。目录外城市仅接受远端搜索返回的同名城市。查询语句含未识别的时间或地点短语时交给普通对话处理。
- 明天、后天、周末、下周（含「下个周」「下星期」及具体星期几）、未来 1～14 天（含「未来一周」「未来两周」）等问法按北京时间解析。「下周」为下一自然周的周一至周日，「未来 N 天」从当天起算，单说星期几指最近一次该星期几（包含当天）。预报按日期匹配，优先使用覆盖全部所问日期的数据源，否则报告覆盖日期最多的单一数据源并注明缺失日期。逐日降水概率取当天已发布的最高值。只提供当前的空气质量。
- 天气优先查询已配置的和风天气，失败时依次尝试 Open-Meteo 和腾讯天气。各数据源只使用与请求城市及已知省份匹配的数据。Open-Meteo 空气质量使用 PM2.5 数值，和风天气可使用中国空气质量指数，两者均在回复中注明来源。和风天气的项目 API Host 和 API Key 由 `weather:keychain --set` 从标准输入读取 JSON，成对存入 macOS Keychain。

## 10. 备忘、家居场景与飞书交互

### 10.1 个人备忘（MEM-01）

- 服务通过 `AI_DESK_MEMO_VAULT`、`AI_DESK_MEMO_DIR` 和 `AI_DESK_MEMO_STAGING` 指定 Obsidian 库根、库内目标目录和库外暂存目录。三者必须已存在，使用无符号链接的绝对路径并位于同一卷。暂存目录由服务账号所有，权限为 `0700`。macOS 发布助手检查暂存目录、暂存正文和私有 SQLite 的权限时，要求无扩展 ACL 条目。ACL 检查失败时拒绝使用该对象。服务在暂存目录的私有 SQLite 中记录三个目录的 `dev/ino`，启动及保存时核对。更换目录需要为新组合配置独立的暂存目录。
- 控制台通过 `GET /api/v1/memos` 读取目录就绪状态和待确认草稿，通过 `POST /api/v1/memos` 新建空白草稿，通过 `POST /api/v1/memos/:id/save` 确认标题和正文。读取要求本地管理员令牌并检查请求提供的 Origin，写入额外要求同源 Origin 并限流。控制台展示草稿、有效期、保存结果和文件名。
- 在 macOS 原生语音菜单选择「口述备忘」，再说「记一条备忘」和正文。专用会话的转写增量留在设备端，完成后通过受桥接令牌保护的回环入口 `POST /api/v1/memos/voice` 送入草稿库。桥接响应和原生语音菜单只显示状态。
- 普通会话首次识别到以「记一条备忘」开头的字幕时，原生端立即清空字幕并停止转发该轮后续修订，直至离开聆听。服务对旧客户端的连续状态上报执行同样的隔离，覆盖随后进入思考状态时上报的转写和关联的原生通用语音请求。新一轮普通语音恢复字幕。通用语音入口拒绝以完整备忘口令开头的请求。口述正文进入专用草稿流程，待控制台确认后保存。普通「记住」仍走已有记忆能力。
- 每条草稿的有效期从创建起为 24 小时。最多保留 32 条待确认草稿及 128 条总记录，包含尚在有效期内的保存回执。标题上限 240 个 UTF-8 字节，正文上限 16,384 个 UTF-8 字节。原生端对清理后的口令和正文合计执行 500 个转写字符的上限，超限时提示分段录入。草稿 ID 为 16 字节随机值，文件名仅使用其 32 位小写十六进制串加 `.md`，构成一个路径段。
- 首次确认在 SQLite 提交中持久化草稿 ID、文件名、标题、正文和 Markdown 字节。之后以 `0600` 文件在库外暂存并同步落盘，经目录描述符执行同卷独占发布。已有文件、符号链接和其他硬链接冲突时保留原样。发布与确认记录之间中断时，使用同一草稿 ID、确认内容和暂存文件的 inode 找回已发布文件。有效期内的相同确认复用已保存文件名，修改已冻结的内容返回冲突。成功后清除暂存链接，启动和每 60 秒补清中断或过期的暂存文件及记录。
- 验证手写、口述修订、无需外部网络的本地保存、并发及重复确认、发布后中断恢复、链接和目录替换、目录不可写、macOS 扩展 ACL 拒绝，以及正文和路径在公开响应、飞书与模型请求中的隔离。普通字幕及口令出现后的修订覆盖原生上报、HTTP 快照和 WebSocket 推送。

### 10.2 工作和睡眠场景（SCENE-01）

- 启动时从 `AI_DESK_HOME_SCENES` 指向的本机 JSON 配置读取 `work`、`sleep`，每个场景配置 1～6 条按顺序执行的现有家居动作请求。控制台提供场景按钮和逐项结果，语音在本地识别「开启工作场景」「开启睡眠场景」等完整口令。未配置时说明原因，不根据设备名称猜测默认动作。
- 开始前校验全部步骤的白名单、动作及参数，任一步不符合 L1/L2 控制策略就零次执行。调温步骤还要求已知的 HA 温度单位。每步沿用家居动作入口做实时检查和审计，按结果报告确认、已发送待确认、跳过或失败，控制台显示已确认的设备回读。HA 失联或设备已不可控时标明原因。若某步的审计写入失败，保留已获得的实际回读，标记 `audit_unavailable` 并跳过其余步骤。语音记录仅在各步均受理且审计无异常时标为成功。
- 场景与单设备控制共用服务端执行互斥，冲突请求返回忙碌。重启后由用户重新触发，按第一步开始；服务不自动补发或回滚。测试覆盖无配置、离线、单向红外、并发、撤销权限及审计失败。

### 10.3 飞书通知人工核对（NOTIFY-01）

- `GET /api/v1/notify/uncertain` 在回环通过管理员会话返回最近 50 条未核对通知和未核对总数。列表只提供现有事件标识、脱敏摘要、终态、错误类别和进入结果未知状态的时间。旧记录从匹配的投递审计恢复时间，无证据时返回空值。管理入口不接受原生语音桥接令牌。
- `POST /api/v1/notify/uncertain/review` 接收 `eventKey`，沿用同源管理员鉴权和写限流。SQLite 在同一写事务内确认目标仍为 `uncertain` 并写入 `reviewed_at`；原投递结果保持为 `uncertain`。重复提交返回同一个核对时间，不执行投递。控制台刷新待核对列表与健康计数。
- 标为已核对表示用户已经查看飞书，原 `uncertain` 记录不再重发，操作不可撤销。健康面板只统计未核对记录。旧库迁移保留现有状态、次数和错误类别；已核对记录沿用 `uncertain` 保留与去重策略，继续占用该运行的投递名额，但按 NOTIFY-02 当原记录为 `failed` 终态且更高 `attempt` 转为 `completed` 时仍放行最多 1 条完成通知。验证旧库升级、投递结果未知、鉴权、重复提交、重启、状态反转放行与保留期边界。

### 10.4 飞书双向对话（FEISHU-01）

- 独立的自建应用接入以官方 SDK 的 WebSocket 长连接接收文本消息。应用凭据存 macOS Keychain，配置明确允许的租户、会话及发送者 `open_id`。群聊仅响应明确 @ 机器人且符合权限的消息。默认禁用，不需要公网写入口。
- 先接通只读任务查询和应用机器人回复。租户、会话、发送者白名单任一个缺失则保持禁用。持久化按用户消息 ID 去重，基于飞书消息创建时间保留 7 天，过期消息及其重放不再回复。长连接回调完成校验和入队后立即应答；查询结果只使用现有脱敏摘要。重复、越权、机器人自身或不支持的消息没有控制副作用。
- 后续如切换任务通知的发送方式，同一个 outbox 工作者仍使用 `channel = 'feishu'`，只选择 Webhook 或自建应用其中一个。发送中、已受理或结果未知行不能改走新方式重发。应用发送成功返回的消息 ID 只在既有会话内绑定一个确切目标。旧 Webhook 通知没有可用于绑定的消息 ID。
- 续接单独设计并默认关闭。已基于帮助与只读元数据核对 `t3 thread show` 和 `t3 thread send` CLI，真实受理回执、运行权限和忙碌线程处理仍需受控验证。启用时须收到同一授权用户在同一会话内的有效确认，并验证目标线程及运行权限。遇到超时或结果未知转人工核对。原平台的审批仍在原平台完成。
- 用隔离适配器验证收发、权限、关联、确认、断线和重放。另用实际自建应用验证群聊 @ 回复及私聊，确认消息收到、查询结果正确、一个原通知只能绑定正确线程。官方 SDK 参考 https://github.com/larksuite/node-sdk/blob/main/README.md ，事件与消息关联参考 https://open.feishu.cn/document/server-docs/im-v1/message/intro 。

---

## 11. V1.2（书桌双模式视觉感知与罗技 Brio 500/505 契约）

> 完整架构、算法与多模型研发计划见 [docs/ai-desk-v1.2/desk-vision-design.md](docs/ai-desk-v1.2/desk-vision-design.md)。

### 11.1 硬件、机位与音频边界
- 目标硬件为 **罗技 Brio 500 / Brio 505**（USB-C 直插 Mac mini M4，UVC 免驱，90° 广角，内置旋转物理隐私盖），固定安装于书桌侧前方 `30°～45°`、桌面高 `35～45 cm`、俯角 `10°～15°`，免动镜头同时覆盖抬头看屏与低头伏案区域，禁用云台/自动构图跟踪。
- `AI Desk.app` 视觉模块仅打开视频轨（`.video`），**严禁打开摄像头音频输入**；主力语音输入保持为 `UGREEN USB MIC-CM769`。

### 11.2 双模式状态机、端侧推理与隐私红线（`apps/desk-shell`）
- `VisionMode = "off" | "computer" | "homework"`；运行态为 `"off" | "starting" | "active" | "calibrating" | "paused" | "occluded" | "permission_denied" | "device_missing" | "error"`。
- **纯本地零落盘红线**：全部 `AVFoundation` 帧仅在 `AI Desk.app` 内存中经 Apple `Vision`（`VNDetectHumanRectanglesRequest` / `VNDetectBodyPoseRequest` / `VNDetectFaceRectanglesRequest` / `VNDetectHumanHandPoseRequest`）推理后立即丢弃，**零录像、零原图存盘、零图像上传云端或飞书**。
- **真断流与遮挡诚实态**：切换至 `off` 时须在 `500 ms` 内 `stopRunning()` 释放硬件相机（工作指示灯熄灭）；物理旋转隐私盖合上须识别为 `occluded`（「镜头已遮挡」），严禁伪判为离席或异常坐姿。
- **动态抽帧预算**：`off`/`paused` `0 fps`；`away` 无人态 `0.5 fps`；在席仅坐姿/久坐 `2 fps`；在席含本地手势 `8 fps`。
- **双模式独立 3 秒校准与防误报**：`computer` 与 `homework` 各自保存个人基准（肩线角、头倾角、鼻肩垂直比、尺度比、侧前耳肩偏移比）；`homework` 允许自然微低头写字，不良坐姿须连续持续 `8～15s` 才触发分级提醒（先 `/desk` 无声护姿动画，再轻柔短语音，配 `150～180s` 冷却）；久坐须离席 `≥ 2 min` 才清零计时。
- **本地手势与有限手语**：基于 21 点手部骨骼，静态保持 `0.7s`/`0.8s` + `2.0s`/`2.5s` 冷却防误触，首期内置 `open_palm`（停闹钟/暂停播报）、`ok_sign`（确认提醒）、`quiet_finger`（静音/暂停检测）、`victory`（切面板/报学习进度），并支持最多 15 条用户自定义静态手势短语（42 维归一化模板，余弦 ≥ 0.92）。

### 11.3 全语音控制、服务端存储与接口扩展（`apps/server` + `apps/ui`）
- **语音控制闭环**：开启/关闭监控、热切换 `computer`/`homework`、3 秒校准、临时暂停、手势总开关与查询统计均支持**离线确定性口令直达**与 DeepSeek 语音工具调用（白名单新增 `set_vision_mode`、`calibrate_posture`、`pause_vision`、`get_vision_status`）。视觉感知严格归属 `L0`，严禁自动触发 `L3`/`L4`。
- **写作业专注协同**：进入 `homework` 模式默认自动静默研发任务语音播报（仍更新副屏与飞书），学习结束可选推送脱敏文字日报（仅时长、端正占比与提醒次数，严禁含图像）；`computer` 模式可选开启“在席静默重复飞书任务推送”与夜间离席触发白名单 `L1` 关灯。
- **SQLite 持久化**：在 `desk.sqlite` 增设 `vision_settings`、`vision_calibrations`、`vision_daily_stats`（保留 90 天）与 `vision_custom_signs`（上限 15 条纯数值向量），不存任何二进制图像。
- **回环接口与 WS**：新增 `GET /api/v1/vision`、`POST /api/v1/vision/state`（`voice-bridge.token`）、`POST /api/v1/vision/{mode,calibrate,pause,resume,settings}` 与 `/api/v1/vision/signs*`（同源 + `adminToken`/桥接令牌 + 限流）；`GET /api/v1/desk` 新增可选 `vision?: VisionSnapshot`；`WS /api/v1/stream` 新增 `{ kind: "vision", vision }` 与 `{ kind: "vision_command", command }`。
- **UI 边界**：`/desk` 顶栏展示当前视觉模式胶囊、无声护姿动画条、2 秒手语录制卡片与手势轻反馈；`/console` 提供双模式切换、3 秒校准倒计时、阈值与手势配置、15 条自定义手语管理及每日统计面板。

### 11.4 四档姿势、离席和写作业休息（V1.2-09）

- `VisionSettings.reminderLevels` 与 `forwardDirections` 按 `computer`、`homework` 独立保存，并支持部分更新。旧设置默认两种模式都为 `relaxed`。`free`、`relaxed`、`strict`、`hell` 的同类语音间隔分别为 600、300、180、90 秒。前倾方向按旋转校正后的画面选择，改变 180° 旋转时作废旧姿势及座位校准。
- 原生 `VisionStateReportRequest` 上报 `seatState`、`study` 和当前坐席/离席秒数，服务端转发权威进度，同一模式内只使用原生提醒调度。原生失联时冻结并标记未知。`seatState` 区分在席、疑似离席、离座、出画和未知。镜头健康时，可信离席达 25 秒触发首报。持续离席按本档间隔重复，单次离席默认最多 5 条语音。
- 写作业时上下低头与抬头属于正常动作，短姿势问题独立计时。伏案满 20 分钟播首次护眼提示，播完给 1 分钟响应，再累计 10 分钟和 5 分钟仍伏案分别升级。普通休息需要 20 秒，第三次提示后需要 60 秒，继续伏案时护眼语音至少间隔 60 秒。起身或离开近距离任务都可休息。短暂取物仅暂停休息计时，确认重新伏案达 4 秒时重开。遮挡、断流、暂停不计入学习或休息。
- `POST /api/v1/vision/break` 带空 JSON 对象，仅写作业模式可用。复用控制台同源、鉴权和限流，原生接收 `start_break` 后等待有效休息迹象。副屏显示原生倒计时，语音同时只播一条且播前复核当前条件。完整阈值和验收场景见 [设计文档 §8.3](docs/ai-desk-v1.2/desk-vision-design.md#83-写作业专注离席与分段休息下一版规划)。
- 校准命令、进度与结果共享同一 `calibrationId`。语音和菜单发起的校准等待服务端接受。冷启动时从首帧可用画面开始计时，原生采样约 3 秒，需要至少三个可识别座位区样本。收到已保存的基准后才启用它并播报完成。相同请求的旧进度无法重启采样。失败时保留上一份基准，并显示失败原因。

### 11.5 单肩遮挡时的姿势识别

- 已在席且连续两帧能将唯一局部姿态关联到校准座位区时，保留在席并显示局部读数。两帧间隔最多 2 秒，双肩恢复也使用同一确认窗口。看不清或有多人重叠时进入未知判定。确认空座按原时限检测，座位区外的局部姿态也可维持离席或离座休息计时。
- 单肩不可见或双肩投影宽度小于 0.02 时，暂停肩线、头肩比和距离估计。双眼或双耳有效时仍可判断歪头。鼻部与颈部可信、有前倾方向和个人基准时，沿校准方向同时检查鼻部位移和鼻颈相对位移，取较小偏差并按校准肩宽归一。前伸复用各档的前倾阈值、45 秒持续门槛和原语音冷却。写作业时上下低头不触发这条提醒，休息状态未知时冻结护眼检测。
- 暂时缺点时仅暂停受影响指标，超过 2 秒失去证据则清除本次累计。控台用 `partialPose` 和 `missingKeypoints` 显示部分识别，不绘制完整实时骨架。可观测时用 `headForwardDelta` 显示侧向偏差。
- 3 秒校准有足够可信的鼻部和颈部样本时，一并保存可选 `headForward` 基准。旧基准继续支持在席和完整姿势判断，头部前伸的降级判断待下一次个人校准启用。只保存校准数值。

---

## 12. V1.3（平板无线终端 Pad Satellite Terminal 契约）

> 完整设计与分波次排期见 [docs/ai-desk-v1.3/pad-terminal-design.md](docs/ai-desk-v1.3/pad-terminal-design.md)。

### 12.1 证书信任链与安全边界
- 局域网 HTTPS 网关支持两级本地证书（`AI Desk Local Root CA` + 含局域网 IP 与 `.local` SAN 的服务端叶证书），新增公开只读端点 `GET /api/v1/lan/ca.crt` 仅分发 Root CA 公钥证书（严禁暴露任何私钥）。
- 内部回环桥接 `WS /api/v1/pad/native-bridge` 与现有 `/api/v1/vision/state`、`/api/v1/voice/state` 一并列入 `loopbackOnlyPaths`，仅限回环 + `voice-bridge.token` 连接。
- 面向平板浏览器的终端接口（`/api/v1/pad/lease`、`/api/v1/pad/vision-frame`、`/api/v1/pad/voice-turn`、`/api/v1/pad/home-receipts/:id`）全部要求有效的局域网管理员 Session（或本机回环管理员会话）与同源校验，并执行严格载荷上限与限流。

### 12.2 单活跃视觉源租约、按源隔离校准与诚实挂起
- `VisionSettings` 新增 `activeSensorSource: "local" | "pad"`（默认 `"local"`）与 `padCameraRotate180: boolean`（默认 `false`）；`VisionSnapshot` 新增 `activeSensorSource`、`padLease` 与 `padCalibrations`。
- `vision_calibrations` 迁移为复合主键 `(source, mode)`（`source IN ('local', 'pad')`，存量自动归为 `'local'`），本机与平板各自保存独立坐姿基准，互不覆盖。
- 仅当 `activeSensorSource === "pad"` 且存在有效 `leaseId` 时接受 `POST /api/v1/pad/vision-frame`（`image/jpeg`，`≤ 160 KB`，内存直推至 `AI Desk.app` 跑 Apple Vision，零落盘）。切换至 `pad` 时本机摄像头立即停流灭灯；平板上报 `suspend` 或超过 `6s` 未续租/无帧时，状态切为 `suspended` 并冻结专注与护眼计时。

### 12.3 跨平台语音采集与声源定向路由
- 平板端通过 Web Audio 采集 `16kHz 单声道 16-bit PCM WAV`（`≤ 15s` / `≤ 1 MB`）提交至 `POST /api/v1/pad/voice-turn`，由 `AI Desk.app` 经 `SFSpeechRecognizer` 内存离线转写后交由 `VoiceEngine.handleTurn` 处理，不写临时文件。
- 语音触发来源 `VoiceTriggerSource` 扩展 `"pad"`；来自平板的语音回复、家居异步回执及 `activeSensorSource === "pad"` 下的坐姿/护眼/校准提醒（`WS pad_speech` 事件）仅定向路由至目标平板播放，不触发 Mac mini 本机扬声器。

---

## 13. V1.4（多终端独立并行与完全隔离架构契约）

> 完整架构、M4 资源预算与分波次排期见 [docs/ai-desk-v1.4/multi-terminal-isolation-design.md](docs/ai-desk-v1.4/multi-terminal-isolation-design.md)。

### 13.1 主机永久独立与多终端配额边界
- **废止单租约互斥抢占**：Mac mini 主机固定为 `terminalId = "host"`，永久独立运行本机摄像头（Brio 505）、麦克风、扬声器与 `/desk` 副屏；任何手机或 Pad 接入、锁屏、断网或切换模式均不得关闭或挂起主机与其他远程终端。
- **远程终端并发上限与满额拒绝**：除主机外，同时支持最多 `N` 台远程浏览器终端（环境变量 `AI_DESK_MAX_REMOTE_TERMINALS`，默认 `3`，范围 `1..8`）。新 `terminalId`（正则 `^t-[a-f0-9]{12}$`）申请接入时若已达上限，严格返回 **HTTP `409`**（`reason: "terminal_capacity_full"`）与当前在线脱敏终端列表，绝不自动踢出已在线设备；同 `terminalId + ownerKey` 刷新/重连幂等复用原槽位。
- **挂起与自动回收**：远程终端上报 `suspend` 或 `6s` 无心跳/无帧后转入 `suspended` 并立即冻结该终端计时；持续 `suspended` 满 **`120s`（2 分钟）** 自动回收槽位释放名额；控制台管理员可随时调用 `POST /api/v1/terminals/:terminalId/disconnect` 立即断开指定远程终端。

### 13.2 数据隔离与共享矩阵
- **按 `terminalId` 严格隔离**：摄像头采集与模式（支持“仅语音模式”不开摄像头）、`vision_calibrations(terminal_id, mode)`、`vision_daily_stats(terminal_id, date, mode)`、`vision_terminal_settings(terminal_id)`、在席/伏案/护眼计时与坐姿提醒语音。存量 `local` 校准与统计无损迁移至 `terminal_id = "host"`。
- **全端共享（不分用户）**：`voice_memories`、`memos`、智能家居 L0-L2 查询与控制、天气与研发状态查询；但对话回复、家居回执与提醒语音仅定向回传来源终端，不刷新 Mac mini `/desk` 副屏对话气泡，不触发主机扬声器。
- **闹钟双端联动与主机兜底**：`voice_reminders` 增加 `origin_terminal_id`；闹钟到点响铃时，若发起远程终端在线则同步推送 `terminal_reminder(kind="ring")` 本地响铃，同时 Mac mini 主机**始终兜底响铃**；任一端确认后全局同步 `ack` 消音。

### 13.3 接口、定向流与原生资源保护
- **接口**：新增 `GET /api/v1/terminals`、`POST /api/v1/terminals/session`（`claim`/`heartbeat`/`suspend`/`release`）与 `POST /api/v1/terminals/:terminalId/disconnect`；所有 `/api/v1/vision/*`、`/api/v1/pad/vision-frame`、`/api/v1/pad/voice-turn` 与 `/api/v1/voice/turn` 均支持 `terminalId`（默认 `"host"` 向后兼容）；远程浏览器继续沿用 `/pad` 入口并自适应手机竖屏与平板。
- **定向 WS 隔离**：`WS /api/v1/stream?after=<seq>&terminalId=<id>&leaseId=<leaseId>` 仅向该终端推送其自身 `terminal_vision`、`pad_speech`（按 `terminalId + leaseId` 过滤）、`terminal_evicted` 及所属闹钟的 `terminal_reminder`；`/console` 与 `/desk` 保持全量/主机流并接收 `terminals` 概览更新。
- **M4 资源护栏（`apps/desk-shell`）**：本地 `Brio 505` 与远程 `RemoteTerminalVisionPool` 彻底分离；每台远程终端仅保留最新 1 帧覆盖槽（`≤ 160 KB` JPEG，零堆积、零落盘）并走公平轮询推理队列；`PadSpeechTranscriber` 升级为有界 FIFO 队列（深度 `4`，单请求 `8s` 超时）。

---

## 14. Antigravity 分组配额采集与副屏大字轮播契约（`QUOTA-AGY`）

### 14.1 数据模型扩展（向后兼容）
- `ModelQuotaWindow` 新增 3 个可选、严格白名单脱敏字段：
  - `groupId?: string`：公开安全分组标识（如 `"gemini"`、`"claude-gpt"`），仅允许 `cleanPublicModelToken` 字符集。
  - `groupLabel?: string`：严格白名单分组展示名（当前仅允许 `"Gemini"`、`"Claude & GPT"`），严禁透传 CLI 原始描述或错误文本。
  - `groupBrand?: ModelBrand`：分组品牌图标标识（`"gemini"` / `"claude"` 等），归属 `modelBrands` 白名单。
- `ProviderQuotaSummary` 保持原有常驻 Provider 列表（`codex` / `antigravity` / `grok` / `opencode`），不新增伪造 Provider ID。

### 14.2 Antigravity 后台只读采集与安全边界
- 生产环境的 `ModelUsageSampler` 只读取 T3 本地缓存中的 `usageLimits`。服务启动、周期采样、缓存缺失或过期、读取失败时均禁止启动 `agy` 或触发交互式登录。设置 `AI_DESK_AGY_BIN` 或旧开关不能开启后台 CLI。
- 有效观测保留原始时间，满 30 分钟或全部定时窗口到期时标记 `stale`（`snapshot_stale`）。无可用观测时标记 `unavailable`（`quota_unavailable`），禁止伪造余量或泄露本地路径和命令输出。
- **显式注入测试探针与 CLI 解析器的兼容规则**（生产后台不注入）：
  - 按分组归一化为 `Gemini`（`gemini`）与 `Claude & GPT`（`claude-gpt`），组内按窗口时长升序排列（`5小时窗口` 在前、`7天窗口` 在后）。
  - `remaining_fraction` 钳位至 `[0, 1]`，推导 `usedPercent` 与 `remainingPercent`；`reset_time` 为 Unix 零点（`<= 0`，如未消耗满额窗口的 `1970-01-01T00:00:00Z`）时归一化为 `resetAt: null, expired: false`，UI 展示为“未触发窗口”而非“已过期”。
  - 探测失败、超时或解析异常时**保留上次成功观测**，按 30 分钟新鲜度与定时窗口到期规则自然降级为 `stale`（`reason: "snapshot_stale"`）；从未成功时保持 `unavailable`（`reason: "quota_unavailable"`），绝不伪造余量，绝不泄露 CLI stderr/stdout/路径。
- Antigravity 原生窗口按 Gemini、Claude & GPT 顺序分组，组内按窗口时长升序。明确不可用保留 `quota_unavailable`。仅启用且无明确错误时允许返回 `usage_access_required`（需授权）或 `quota_pending`（等待同步），均不携带额度值。

### 14.3 分组展示与 `/desk` 副屏大字轮播
- **控制台 `/console`**（首页看板、开发用量详情页、经典视图）：保持各 Provider 卡片结构；对含 `groupId` 的 Provider（如 Antigravity）按分组渲染清晰子区块（品牌图标 + 分组名 + `5小时窗口` / `7天窗口` 进度条与重置倒计时），与 Codex 风格完全一致且不截断任一分组。
- **副屏 `/desk` 右侧「模型用量与期限」面板**：将所有可读 Provider/分组展平为大字轮播项（如 `Codex` → `Antigravity · Gemini` → `Antigravity · Claude & GPT`），每次仅展示 1 组（大字图标标题 + 2 条进度条，保持远距可读性），默认每 `5s` 自动轮播，展示 `当前/总数` 页标且支持点击切换。

---

## 15. V1.5 · Gemini Live 全双工实时多模态网关契约（Phase 1 线协议已锁定）

> **状态**：`P0-MODEL` 与 `P0-WIRE` 实机探针已通过（2026-12-19，证据见 [docs/evidence/v1.5-live-probe.md](docs/evidence/v1.5-live-probe.md)），Phase 1 核心线协议与默认模型已锁定；`P0-PAD` 随 Phase 1 `/pad` UI 落地一并真机验收。  
> **完整架构设计与两阶段排期见**：[docs/ai-desk-v1.5/gemini-live-design.md](docs/ai-desk-v1.5/gemini-live-design.md)。  
> **实施顺位**：Phase 1 先交付服务端 `GeminiLiveGateway`（WSS 双向代理）+ `/pad` 移动全双工语音/看题伴学 + `/console` 桌面单窗看屏排障副驾驶（Swift 零改动）；Phase 2 在 `P0-AEC`（Apple `VoiceProcessingIO`）实测与 `VOICE-MIC` 就绪后再交付 Mac mini 原生 Swift 桌面双轨语音引擎。

### 15.1 凭据安全、全链路服务端代理与并发/额度红线
- **独立 Keychain 凭据**：Google Gemini Live API 凭据仅存 macOS Keychain（service `com.ai-desk.gemini-live`，accounts `api-key`、`base-url`、`model`；默认 `https://generativelanguage.googleapis.com`，默认主选模型已锁定为 **`models/gemini-4-live`**，控制台允许切换同账号已验证备选模型如 `models/gemini-3.8-live`、`models/gemini-2.5-flash-native-audio-latest`，并拒绝纯转写/翻译专用模型如 `*-transcribe-*`），通过 `pnpm --filter @ai-desk/server live:keychain` 经 stdin `security -i`（`-X` hex）写入；拒绝公网明文 HTTP、`userinfo` 与重定向（`redirect: "error"`）；严禁将 `api-key` 下发给浏览器、SQLite、WS 或日志。
- **全链路服务端 WSS 代理（In-Path Control Plane）**：
  - 浏览器与原生终端仅连接 AI Desk 内部鉴权通道 `WS /api/v1/live/ws?sessionId=<id>`；`apps/server` 代理建立出站 `wss://<host>/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`（**已实测锁定使用 `x-goog-api-key` HTTP 升级头鉴权，严禁将密钥拼入 URL query**），严禁浏览器直连暴露主 Key，亦严禁 24×7 保持空闲连接替代本地免费唤醒。
  - 建连首帧 `setup` 默认启用 `generationConfig.responseModalities: ["AUDIO"]`、`speechConfig`、`outputAudioTranscription: {}`、`inputAudioTranscription: {}` 与 `contextWindowCompression: { slidingWindow: {} }`。
  - 终端 WS 断开或超过 `25s` 无心跳时，服务端必须立即关闭上游 Gemini WSS 并落账，防止任何假死漏耗额度。
- **并发、时长与每日额度硬熔断**：
  - 全局活跃 Live 会话上限由 `AI_DESK_MAX_LIVE_SESSIONS` 控制（默认 **`1`**，范围 `1..2`），满额返回 HTTP **`409`**（`reason: "live_capacity_full"`）及当前占用脱敏终端概览，绝不静默踢掉在途会话；
  - 默认单次会话硬上限 `maxSessionSeconds = 600`（范围 `60..900`）、静默自动断开 `idleTimeoutSeconds = 60`（范围 `20..180`）；
  - **实测锁定的 `usageMetadata` 记账口径**：上游按单次模型回合上报 `usageMetadata`（含 `promptTokenCount`、`responseTokenCount`、`thoughtsTokenCount`、`totalTokenCount` 及 `promptTokensDetails`/`responseTokensDetails` 模态拆分），服务端必须**逐次累加**每回合 Token（绝不简单覆盖），按北京时间自然日写入 SQLite `live_usage_ledger`，支持同时设置日估算美元上限 `dailyBudgetUsd`（默认 `1.50`，范围 `0.10..20.00`）或日 Token 上限 `dailyMaxTokens`；超限后新建连返回 HTTP **`429`**（`reason: "live_budget_exceeded"`），在途会话触顶时温和收尾断开，原有 V0.5～V1.4 免费/低成本语音与护姿链路不受影响。

### 15.2 原位 `toolCall` 工具边界、两段回合守卫与防幻觉规则
- 在 `BidiGenerateContentSetup.tools` 中仅注册脱敏安全白名单函数；当上游下发 `toolCall` 时，**由 `apps/server` 原位拦截并路由至现有 `VoiceEngine` 确定性执行（单次超时 `12s`）**，脱敏结果以 `BidiGenerateContentToolResponse` 回传上游，绝不交由浏览器执行或伪造。
- **实测锁定的两段回合与空字幕守卫**：模型发出 `toolCall` 后会紧接着下发一次第一回合 `turnComplete`（与 `toolResponse` 后的最终音频回复 `turnComplete` 相互独立），网关与前端状态机必须区分在途工具等待态，不得误将首次 `turnComplete` 当作整轮结束；对 `serverContent.outputTranscription` / `inputTranscription` 必须判空对象 `{}`（仅在 `typeof text === "string" && text.length > 0` 时推送字幕）。
- 收到上游 `toolCallCancellation` 时立即取消尚未回传的对应 `toolResponse`（已受理的不可逆家居动作仍保持本地审计完整）。
- **允许声明域**：L0 研发/主机/模型用量/天气/北京时间只读查询、L0～L2 智能家居目录查询/白名单设备控制/工作睡眠场景（强制复用三阶段回读与确定性事实文案，严禁模型猜测空调模式或伪造回执）、闹钟增删查应答、长期记忆增删查、`MEM-01` 备忘**待确认草稿**写入、`/desk` 右侧面板切换。
- **严禁声明域**：L3 电脑关机、L4 门锁/安防/燃气/电热、家居控制白名单语音增删（仍限本机原生麦克风 3 位数字确认，见 §9.8）、直接写入 Obsidian Vault 终稿、直接修改源码或向 T3 Code 下发执行指令、修改管理凭据。

### 15.3 媒体流格式、隐私隔离与多终端协同（Phase 1）
- **原生音视频流契约**：
  - 上行音频：`audio/pcm;rate=16000`（16-bit LE 单声道 PCM，每 40～100ms 一块）；下行音频：`audio/pcm;rate=24000`，端侧 `AudioWorklet` 收到 `serverContent.interrupted` 后毫秒级清空播放缓冲实现随时打断；
  - 上行视频帧（仅 Opt-in 启用）：`image/jpeg`（默认 `1 fps`，上限 `2 fps`，单帧上限 `120 KiB`；桌面看屏静止 >10s 自动降频至 `0.2 fps` 省 Token），全链路内存直传零落盘。
- **日常护姿零上传铁律不变**：Brio 505 与 `/pad` 日常坐姿/护眼/手势检测保持 100% Apple `Vision` 本地内存运行，零原图上传；Live 视频默认关闭（`videoMode: "none"`），仅支持：
  1. **`/pad` `homework_tutor`（摄像头看题伴学）**：手动开启摄像头发 1fps 帧，期间自动暂停该终端的 V1.4 本地护姿 JPEG 抽帧并冻结计时（防抢摄像头且不误报离席），结束后自动恢复；
  2. **`/console` `dev_screen_copilot`（桌面单窗看屏排障）**：开启前弹出一次性隐私提示，仅通过 `getDisplayMedia()` 共享用户手选单窗，监听 `videoTrack.onended` 立即停发帧；
  3. **`/pad` `companion_audio`（全屋移动全双工语音）**：仅 16kHz/24kHz 音频，不影响任何视觉状态。
- **全局视觉指示与防后台漏耗**：任意终端开启含视频/看屏的 Live 会话时，来源终端与 `/desk` 副屏必须持续显示醒目红色「LIVE 视频/看屏中」胶囊、时长与一键终止入口；移动端监听 `visibilitychange` / `pagehide` 立即断开 WS 释放媒体轨。

### 15.4 SQLite 持久化模型与接口/流契约
- 新增 3 张 SQLite 表（零密钥、零音频/图像原始数据）：
  1. `live_settings`：`enabled`、`model`、`voice_name`、`vad_sensitivity`（`"low" | "medium" | "high"`）、`max_session_seconds`、`idle_timeout_seconds`、`daily_budget_usd`、`daily_max_tokens`、`max_concurrent_sessions`、`updated_at`；
  2. `live_sessions`（保留 30 天）：`id`、`terminal_id`、`profile`（`"companion_audio" | "homework_tutor" | "dev_screen_copilot" | "desktop_voice"`）、`model`、`state`、`video_used`、`started_at`、`ended_at`、`end_reason`、`audio_seconds`、`video_frames`、`input_tokens`、`output_tokens`、`total_tokens`、`estimated_cost_usd`、`tool_call_count`；
  3. `live_usage_ledger`（按 `Asia/Shanghai` 自然日聚合，保留 90 天）：`date_shanghai`、`session_count`、`audio_seconds`、`video_frames`、`input_audio_tokens`、`input_video_tokens`、`input_text_tokens`、`output_audio_tokens`、`output_text_tokens`、`total_tokens`、`estimated_cost_usd`、`updated_at`。
- 新增接口（全部校验管理员会话/回环鉴权、同源 `Origin` 与限流；`lan-gateway.ts` 为 `/api/v1/live/ws` 单独放行 `256 KiB` 帧上限，保持 `/api/v1/stream` 原 `4 KiB` 上限不变）：
  - `GET /api/v1/live/status`：返回 `{ configured, enabled, settings, activeSessions, todayUsage, remainingBudgetUsd, remainingTokens }`（零敏感字段）；
  - `POST /api/v1/live/settings`：更新配置与每日额度上限；
  - `POST /api/v1/live/sessions`：校验槽位与日额度后签发短时有效 `liveSessionId`（30s 内须建立 WS 连接，否则自动回收）；
  - `POST /api/v1/live/sessions/:id/close`：来源终端或控制台管理员强制终止会话并落账；
  - `WS /api/v1/live/ws?sessionId=<id>`：终端全双工媒体与脱敏控制帧通道（支持二进制 PCM/JPEG 帧头封装或受控 JSON 帧）。
- `WS /api/v1/stream` 增量消息：
  - `{ kind: "live_status", live }`（全局脱敏状态与今日额度消费，供 `/desk` 与 `/console` 展示）；
  - `{ kind: "live_event", terminalId, liveSessionId, event }`（按 `terminalId` 定向推送的脱敏字幕、工具执行状态、额度预警与结束原因）。

### 15.5 Phase 2 原生 Swift 桌面双轨语音约束（`P0-AEC` 已实机验证锁定）
- **实机 `P0-AEC` 结论（2026-12-19，Mac mini M4 + `UGREEN USB MIC-CM769` + `Mac mini扬声器`）**：
  - 实测在独立 USB 麦克风 + 内置扬声器组合下，若先调 `inputNode.setVoiceProcessingEnabled(true)` 再连接播放节点会触发 `kAudioUnitErr_FailedInitialization (-10875)`；
  - **已验证稳定初始化顺序**：先挂载并连接 `AVAudioPlayerNode` → `mainMixerNode`（`24000 Hz Float32` 单声道），再启用 `inputNode.setVoiceProcessingEnabled(true)`（及 `outputNode.setVoiceProcessingEnabled(true)`），最后以 `format: nil` 在 `inputNode` bus 0 安装 tap（实测 `48000 Hz` 4 声道正常回调 `14400 frames / 0.4s`），在回调中动态混单声道并重采样为 `16000 Hz Int16 LE` 50ms 帧（`1,600 bytes`）；若极端音频设备切换导致 `VoiceProcessingIO` 启动失败，自动降级为标准 `AVAudioEngine` + 播放期软件回声门控，确保永不启动失败。
- **零第三方依赖原生直连与双轨麦权交接**：
  - `AI Desk.app`（Swift 6）直接通过 `URLSessionWebSocketTask`（持回环 `voice-bridge.token`，无 `Origin` 头，`Authorization: Bearer <bridgeToken>`）调用 `POST /api/v1/live/sessions`（`profile: "desktop_voice"`, `videoMode: "none"`）并连接 `WS /api/v1/live/ws?sessionId=<id>`；
  - **双入口触发**：支持快捷键 **`⌘⇧L`**、菜单栏开关、以及语音口令（`"你好小桌"` + `"开启实时对话" / "开启实时多模态" / "进入实时语音" / "开启 Live"` 在 `VoiceController` 本地优先拦截，严禁落入离线 LLM 误触发护姿模式）；
  - **严格单麦交接**：进入 Live 前先彻底停掉离线 `SFSpeechRecognizer` 与 `VoiceController` 的 `AVAudioEngine`；退出（快捷键、菜单、语音说 `"退出实时对话" / "挂断" / "结束通话"`、系统休眠、服务端超时/额度熔断）后先关闭 Live `AVAudioEngine` 与 WS，延迟 **`250ms`** 恢复离线唤醒监听。
  - `/desk` 副屏在主机 Live 会话活跃时实时展示 `WS /api/v1/stream` 推送的脱敏流式字幕、在途工具徽章与今日额度消耗胶囊（视频/看屏态继续严格保留醒目红色胶囊）。

---

## 16. 定时任务扩展：提醒类与智能设备执行类（`SCHED-ACTION`）

- **统一类型契约（`@ai-desk/shared`）**：
  - `VoiceReminderKind = "alarm" | "reminder" | "action"`：
    - `alarm` / `reminder`：提醒类，保持原有响铃、语音播报、应答与 10 分钟离线宽限语义不变；
    - `action`：智能设备定时执行类，须携带受控 `action: VoiceReminderAction`（`smart_home_control` 或 `smart_home_scene`），到期单飞执行并回读确认，不循环响铃；仅回读确认（`confirmed`）写为 `executed`，仅 HA 受理但状态未回读确认（`accepted_unconfirmed`）写为 `failed`（`ackReason = "accepted_unconfirmed"`，在 `executionSummary` 与语音回执中如实标注未确认，不做假成功推断）。
  - `VoiceReminderStatus = "scheduled" | "ringing" | "executing" | "executed" | "failed" | "acknowledged" | "expired" | "cancelled"`。
  - `VoiceReminderRecord` 增量字段：`action?: VoiceReminderAction | null`、`executionSummary?: string | null`（纯脱敏结果摘要）。
- **安全与权限分级红线（强约束）**：
  - **仅允许已配置白名单内的 L1 灯光（`light`）与 L2 空调/窗帘（`climate` / `cover`）及合法白名单场景（`work` / `sleep`）**；
  - 创建时与到期执行前均**双重校验**当前智能家居白名单实体、设备域与参数合法性（空调温度边界、模式、亮度/窗帘开合度 `0..100`）；严禁定时执行 L3 电脑关机及 L4 门锁、安防、燃气、高风险电热设备；
  - 错过宽限期：**`action` 类默认 5 分钟**（超过 5 分钟标为 `expired` / `missed_offline`，绝不补执行）；进程崩溃重启后残留 `executing` 标为 `failed` / `interrupted_restart`（绝不盲目重试）。
- **双语音入口与控制台**：
  - 离线「你好小桌」（`parseLocalReminder` 本地确定性解析 + `VoiceEngine` `set_reminder` 工具）与 Gemini Live（复用 `liveVoiceToolDeclarations` 中的 `set_reminder`，`dev_screen_copilot` 只读模式除外）均支持定时设备控制（如「十点半关闭客厅空调」「半小时后打开书房灯」）、查询与取消；
  - `/console#/voice/reminders` 支持按「时间提醒 / 闹钟 / 设备执行」三类创建、查看执行结果摘要与一键取消。

---

## 17. 双套餐动态额度路由建议、算力与额度面板与 ROI 审计契约（`QUOTA-ROUTE`）

### 17.1 范围、只读安全边界与「建议 vs 执行」分离
- **纯只读数据与严格脱敏**：所有配额、用量与本地算力状态仅读取获授权的本地只读缓存（`~/.t3/caches/*.json`、`~/.t3/userdata/statev2.sqlite` 只读 + `usage-scan-cache-v17.json` + `usage-model-rates.json` + `settings.json`）以及本地 OpenCode 配置对应的 Strata `/health` 只读端点（超时 `1.5s`，`redirect: "error"`）；**严禁向浏览器响应、WS 消息、CLI 报告或日志输出局域网 IP、主机名、端口、原始路径、API Key、凭据或原始错误栈**。
- **仅路由建议，不擅改执行或计费**：所有模型推荐结果均显式标注 `advisoryOnly: true`（仅作开工前路由建议与控制台展示），不自动修改 T3 Code 的实际执行模型，亦严禁修改任何外部账号计费或 AI Credits 设置。
- **零额外付费通道护栏**：DeepSeek 及一切按量付费通道默认关闭，日额外预算固定默认 **`¥0`**（`deepseekEnabled: false`, `dailyExtraBudgetCny: 0`, `authorizationRequired: true`），未经项目负责人明确单独授权严禁自动启用或推荐。

### 17.2 纯函数动态水位与路由建议契约（`@ai-desk/shared/quota-routing`）
- **初始水位分界**：`abundant`（`60%～100%`）、`balanced`（`30%～<60%`）、`conserve`（`10%～<30%`）、`protect`（`0%～<10%`）、`unknown`（缺失 / 过期 / 未授权 / 等待同步）。
- **独立评估池**：`codex`（Codex 套餐）、`antigravity_gemini`（Antigravity · Gemini）、`antigravity_claude_gpt`（Antigravity · Claude & GPT）。
- **临近刷新放宽与周限优先**：
  - 仅当短周期（`≤ 1440m`）剩余处于 `10%～<30%`、距刷新 `0 < minutesToReset ≤ 30` 且对应周周期（`> 1440m`）未过期且剩余 `≥ 30%` 时，才允许放宽一档（`conserve -> balanced`，标记 `nearResetRelaxed: true`）；
  - 只要周周期缺失、已过期或 `< 30%`，严禁放宽且按周限水位封顶（`weeklyConstrained: true`）；
  - 未触发满额窗口（`resetAt === null && expired === false`）按其实测余量计入，不触发临近刷新放宽；已过期定时窗口（`expired === true`）不得按旧余量判为充裕。
- **未知、陈旧与共享池保守原则**：
  - `stale` / `unavailable` / `usage_access_required` / `quota_pending` 或缺少有效非过期窗口时，一律判 `unknown` 并激活 `reviewReserveActive: true`；
  - 若提供方存在未拆分分组的共享窗口（如 Antigravity 无 `groupId` 窗口），标记 `sharedPool: true` 并保守封顶（最高 `conserve`），绝不跨组借用他组余量。
- **角色建议（`RoleRoutingRecommendation`）**：覆盖 `orchestrator`、`core_dev`、`routine_dev`、`visual_ui`、`cross_vendor_review` 五类角色；保留 `Gemini 4 Neon` 主控、`Codex 6.3 Astra (high)` 核心开发、`Codex 6.2 Sol` 常规保额、本地 `Qwen4 128K` 在线串行承担非禁区（`max_concurrency = 1`）、异厂审查与审查额度预留、高耗能审批锁；离线优先双套餐，双套餐均保护/耗尽时输出 `wait_for_reset`；6.3 优惠文案严格限定在官方可核实范围（Standard 速度下相较 6.2 Astra 约 3× 套餐可用量，不直接套用 6.2 Sol，不以 API 标价推断套餐倍数）。

### 17.3 成本分列、快照扩展与接口契约
- **`ComputeCostSummary` 严格分列**：
  - `actualExtraSpendUsd` / `actualExtraSpendCny` / `actualExtraSpendStatus`（`"zero" | "measured" | "estimated_payg" | "unknown"`）：仅统计按量付费额外现金通道（如 DeepSeek）；若存在按量付费记录但缺费率/金额证据，或覆盖度不可用，必须为 `null`（前端/CLI 展示「未知」），绝不伪造 `¥0`；
  - `subscriptionApiEquivalentUsd` / `subscriptionApiEquivalentCny`：仅统计套餐内模型（Codex / Antigravity）的 API 等值参考，与实际现金支出分列展示，无证据时为 `null`（展示「未知」）；
  - `localOffloadSharePercent`：本地免费算力（`strata/`、`local/`、`ollama/`、`lmstudio/`）近 7 日 Token 占比，无用量时为 `null`。
- **数据流与端点**：
  - `ModelUsageSnapshot` 向后兼容新增可选字段 `localCompute?: LocalComputeStatus`、`costSummary?: ComputeCostSummary`、`routing?: QuotaRoutingAdvice`（经 `safeModelUsage` 严格白名单脱敏后随 `GET /api/v1/desk` 与 `WS /api/v1/stream` 下发）；
  - 新增只读端点 `GET /api/v1/model-routing`（遵循现有回环/局域网只读鉴权边界），返回脱敏后的 `{ generatedAt, localCompute, costSummary, routing, quotas, coverage }`；
  - 控制台 `/console#/dev/usage` 展示「算力与额度调度面板（仅建议）」，支持 `800×480`、`1280×720` 与桌面宽屏无横向溢出；
  - CLI 工具 `scripts/quota-routing-report.mjs` 与升级版 `scripts/ai-usage-roi.mjs`、`scripts/probe-local-llm.sh` 复用同一纯函数规则与分列口径。



