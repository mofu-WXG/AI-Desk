# AI Desk · V1.5 GPT-Live-1.2 全双工实时多模态架构详细设计

> **版本定位**：V1.5（基于 OpenAI `gpt-live-1.2` 全双工音视频模型，构建统一 `LiveGateway` 实时底座，分两阶段交付移动伴学、桌面看屏排障与桌面双轨语音）  
> **设计日期**：2026-12-19  
> **前置基线**：`bad09ff`（V1.4 多终端独立隔离 + `QUOTA-AGY` 分组配额 + 视觉四档护姿）  
> **实施路线（已确认）**：**Step 0 连通性与线协议探针 → Phase 1（统一 `LiveGateway` 底座 + `/pad` 移动全双工语音/看题伴学 + `/console` 桌面单窗看屏研发副驾驶，Swift 零改动）→ Phase 2（Mac mini 主桌面双轨自适应语音引擎 + `AI Desk.app` 麦权交接与 `/desk` 副屏联动）**  
> **工程规范**：遵守 [AGENTS.md](../../AGENTS.md)、[SPEC.md §15](../../SPEC.md#15-v15-草案--gpt-live-12-全双工实时多模态网关契约) 与 [TASKS.md](../../TASKS.md)。

---

## 1. 背景、痛点与产品定位

截至 V1.4，AI Desk 已形成完整的本地隐私优先体系：Mac mini M4 单进程服务端 + 零第三方依赖 Swift 原生壳 `AI Desk.app` + WOKYIS M5 副屏 + Brio 505 护姿视觉 + 最多 `N = 3` 台 `/pad` 远程终端 + 20+ 本地白名单工具。但在高频真实使用中，仍存在两块结构性体验天花板：

1. **半双工串联语音延迟与打断僵硬**：现网链路为 `本地 ASR 静默断句（0.95～2.0s）→ HTTP 请求 DeepSeek → Edge Neural TTS 合成 → 播放与回声保护窗 + 「小桌闭嘴」固定口令打断`，非常适合低成本短指令（开灯/查任务/设闹钟），但在深度头脑风暴、连续追问、家庭陪聊和孩子学习辅导中仍有明显停顿与对讲机感。
2. **本地视觉仅限几何骨骼，缺乏按需语义理解**：Apple `Vision` 极度擅长 24×7 免费、零原图外泄的坐姿/离席/护眼/手势检测，但无法“看懂”孩子作业本上的题目或开发者主屏上的报错堆栈与 UI 错位。

OpenAI 于 2026-12-18 发布的 **`gpt-live-1.2`**（`POST /v1/live/sessions` + WebRTC + Sideband WebSocket `wss://api.openai.com/v1/live/sessions/{session_id}/attach` + `Client Delegation`）提供原生全双工音视频流与前后端解耦架构，恰好与 AI Desk 形成**端云分层互补**，而非替代现有免费本地引擎。

---

## 2. 不可妥协的 5 条核心架构铁律

### 铁律 1：绝不用 Standby 替代本地唤醒（严格按需建连与三道费用熔断）
- **价格现实**（2026-12 官方按秒计费口径）：纯音频 `$0.05/min`、含视频 `$0.07/min`（视频层 `$0.02/min` 仅在视频轨激活时计费）、Standby `$0.02/min`。若 24×7 保持 Standby，仅空转就要 `$28.8/天`（约 ¥200+/天）。
- **硬性策略**：
  1. **永远保留本地免费常驻入口**（本机离线 `SFSpeechRecognizer` 唤醒、`/pad` 与 `/console` 手动按键发起），禁止启用长时 Standby 挂机模式；
  2. **三道服务端熔断护栏**：
     - **静默自动挂断**：连续无有效语音输入/输出达 `idleTimeoutSec`（默认 `45s` 轻提醒、`60s` 服务端强制关闭）；
     - **单次会话时长硬上限**：默认 `maxSessionSeconds = 600`（10 分钟，范围 `60..1800`），到期前 30 秒提示并自动断开；
     - **每日估算费用/分钟硬上限**：默认每日音频等价预算 `dailyBudgetUsd = 1.50`（或可配置 `0.20..20.00` USD），实时累加写入 SQLite `live_usage_ledger`，超额后新会话直接返回 `429 live_budget_exceeded` 并平滑提示改用现网快轨（DeepSeek + Edge TTS）。

### 铁律 2：服务端 SDP 代理 + Sideband 权威控制面（绝不信任前端自管会话）
- OpenAI API Key 仅存 macOS Keychain（`com.ai-desk.live-llm`），**严禁下发给浏览器或任何前端存储**。
- 浏览器只负责媒体面（生成 SDP Offer、采集音视频、播放远端音轨）；`apps/server` 代理调用 `POST /v1/live/sessions` 取得 `session.id` 与 SDP Answer 后，**立即由服务端经 `wss://api.openai.com/v1/live/sessions/{session_id}/attach` 建立 Sideband 控制通道**：
  - **真·防假死扣费**：即使手机锁屏、断网或强杀浏览器导致前端未发关闭请求，服务端超时/熔断定时器直接经 Sideband 发送 `session.close` 终止远端计费会话；
  - **真·权威入账**：计费明细以 Sideband `session.closed` 返回的权威 `usage.seconds` 为主账（服务端本地挂钟计时作异常断链兜底，取较大值记账防漏算）；
  - **真·单点脱敏与审计**：所有实时字幕、委派工具调用、状态变更统一经由服务端 Sideband 接收、脱敏、按 `terminalId` 路由并落审计日志。

### 铁律 3：强制 `Client Delegation`，绝不绕过服务端安全与确定性工具防线
- 建连参数强制设置 `delegation: { type: "client" }`，**禁止使用 OpenAI 托管 `Responses Delegation` 访问任何本地私有系统或家居/研发接口**。
- 当 `gpt-live-1.2` 在 Sideband 触发 `session.delegation.created` 时，统一由 `apps/server` 现有 `VoiceEngine` 工具路由执行：
  - **复用全部既有红线**：L0～L2 白名单校验、L3 关机与 L4 门锁/安防/燃气/电热硬拒绝（`403 forbidden_l4_device`）、Home Assistant 控制前实体解析与三阶段回读（`accepted_unconfirmed` 诚实播报，禁猜空调模式）、脱敏过滤（严禁 `workspace_root`/提示词/源码/凭据/原始命令输出离开本机）；
  - **禁止 Live 通道越权操作**：语音白名单加减（仍限本机原生麦克风 3 位数字确认，[SPEC.md §9.8](../../SPEC.md#L250-L251)）、直接修改代码或操控 T3 Code 执行、修改管理凭据，在 Live 工具集中**一律不暴露**。

### 铁律 4：日常护姿 100% 本地零上传，云端视频轨严格显式 Opt-in
- Brio 505 与 `/pad` 日常坐姿、离席、护眼与本地手势检测继续 100% 留在 Apple `Vision` 本地内存中运行（0 费用、0 上传）。
- GPT-Live-1.2 视频轨（手机/iPad 摄像头或桌面单窗屏幕共享）默认 `videoEnabled = false`；仅在用户明确点击「开启摄像头看题」或「共享单个窗口」并确认安全提示后临时打开，同时在来源终端与 `/desk` 副屏点亮醒目红色 **「LIVE 视频/看屏共享中」** 状态条与一键中断按钮。

### 铁律 5：严格兼容 V1.4 多终端隔离与并发限额
- 每个 Live 会话严格绑定 `terminalId`（`"host"` 或 `t-<12位hex>`）与会话归属 `ownerKey`，实时字幕与回复状态仅回推来源终端，不污染其他终端（主机模式才联动 `/desk` 副屏气泡与表情）。
- 全局同时活跃的云端 Live 会话上限独立控制（环境变量 `AI_DESK_MAX_LIVE_SESSIONS`，默认 **`1`**，范围 `1..2`），避免多台手机/Pad 同时开启造成双倍按分钟扣费；满额返回 `409 live_capacity_full` 并展示当前占用终端与管理员强制挂断入口。

---

## 3. 端云三层协同总架构

### 3.1 分层职责图

```mermaid
flowchart TB
    subgraph Terminals["终端层（零第三方原生壳 + 浏览器原生 WebRTC）"]
        PAD["/pad 手机 & iPad 浏览器<br/>Phase 1：纯音频通话 / 摄像头看题伴学"]
        CON["/console 桌面浏览器<br/>Phase 1：单窗看屏研发副驾驶 + 预算/会话管理"]
        DESK["/desk 5英寸副屏 + AI Desk.app<br/>Phase 1：状态指示仪 · Phase 2：双轨语音 & WKWebView 音频桥"]
    end

    subgraph Server["Mac mini M4 · apps/server 单进程核心服务"]
        GW["LiveGateway<br/>SDP代理 · Sideband WS · 时长/静默/日预算熔断"]
        VE["VoiceEngine 确定性工具总线<br/>L0~L2白名单 · L3/L4硬拦 · 脱敏 · 记忆/闹钟/备忘/T3只读"]
        DB[("SQLite desk.sqlite<br/>live_settings / live_sessions / live_usage_ledger")]
        KC[("macOS Keychain<br/>com.ai-desk.live-llm")]
    end

    subgraph LocalFree["Layer 1 & 2 · 本地/经典低成本常驻层"]
        VIS["Apple Vision 本地护姿/手势<br/>0费用 · 0原图上传"]
        FAST["快轨语音：离线ASR + DeepSeek/Qwen4 + Edge TTS<br/>常规短指令默认主力"]
    end

    subgraph Cloud["Layer 3 · OpenAI GPT-Live-1.2 云端实时层（按需唤起）"]
        API["POST /v1/live/sessions<br/>WebRTC 媒体面（全双工音视频）"]
        SB["WSS /v1/live/sessions/{id}/attach<br/>Sideband 控制面（委派/字幕/强关/权威计费）"]
    end

    PAD <-->|"WebRTC 音频/可选视频（浏览器硬件AEC）"| API
    CON <-->|"WebRTC 音频 + 单窗 getDisplayMedia"| API
    DESK -.->|"Phase 2: WKWebView 音频轨"| API

    PAD & CON & DESK <-->|"HTTPS / WS（同源 + LAN会话 / 桥接令牌）"| GW
    GW <-->|"SDP Offer/Answer（持Keychain密钥）"| API
    GW <-->|"Sideband WS（Client Delegation / session.close）"| SB
    GW <--> VE
    GW <--> DB
    GW --- KC
    DESK <--> VIS
    DESK <--> FAST
```

### 3.2 建连、委派与服务端强关核心时序

```mermaid
sequenceDiagram
    participant C as 终端浏览器 (/pad 或 /console)
    participant S as apps/server (LiveGateway)
    participant V as VoiceEngine (工具与安全引擎)
    participant O as OpenAI GPT-Live-1.2

    C->>C: 创建 RTCPeerConnection + 采集音频(+可选Opt-in视频)<br/>生成 SDP Offer
    C->>S: POST /api/v1/live/sessions { terminalId, profile, videoMode, sdpOffer }
    S->>S: 鉴权 + 并发槽位(≤1) + 日预算核验 + Keychain读密钥
    S->>O: POST /v1/live/sessions { session(model=gpt-live-1.2, delegation=client), transport(sdp) }
    O-->>S: 201 { session.id, transport.sdp(Answer) }
    S->>O: WSS /v1/live/sessions/{id}/attach (建立 Sideband 控制面)
    S-->>C: 201 { liveSessionId, sdpAnswer, limits, expiresAt }
    C->>O: WebRTC ICE/DTLS 媒体直连建立（全双工通话开始）

    Note over C,O: 用户随时说话/打断，实时音视频流经 WebRTC 直通

    O-->>S: Sideband: session.delegation.created (需查家居/研发/记备忘)
    S->>V: 执行确定性白名单工具（含 L0~L2 校验、HA 回读、脱敏）
    V-->>S: 返回脱敏事实结果（绝不含密钥/源码/路径）
    S->>O: Sideband: 回传委派结果（线协议事件名由 Step 0 实测锁定）
    O-->>C: 实时自然语音口语化播报事实结果

    alt 用户挂断 / 静默60s超时 / 满10分钟 / 日预算触发 / 管理员强断
        S->>O: Sideband: session.close
        O-->>S: Sideband: session.closed (含权威 usage.seconds)
        S->>S: 写入 SQLite live_usage_ledger + 释放槽位 + WS 广播关闭
    end
```

---

## 4. Phase 1 核心子系统详细设计（Swift 零改动 · 优先交付）

### 4.1 Keychain 凭据管理与安全隔离
沿用现有 [voice-keychain.ts](file:///Users/wxg/.t3/worktrees/ai-desk/t3-4f1eb92f-9b8c4eed973cc831/apps/server/src/voice-keychain.ts) 的零明文范式，新增独立 Keychain Service（与 DeepSeek 快轨解耦，互不覆盖）：

- **Keychain Service**：`com.ai-desk.live-llm`
- **Accounts**：
  - `api-key`：OpenAI API Key（严禁回显、严禁写入 SQLite/日志/响应）
  - `base-url`：默认 `https://api.openai.com/v1`（仅允许 HTTPS 官方/合规网关域名，拒绝公网明文 HTTP、`userinfo`、重定向 `redirect: "error"`；测试可允许本机回环 mock）
  - `model`：默认 `gpt-live-1.2`（正则 `^[A-Za-z0-9._:/-]{1,128}$`）
- **CLI 工具**：`pnpm --filter @ai-desk/server live:keychain --set`（仅支持 stdin 经 `security -i` 写入，零明文命令行参数）与 `--status` / `--delete`。
- **LAN 网关准入**：在 [lan-gateway.ts](file:///Users/wxg/.t3/worktrees/ai-desk/t3-4f1eb92f-9b8c4eed973cc831/apps/server/src/lan-gateway.ts) 中，`/api/v1/live/*` 全部要求有效局域网管理员 Session（或回环管理员令牌）+ 同源 `Origin` 校验 + 严格写限流；`POST /api/v1/live/sessions` 的 SDP 请求体上限为 `64 KiB`（防大包 DoS）。

### 4.2 `LiveGateway` 状态机、预算账本与防漏费机制
- **会话状态机**：`idle` → `connecting`（单飞锁，超时 10s 自动回滚）→ `active` → `closing` → `closed` / `failed`。
- **媒体模态追踪**：服务端精确记录 `audioStartedAt`、`videoEnabled` 及每段视频轨开关时间片（`POST /api/v1/live/sessions/:id/media` 上报视频轨开/关，同时结合建连 `videoMode` 保守估价），防止计费估算偏低。
- **三道服务端强控护栏**：
  1. **前端失联兜底**：前端每 `10s` 发送轻量心跳 `POST /api/v1/live/sessions/:id/heartbeat`（附带本地当前音/视频轨激活状态）；超过 `25s` 无心跳且 Sideband 无新语音活动，服务端直接发 `session.close`；
  2. **静默超时**：Sideband 连续 `idleTimeoutSec`（默认 `60s`）未观测到用户说话或有效回复事件，自动关闭会话；
  3. **单次与每日配额**：单次硬上限默认 `600s`（10 分钟）；SQLite 每日（按 `Asia/Shanghai` 自然日）汇总 `live_usage_ledger` 中 `estimated_cost_usd`，建连前若已达 `dailyBudgetUsd` 拒绝建连；运行中每 15 秒估算当前会话增量，触达当日硬上限立即通过 Sideband `session.close` 温和结束并通知前端。
- **单价配置表（可随官方调价在服务端常量更新）**：
  - `audioPerMinUsd = 0.05`
  - `videoLayerPerMinUsd = 0.02`（含视频合计 `$0.07/min`）
  - 后端委派若仅走本地确定性工具，增量模型费为 `$0`；若未来扩展外部深度模型委派，单独计入 `delegation_cost_usd`。

### 4.3 `Client Delegation` 工具路由与防幻觉护栏
在建连 `instructions` 中明确要求 `gpt-live-1.2`：
- 中文口语化、自然简练，支持随时打断；
- 凡涉及实时状态、家居控制、天气、闹钟、记忆、备忘录、副屏切换，**必须委派给本地客户端工具，严禁凭空编造数字或设备状态**。

| 工具域 | 允许在 Live 委派的能力 | 复用现有模块 | 安全与防幻觉边界 |
| --- | --- | --- | --- |
| 研发与主机（L0） | 查当前 T3 Code 运行/重点任务、主机 CPU/内存/磁盘、模型用量与配额 | `VoiceEngine` / `DeskStore` / `ModelUsageSampler` | 严格脱敏，禁路径/源码/提示词/命令输出 |
| 家居查询与控制（L0～L2） | 全屋只读目录与设备统计、白名单内灯光/空调/窗帘控制与场景触发 | `voice-home.ts` / `@ai-desk/ha-client` / `home-scenes.ts` | L3/L4 硬拒绝；强制走服务端白名单解析；回传服务端生成的确定性事实文案（`accepted_unconfirmed` 禁猜模式） |
| 时间与提醒 | 北京时间、天气、设/查/取消/应答闹钟 | `voice-weather.ts` / `voice-reminders.ts` | 沿用现有 10 次循环、主机兜底双端响铃与敏感标题过滤 |
| 记忆与备忘 | `remember_memory` / `forget_memory` / `list_memories`、生成 Obsidian 备忘草稿 | `store.ts` / `memos.ts` | 记忆拒绝密钥/路径；备忘**仅写入待确认草稿**（需 `/console` 人工确认发布，严禁 Live 直接写 Vault 文件） |
| 副屏联动 | 切换 `/desk` 右侧面板（主机/用量/家居/轮播） | `panel_command` WS | L0 只读视图切换 |
| **明确禁止暴露** | 白名单语音增删、L3 电脑关机、L4 门锁/燃气/电热、修改 T3 Code / 执行命令、修改管理凭据 | — | **根本不注册进 Live 委派工具集** |

> **关键防超时机制**：单个委派工具执行加 `12s` 硬超时；耗时查询（如 HA 回读或天气接口）先由 `gpt-live-1.2` 自然过渡一句“我帮你看一下”，工具返回后服务端经 Sideband 注入脱敏结果继续播报。

### 4.4 场景 A：`/pad` 移动终端全双工语音 & 看题伴学模式
复用现有 [PadPage.tsx](file:///Users/wxg/.t3/worktrees/ai-desk/t3-4f1eb92f-9b8c4eed973cc831/apps/ui/src/pages/PadPage.tsx) 与 V1.4 多终端 `terminalId` 机制：
- **两种轻量情景预设（Profile）**：
  1. **`companion_audio`（全屋移动全双工语音）**：仅开麦克风音频轨（`$0.05/min`），适合手机随身聊家居、查研发进度、设提醒与连续闲聊；`speech_eagerness` 默认 `medium`。
  2. **`homework_tutor`（写作业实时看题伴学）**：音频轨 + 显式开启摄像头视频轨（`$0.07/min`，优先后置摄像头对准作业本，支持前后镜头一键切换）；`speech_eagerness` 默认 `low`（给孩子留出思考停顿，不抢话），System Prompt 锁定“启发式逐步引导、不直接甩最终答案”。
- **与 V1.4 本地 `Vision` 护姿的协同与防抢摄像头规则**：
  - iPadOS Safari / Android Chrome 同页面同时抢占两个独立 `getUserMedia` 视频流极易触发黑屏或轨失效；
  - 因此当 `/pad` 进入 `homework_tutor` 开启云端 Live 视频轨时，前端自动暂停该终端的本地 Apple `Vision` JPEG 抽帧上报（上报 `liveVideoActive: true`，服务端温柔冻结该终端护姿计时且不误报离席）；用户点击「结束看题」关闭 Live 会话后，自动恢复原护姿模式与摄像头抽帧。
- **防锁屏漏费**：监听 `visibilitychange` / `pagehide`：一旦进入后台或锁屏，立即停止本地音视频轨并调用 `POST /api/v1/live/sessions/:id/close`（`keepalive: true`），同时受服务端 25s 心跳兜底保护。

### 4.5 场景 B：`/console` 桌面单窗看屏研发排障副驾驶
在 `/console` 新增「实时多模态（Live）」工作区入口（兼顾新版侧栏与经典版入口）：
- **情景预设 `dev_screen_copilot`**：
  - 点击「开启看屏讨论」前弹出简明一次性安全确认卡：**提醒仅选择目标应用窗口，避免共享含 `.env`/Keychain/Token 的终端窗口**；
  - 调用浏览器标准 `navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 2, max: 5 }, width: { max: 1280 }, height: { max: 720 } }, audio: false })` + `getUserMedia({ audio: true })`（限制帧率 2～5fps 既清晰看代码/UI 又大幅节省带宽与端侧功耗）；
  - 若用户在系统原生弹窗中取消共享或点击浏览器自带「停止共享」浮条，实时监听 `videoTrack.onended`：自动降级为纯音频或按配置一键挂断，并立刻上报服务端停止视频层计费计时。
- **研发联动增强**：
  - 会话建连时自动注入当前脱敏研发上下文摘要（活跃项目名、最近终态、主机健康状态，绝不含路径与源码）；
  - 讨论中可随时口头说「把刚才的排查结论存成备忘草稿」，经 `Client Delegation` 落入 `MEM-01` 草稿箱，开发者在 `/console` 复核后一键写入 Obsidian。
- **`/desk` 副屏实时状态仪**：
  - 任何终端开启含视频/看屏的 Live 会话时，`/desk` 5 英寸副屏顶部呈现醒目红点胶囊：**`LIVE 看屏中 · 02:14 · ¥0.9`**（主机/看屏端），纯音频显示青绿色 **`LIVE 通话中 · 01:05`**，保证物理可见、绝不“忘了关”。

### 4.6 SQLite Schema 与 HTTP / WS 增量契约概览
> 详细字段与鉴权规则见 [SPEC.md §15](../../SPEC.md#15-v15-草案--gpt-live-12-全双工实时多模态网关契约)。

1. **新增 3 张 SQLite 表（零原图、零密钥、零未脱敏正文）**：
   - `live_settings`（单行配置）：`enabled`、`default_voice`、`speech_eagerness`、`max_session_seconds`、`idle_timeout_seconds`、`daily_budget_usd`、`max_concurrent_sessions`、`updated_at`
   - `live_sessions`（会话审计，保留 30 天）：`id`、`openai_session_id`、`terminal_id`、`profile`、`state`、`video_used`、`started_at`、`ended_at`、`end_reason`、`audio_seconds`、`video_seconds`、`estimated_cost_usd`、`delegation_count`
   - `live_usage_ledger`（按自然日聚合账本，保留 90 天）：`date_shanghai`、`session_count`、`audio_seconds`、`video_seconds`、`estimated_cost_usd`、`updated_at`
2. **新增 HTTP 端点（全部位于 `/api/v1/live/*`）**：
   - `GET /api/v1/live/status`：返回配置状态（不含 Key）、当前活跃会话脱敏概览、今日用量与剩余预算
   - `POST /api/v1/live/settings`：控制台管理员更新参数与日预算上限
   - `POST /api/v1/live/sessions`：代理 SDP Offer 建连并返回 SDP Answer + 限额元数据
   - `POST /api/v1/live/sessions/:id/heartbeat`：10s 续活 + 视频轨开关状态同步
   - `POST /api/v1/live/sessions/:id/close`：主动结束会话（也供控制台管理员强制踢断）
3. **WS 实时流扩展（`WS /api/v1/stream`）**：
   - 新增 `{ kind: "live_status", live }`（全局活跃态/今日用量，供 `/desk` 与 `/console` 展示）
   - 新增定向 `{ kind: "live_event", terminalId, liveSessionId, event }`（脱敏实时字幕、工具委派进度、预算预警、强制断开原因）

---

## 5. Phase 2 演进设计（Mac mini 主桌面双轨自适应语音引擎）

> **准入门槛**：Phase 1 稳定运行并完成日常使用频次与费用复盘，且 **Step 0 的 `P0-AEC`（`UGREEN CM769` + `Mac mini 扬声器` 远场回声实测）与 `VOICE-MIC` 锁麦就绪**后再启动，严禁未经实测直接引入重型第三方 WebRTC SDK。

### 5.1 快轨 ⇄ Live 轨双态路由
- **默认常驻（快轨，¥0 监听）**：沿用 Swift `VoiceController` 离线 `SFSpeechRecognizer` 唤醒与短指令直达。
- **切入 Live 轨**：
  - 说专属口令（如「你好小桌，进入实时对话」/「小桌聊聊」）或按全局快捷键 `⌘⇧L`；
  - Swift 暂停 `AVAudioEngine` 并释放麦克风独占 → 通知内部隐藏 `WKWebView` 音频桥页（加载 `http://127.0.0.1:4170/desk?liveBridge=1` 并持本机隔离令牌）发起纯音频 WebRTC Live 会话；
  - 复用 `AI Desk.app` 已签发的持久化本机代码签名（[SPEC.md §9.6](../../SPEC.md#L232-L234)），麦克风授权一次性复用不弹窗。
- **退出并交还麦权**：
  - 说「退出实时对话」/ 按 `⌘⇧L` / `⌘⇧M` 静音 / 静默 60s / 预算到期 → 关闭 WebRTC 音频轨并由服务端 `session.close` → `WKWebView` 回执释放完成后，Swift `VoiceController` 延迟 250ms 重建 `AVAudioEngine` 恢复免费常驻唤醒。
- **降级兜底**：若实机验收发现 `WKWebView` 在 `UGREEN CM769` + `Mac mini 扬声器` 下的远场 AEC 达不到全双工不自听标准，则 Phase 2 优先支持“佩戴耳机/回声消除麦克风模式”或直接保留桌面浏览器 `/console` 作为主机音频入口，绝不破坏现网稳定的离线唤醒体验。

---

## 6. Step 0 实机探针计划（编码前 15 分钟必过门禁）

在进入 Wave 1 业务编码前，须在 `scripts/probe-gpt-live.mjs`（一次性本地验证脚本，不合入生产路径，凭据走 Keychain 或临时 stdin，严禁明文落盘）验证 4 项事实并落盘脱敏证据至 `docs/evidence/v1.5-live-probe.md`：

| 探针编号 | 验证目标 | 通过判据 | 锁定内容 |
| --- | --- | --- | --- |
| `P0-NET` | 本机网络/代理环境下的 WebRTC ICE/DTLS 连通性 | Mac mini 与局域网 iPad 均能在 `≤ 3s` 内完成 SDP 交换与音频首包往返 | 确认是否需要配置透明代理/TURN，排查 UDP 丢包 |
| `P0-WIRE` | 实测 `POST /v1/live/sessions` + `wss://.../attach` Sideband + `delegation.type = "client"` 线协议 | 抓取 1 次完整建连、1 次 `session.delegation.created` 触发与结果回传、1 次 `session.close` 与 `session.closed(usage.seconds)` 脱敏样本 | **锁定精确 JSON 字段名与委派回传事件类型，回写 `SPEC.md §15`** |
| `P0-PAD` | iPad Safari / 手机 Chrome 全双工 AEC 与后置摄像头看题清晰度 | 外放通话无自听循环打断；720p@2fps 拍纸质算式/文字可准确读出并互动 | 锁定 `/pad` 默认视频分辨率、帧率与 `speech_eagerness` |
| `P0-AEC`（Phase 2 前置） | Mac mini `UGREEN CM769` + `Mac mini 扬声器` 在 `WKWebView` / Chrome 下的远场 AEC | 外放播报期间无回声自触发，人声插话可在 `< 500ms` 内打断 | 决定 Phase 2 采用 `WKWebView` 全免手还是限定耳机/桌面浏览器 |

---

## 7. 验收用例矩阵（`L01`～`L08`）

| 用例 | 名称 | 验收判据（实机 + 自动化） | 归属阶段 |
| --- | --- | --- | --- |
| `L01` | Keychain 隔离与零泄露 | `live:keychain` stdin 写入成功；浏览器响应、WS、日志、SQLite 与 `self-check` 均零明文 API Key | Phase 1 |
| `L02` | SDP 代理与 Sideband 强关防漏费 | 浏览器直接强制关闭/断网后，服务端在 `≤ 25s` 内经 Sideband 发送 `session.close` 并完成 `live_usage_ledger` 权威入账 | Phase 1 |
| `L03` | 并发锁与日预算硬熔断 | 第 2 台终端同时建连返回 `409 live_capacity_full`；达到 `dailyBudgetUsd` 后建连返回 `429` 且在途会话被服务端温和终止 | Phase 1 |
| `L04` | `Client Delegation` 安全与防幻觉 | Live 语音查研发、查/控白名单 L1/L2 家居与回读准确；尝试 L3 关机、L4 门锁、白名单增删或读取本地路径全部被服务端硬拒绝 | Phase 1 |
| `L05` | `/pad` 看题伴学与护姿协同 | iPad 开启 `homework_tutor` 时原护姿抽帧安全暂停且不误报离席；支持边拍题边打断追问；挂断后自动恢复护姿与零上传态 | Phase 1 |
| `L06` | `/console` 单窗看屏与备忘草稿 | 桌面选择单窗共享期间 `/desk` 副屏亮起红色「LIVE 共享中」；停止共享即停止视频计费；口头总结可生成 `MEM-01` 待确认草稿 | Phase 1 |
| `L07` | 降级与零回归 | 未配置 OpenAI Key 或超预算时，原有 V0.5～V1.4 研发副屏、飞书 5s 推送、本地护姿与 DeepSeek+Edge TTS 语音 100% 无感可用 | Phase 1 |
| `L08` | 主桌面双轨麦权交接与远场 AEC | 口令/`⌘⇧L` 从免费唤醒切入 Live 通话、随时打断、退出后 `≤ 1s` 自动恢复离线唤醒，无卡麦与自听死循环 | Phase 2 |

---

## 8. 多模型双态并行开发排期（遵循 `AGENTS.md §4 & §7`）

> 派单前执行 `bash scripts/probe-local-llm.sh`：
> - **模式 A（Strata 开机）**：常规工具/API 封装/前端单测与控制台配置子页由 **`OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K`** 串行微切片承接（`max_concurrency = 1`，单单 ≤3 文件/≤300 行，2 轮失败自动升级云端）；
> - **模式 B（Strata 关机）**：常规切片改由 **`DeepSeek V4.1 Flash`** 承接，核心后端/状态机与协议引擎由 **`Codex 6.2 Sol`** 主力负责；
> - **异厂独立只读审查**：严格遵循 Antigravity ⇄ Codex 6.2 Sol 交叉审查；默认禁用 Astra / Carbon。

### Phase 1 排期（`LIVE-00` ～ `LIVE-08`，Swift 零改动）

| 编号 | 波次 | 范围与文件所有权 | 推荐模型 / 并发约束 | 验收产出 |
| --- | --- | --- | --- | --- |
| `LIVE-00` | Wave 0 | 落盘本设计文档、`SPEC.md §15` 草案与 `TASKS.md` 排期；完成后锁定 `@ai-desk/shared` Live 共享类型 | Antigravity · Gemini 4 Neon（主控） | 设计文档 + 契约草案 + 共享类型 |
| `LIVE-01` | Step 0 探针 | 编写临时探针脚本完成 `P0-NET` / `P0-WIRE` / `P0-PAD` 实机验证，回写精确 Sideband 委派事件契约至 `SPEC.md §15` | 主控 + 项目负责人（真机与 Key） | `docs/evidence/v1.5-live-probe.md` + 锁定线协议 |
| `LIVE-02` | Wave 1 | `apps/server` 凭据与存储切片：`live-keychain.ts`、`live-keychain-cli.ts`（`security -i` stdin）、SQLite 3 表迁移与 `live_usage_ledger` 读写单测 | OpenCode · Qwen4-35B 128K（模式 A）/ DeepSeek Flash（模式 B），微切片 ≤3 文件 | Keychain + SQLite 账本单测全绿 |
| `LIVE-03` | Wave 1 | `apps/server` 核心协议与网关：`live-gateway.ts`（SDP 代理、Sideband WS 控制面、心跳/静默/时长/日预算硬熔断、`Client Delegation` 对接 `VoiceEngine`、`/api/v1/live/*` 路由与 `lan-gateway.ts` 安全策略）+ 隔离 Mock 单测 | **Codex 6.2 Sol**（Cloud，独立 worktree，与 `LIVE-02` 协调不碰同文件） | Server Live 网关/熔断/委派全量单测绿 |
| `LIVE-04` | Wave 2 | `apps/ui/src/lib/live-rtc.ts` & 单测：浏览器 WebRTC 封装（音频/可选摄像头/单窗 `getDisplayMedia`、10s 心跳、`visibilitychange` 防漏费挂断、媒体轨状态同步）+ `api.ts` 客户端 | OpenCode · Qwen4-35B 128K（Local 串行接续）/ DeepSeek Flash | 纯逻辑 + Mock RTCPeerConnection 单测绿 |
| `LIVE-05` | Wave 2 | `apps/ui` 核心视觉与交互：`/pad` 全双工通话与 `homework_tutor` 看题模式（含护姿暂停/恢复协同）、`/console` 单窗看屏排障副驾驶与安全确认卡、`/desk` 5 英寸副屏醒目「LIVE 中」状态条 | **Antigravity · Gemini 4 Neon**（Cloud UI，独立 worktree） | UI 构建通过 + 800×480 / 1280×720 / 移动竖屏视口验收 |
| `LIVE-06` | Wave 2 | `apps/ui` 控制台配置页：`ConsoleLiveSection.tsx`（开关、音色、`speech_eagerness`、日预算设置、活跃会话强制挂断与消费账本历史）+ 前端单测 | OpenCode · Qwen4-35B 128K（Local 串行微切片） | 控制台配置与单测全绿 |
| `LIVE-07` | Wave 3 | 全分支集成 + 异厂交叉只读终审（Antigravity 审 Codex 网关与 Local 切片；Codex 6.2 Sol 审 Antigravity UI、安全与预算边界）并闭环全部 P0/P1 | **Antigravity ⇄ Codex 6.2 Sol**（并行双路只读） | 0 P0 / 0 未闭环 P1，全仓门禁全绿 |
| `LIVE-08` | Wave 4 | `self-check.sh` 扩展 Keychain/脱敏检查、PR 合入、Mac mini 热部署与实机 `L01～L07` 验收留证 | 主控 + 项目负责人（真机） | `docs/evidence/v1.5-live-acceptance.md` |

### Phase 2 排期（`LIVE-09` ～ `LIVE-12`，待 Phase 1 稳定 + `P0-AEC` & `VOICE-MIC` 就绪后启动）

| 编号 | 波次 | 范围与文件所有权 | 推荐模型 | 验收产出 |
| --- | --- | --- | --- | --- |
| `LIVE-09` | Phase 2-W0 | 实测 `P0-AEC`（`UGREEN CM769` + `Mac mini 扬声器`），修订 `SPEC.md §15.5` 桌面双轨策略 | 主控 + 项目负责人 | AEC 实测结论与门禁放行 |
| `LIVE-10` | Phase 2-W1 | `apps/desk-shell`（Swift 6）：离线口令/`⌘⇧L` 触发双轨切换、`AVAudioEngine` 麦权挂起/恢复、`WKWebView` Live 音频桥生命周期与菜单栏开关 + Swift 单测 | **Codex 6.2 Sol**（Cloud，独立 worktree） | Swift 单测 + `-warnings-as-errors` 持久签名构建通过 |
| `LIVE-11` | Phase 2-W1 | `apps/ui`：`/desk` Live 音频桥接入、Live 角色动态表情、流式字幕与费用胶囊 + 单测 | **Antigravity · Gemini 4 Neon**（Cloud UI，独立 worktree） | `/desk` 1280×720 视口验收通过 |
| `LIVE-12` | Phase 2-W2 | 异厂交叉审查（Antigravity ⇄ Codex 6.2 Sol）、持久签名打包发布与实机 `L08` 验收 | 主控 + 异厂审查 + 负责人 | 双轨无缝切换验收通过 |
