# AI Desk · V1.5 Gemini Live 全双工实时多模态架构详细设计

> **版本定位**：V1.5（基于 Google **Gemini Live API** `BidiGenerateContent` 原生音视频 WebSocket 双向流，充分复用 Google 每月赠送的 Gemini API 额度，构建统一 `LiveGateway` 实时底座，分两阶段交付移动伴学、桌面看屏排障与主桌面双轨语音）  
> **设计日期**：2026-12-19（由原 GPT-Live-1.2 方案修订切换为 Gemini Live）  
> **前置基线**：`bad09ff`（V1.4 多终端独立隔离 + `QUOTA-AGY` 分组配额 + 视觉四档护姿）  
> **实施路线（已确认）**：**Step 0 模型发现与 WSS 线协议探针 → Phase 1（统一 `LiveGateway` 服务端 WSS 代理底座 + `/pad` 移动全双工语音/看题伴学 + `/console` 桌面单窗看屏研发副驾驶，Swift 零改动）→ Phase 2（Mac mini 主桌面双轨自适应语音引擎，Swift 6 原生 `URLSessionWebSocketTask` + `AVAudioEngine` VoiceProcessingIO 零第三方依赖直连）**  
> **工程规范**：遵守 [AGENTS.md](../../AGENTS.md)、[SPEC.md §15](../../SPEC.md#15-v15--gemini-live-全双工实时多模态网关契约phase-1-线协议已锁定) 与 [TASKS.md](../../TASKS.md)。

---

## 1. 为什么切换为 Gemini Live（与 AI Desk 的 5 大天然契合）

相比基于 WebRTC + 按分钟计费的 OpenAI GPT-Live-1.2，**Google Gemini Live API（`BidiGenerateContent` WebSocket）** 与项目负责人现有资源及 AI Desk 架构有 5 项决定性优势：

1. **吃 Google 每月赠送 API 额度，且单位成本低 60%～80%**：
   - Gemini Live 按实际 Token 计费（参考口径：音频输入 `$3/1M tokens` ≈ `$0.005/min`、音频输出 `$12/1M tokens` ≈ `$0.018/min`、1fps 图像输入 `$1/1M tokens` ≈ `$0.002/min`），**无 Standby 空转费**；配合本地 VAD / 按需建连与每日 Token 熔断，绝大多数日常场景可完全落在每月赠送额度内实现**零额外现金支出**。
2. **纯 WebSocket 双向流，彻底消除 WebRTC UDP/ICE 代理穿透难题**：
   - 终端仅需连接 Mac mini 局域网 HTTPS WebSocket（`wss://<mac-mini>/api/v1/live/ws`），由 `apps/server` 统一经标准出站 HTTPS/WSS 连接 `generativelanguage.googleapis.com`（兼容标准 HTTP/SOCKS 代理与透明代理，零 UDP 丢包坑）。
3. **服务端天然处于 In-Path 权威控制面（零密钥泄露 + 零假死漏费）**：
   - 无需向浏览器下发 API Key，也无需另建 Sideband 控制连接：所有 `setup`、`realtimeInput`、`toolCall`、`toolResponse`、`serverContent`、`usageMetadata`、`goAway` 均天然流经 `apps/server`；
   - 浏览器一旦断网、锁屏或关闭页面，服务端毫秒级感知客户端 WS 断开并**立即关闭上游 Gemini WSS**，彻底杜绝后台空跑扣额；
   - 所有 `toolCall` 在服务端原地拦截执行 `VoiceEngine` 确定性白名单工具并脱敏回传 `toolResponse`，前端无法伪造工具调用或绕过 L0～L4 安全边界。
4. **高度复用 AI Desk 现有 V1.3/V1.4 音视频采集资产**：
   - Gemini Live 原生输入为 **`audio/pcm;rate=16000`（16-bit LE 单声道 PCM）** + **`image/jpeg`（约 1fps 帧）**，原生输出为 **`audio/pcm;rate=24000`**；与我们在 V1.3/V1.4 中已经打磨成熟的 [pad-audio.ts](../../apps/ui/src/lib/pad-audio.ts)（16kHz PCM）及 160KB JPEG 抽帧管线高度一致。
5. **Phase 2 原生 macOS `AI Desk.app` 真正保持零第三方依赖**：
   - Swift 6 原生自带 `URLSessionWebSocketTask` + `AVAudioEngine`（含 Apple 系统级 `VoiceProcessingIO` 回声消除），无需引入第三方 WebRTC SDK，也不必绕弯路依赖 `WKWebView` 音频桥。

---

## 2. 不可妥协的 5 条核心架构铁律

### 铁律 1：绝不 24×7 常驻云端连接（按需建连 + 四道防超额护栏）
- **永远保留本地免费常驻入口**：本机离线 `SFSpeechRecognizer` 唤醒、`/pad` 与 `/console` 手动按键发起，平时零网络、零 Token 消耗。
- **四道服务端硬熔断**：
  1. **前端断连即刻止损**：客户端 WS 关闭或超过 `25s` 无心跳，服务端立即关闭上游 Gemini WSS 并落账；
  2. **静默自动挂断**：连续 `idleTimeoutSeconds`（默认 `60s`，范围 `20..180`）无有效人声活动或模型输出，服务端温和提示并自动断开；
  3. **单次会话时长硬上限**：默认 `maxSessionSeconds = 600`（10 分钟，范围 `60..900`；接近上游单 WS 10～15 分钟连接上限或收到 `goAway` 时提前提示，必要时按策略支持单次 `sessionResumption` 无缝续接，但不允许无限续接突破总时长上限）；
  4. **每日 Token / 估算费用硬上限**：实时累积上游 `usageMetadata`（按 `Asia/Shanghai` 自然日写入 SQLite `live_usage_ledger`），默认每日软/硬上限 `dailyBudgetUsd = 1.50`（或等价 `dailyMaxTotalTokens`，可按月赠送额度在 `/console` 自由调节）；超限后新会话返回 `429 live_budget_exceeded` 并平滑提示改用现网快轨（DeepSeek / 本地 Strata Qwen4 + Edge TTS）。

### 铁律 2：API Key 永不出 Mac mini + 全链路服务端代理
- Gemini API Key 仅存 macOS Keychain（service `com.ai-desk.gemini-live`），由 `apps/server` 出站连接上游时通过 **`x-goog-api-key` 请求头**传递（严禁拼进日志或返回给前端；若上游端点要求 query 参数则仅在内存中组装且脱敏错误对象）。
- 浏览器与 `apps/server` 之间只走已受局域网 HTTPS + 管理员 Session Cookie / 本机管理员令牌保护的内部协议 `WS /api/v1/live/ws`，**绝不暴露任何公网入口**。

### 铁律 3：服务端原位拦截 `toolCall`，死守 L0～L4 与脱敏红线
- 在 `BidiGenerateContentSetup.tools` 中仅向 Gemini 声明经过裁剪的白名单函数签名；
- 当上游下发 `toolCall`（含一个或多个 `functionCalls`）时，**服务端直接原地拦截执行**（绝不转发给浏览器执行），并同步下发轻量状态事件（如「正在查询家居状态…」）供 UI 展示：
  - 复用 `VoiceEngine` 全部确定性校验与红线：L0～L2 白名单、L3 关机与 L4 门锁/安防/燃气/电热硬拒绝（`403 forbidden_l4_device`）、HA 实体解析与三阶段回读（`accepted_unconfirmed` 诚实文案，禁猜空调模式）、全字段脱敏（严禁 `workspace_root`/源码/提示词/命令输出/Keychain 凭据外发）；
  - 处理 `toolCallCancellation`：若用户在工具执行中途打断说话且 Gemini 下发 `toolCallCancellation`，服务端立即取消未发出的 `toolResponse` 注入（对不可逆的已受理 HA 指令仍照常完成本地审计记录）；
  - **严禁注册进 Gemini Live 工具集**：家居白名单语音增删（仍限本机原生麦 3 位数字确认，见 [SPEC.md §9.8](../../SPEC.md#L250-L251)）、L3 关机、L4 禁区设备、直接写 Obsidian Vault 终稿、直接改代码或操控 T3 Code 执行、修改管理凭据。

### 铁律 4：日常护姿 100% 本地零上传，云端视频帧严格显式 Opt-in
- Brio 505 与 `/pad` 日常坐姿、离席、护眼与手势检测继续 100% 留在本地 Apple `Vision` 内存推理（0 Token、0 原图上传）。
- 向 Gemini Live 发送 `image/jpeg` 视频帧默认关闭（`videoMode: "none"`），仅在用户手动开启 **「看题伴学」** 或 **「单窗看屏」** 并确认安全提示后按低帧率（默认 `1 fps`，上限 `2 fps`，单帧 `≤ 120 KB`）流式发送；期间来源终端与 `/desk` 5 英寸副屏必须醒目亮起红色 **「LIVE 视频/看屏中」** 状态条与一键中断按钮。

### 铁律 5：兼容 V1.4 多终端隔离与并发限额
- 每个 Live 会话严格绑定 `terminalId`（`"host"` 或 `t-<12位hex>`）与 `ownerKey`，实时字幕与语音输出仅回传来源终端；主机模式同步联动 `/desk` 副屏角色表情与对话气泡。
- 全局同时活跃的 Gemini Live 会话上限由 `AI_DESK_MAX_LIVE_SESSIONS` 控制（默认 **`1`**，范围 `1..2`），满额返回 `409 live_capacity_full` 并展示当前占用终端及管理员强制断开入口。

---

## 3. 端云三层协同总架构

### 3.1 分层职责图

```mermaid
flowchart TB
    subgraph Terminals["终端层（浏览器 AudioWorklet + Phase 2 原生 Swift）"]
        PAD["/pad 手机 & iPad 浏览器<br/>Phase 1：纯音频通话 / 1fps 摄像头看题伴学"]
        CON["/console 桌面浏览器<br/>Phase 1：1fps 单窗看屏研发副驾驶 + 额度/会话管理"]
        DESK["/desk 5英寸副屏 + AI Desk.app<br/>Phase 1：状态指示仪 · Phase 2：Swift 原生 WS + VoiceProcessingIO"]
    end

    subgraph Server["Mac mini M4 · apps/server 单进程核心服务（In-Path 权威代理）"]
        GW["GeminiLiveGateway<br/>WS 双向代理 · 原位 toolCall 拦截 · Token/时长/静默硬熔断"]
        VE["VoiceEngine 确定性工具总线<br/>L0~L2白名单 · L3/L4硬拦 · 脱敏 · 记忆/闹钟/备忘/T3只读"]
        DB[("SQLite desk.sqlite<br/>live_settings / live_sessions / live_usage_ledger")]
        KC[("macOS Keychain<br/>com.ai-desk.gemini-live")]
    end

    subgraph LocalFree["Layer 1 & 2 · 本地/经典常驻层"]
        VIS["Apple Vision 本地护姿/手势<br/>0费用 · 0原图上传"]
        FAST["快轨语音：离线ASR + DeepSeek/Qwen4 + Edge TTS<br/>常规短指令默认主力"]
    end

    subgraph Cloud["Layer 3 · Google Gemini Live API（吃每月赠送 API 额度）"]
        GEMINI["WSS BidiGenerateContent<br/>16kHz PCM + 1fps JPEG 输入 ⇄ 24kHz PCM + 字幕 + toolCall 输出"]
    end

    PAD <-->|"LAN HTTPS WS (/api/v1/live/ws)<br/>16kHz PCM + 可选 1fps JPEG ⇄ 24kHz PCM + 脱敏事件"| GW
    CON <-->|"LAN/回环 WS (/api/v1/live/ws)<br/>16kHz PCM + 单窗 1fps JPEG ⇄ 24kHz PCM + 脱敏事件"| GW
    DESK -.->|"Phase 2: 回环 WS + 桥接令牌"| GW

    GW <-->|"出站 WSS (x-goog-api-key)<br/>BidiGenerateContent + ContextCompression"| GEMINI
    GW <--> VE
    GW <--> DB
    GW --- KC
    DESK <--> VIS
    DESK <--> FAST
```

### 3.2 建连、全双工打断、原位工具调用与止损时序

```mermaid
sequenceDiagram
    participant C as 终端 (/pad 或 /console)
    participant S as apps/server (GeminiLiveGateway)
    participant V as VoiceEngine (本地安全与工具层)
    participant G as Google Gemini Live (BidiGenerateContent)

    C->>S: POST /api/v1/live/sessions { terminalId, profile, videoMode }
    S->>S: 鉴权 + 并发槽位(≤1) + 日额度/预算核验 + 签发一次性短票据 liveSessionId
    S-->>C: 201 { liveSessionId, wsPath, limits, expiresAt }

    C->>S: WS /api/v1/live/ws?sessionId=<id> (同源 + LAN Cookie / 桥接令牌)
    S->>G: WSS BidiGenerateContent (Header: x-goog-api-key)
    S->>G: BidiGenerateContentSetup (model, AUDIO, voice, instructions, tools, contextWindowCompression)
    G-->>S: setupComplete
    S-->>C: { kind: "ready", model, limits }

    loop 全双工音视频流
        C->>S: 二进制/JSON 16kHz PCM 块 (+ 可选 1fps JPEG 帧)
        S->>G: realtimeInput (audio/pcm;rate=16000 / image/jpeg)
        G-->>S: serverContent (24kHz PCM 音频块 + 转写字幕 + interrupted)
        S-->>C: 流式下发 24kHz PCM 播放 + 脱敏字幕（收到 interrupted 立即清空播放队列）
    end

    opt 模型触发工具调用
        G-->>S: toolCall { functionCalls: [{ id, name, args }] }
        S-->>C: { kind: "tool_status", label: "正在查询家居状态..." }
        S->>V: 在服务端原地校验并执行白名单工具（含 L0~L2 与脱敏）
        V-->>S: 返回脱敏事实结论
        S->>G: toolResponse { functionResponses: [{ id, name, response }] }
        G-->>S: 自然中文语音播报事实结果
    end

    opt 计费、静默、超限或前端断连
        G-->>S: usageMetadata (精确累计 Token 统计)
        S->>S: 实时更新估算费用与今日账本
        alt 前端关闭/断网 / 静默60s / 满10分钟 / 日预算触发 / 管理员强断
            S->>G: 立即关闭上游 WSS
            S->>S: 持久化 live_sessions & live_usage_ledger + 释放槽位 + 广播 WS
        end
    end
```

---

## 4. Phase 1 核心子系统详细设计（Swift 零改动 · 优先交付）

### 4.1 Keychain 凭据管理与安全边界
沿用 [voice-keychain.ts](../../apps/server/src/voice-keychain.ts) 零明文范式，新增独立 Keychain Service：

- **Keychain Service**：`com.ai-desk.gemini-live`
- **Accounts**：
  - `api-key`：Google AI Studio / Gemini API Key（严禁回显、严禁入库/日志/浏览器响应）
  - `base-url`：默认 `https://generativelanguage.googleapis.com`（仅允许 HTTPS 官方/合规网关或测试用本机回环地址，拒绝明文公网 HTTP、`userinfo` 与 `redirect: "error"`）
  - `model`：默认由 Step 0 探针从用户账号可用 `bidiGenerateContent` 列表中选定最优原生音频模型（如 `gemini-live-1` / `gemini-3.8-live` / `gemini-2.5-flash-native-audio-*`，配置正则 `^[A-Za-z0-9._:/-]{1,128}$`）
- **CLI 工具**：`pnpm --filter @ai-desk/server live:keychain --set-api-key | --set-base-url | --set-model | --status | --delete`（全部经 stdin `security -i` 写入，零明文参数）。
- **LAN 网关放行与限流**（[lan-gateway.ts](../../apps/server/src/lan-gateway.ts)）：
  - HTTP `/api/v1/live/*` 与升级路径 `WS /api/v1/live/ws` 强制校验有效管理员 Session（或回环管理员令牌）+ 同源 `Origin`；
  - 针对 `/api/v1/live/ws` 放宽单帧载荷上限至 `256 KiB`（支持 16kHz PCM 块与 `≤ 120 KB` JPEG 帧），并保持对原 `/api/v1/stream` 的 `4 KiB` 小包护栏不变。

### 4.2 `GeminiLiveGateway` 协议适配、音频帧格式与预算账本
- **音频流契约（低延迟、抗抖动）**：
  - **上行（终端 → 服务端 → Gemini）**：`16kHz`、单声道、`16-bit signed little-endian PCM`（MIME `audio/pcm;rate=16000`），每 `40ms～100ms` 打包一帧（约 `1.28～3.2 KB`），配合前端回声消除（`echoCancellation: true`）与轻量能量门控（静音期可节流，降低无效音频 Token 消耗）；
  - **下行（Gemini → 服务端 → 终端）**：`24kHz`、单声道、`16-bit signed little-endian PCM`，前端 `AudioWorklet` 环形缓冲平滑播放；一旦服务端转发 `serverContent.interrupted = true`，前端**毫秒级清空播放缓冲**，实现自然插话打断。
- **视频帧契约（显式 Opt-in）**：
  - 仅在 `videoMode !== "none"` 且用户明确开启时，每 `1000ms`（`1 fps`，可配上限 `2 fps`）采集一帧 `JPEG`（最长边 `≤ 768px` 或桌面看屏 `≤ 1280px`、质量 `0.65`、字节上限 `120 KiB`），经服务端校验大小与频率后封装为 `realtimeInput` 发送给 Gemini，零落盘。
- **长上下文压缩与优雅结束**：
  - 在 `BidiGenerateContentSetup` 中默认开启 `contextWindowCompression`（滑动窗口压缩），避免多轮对话上下文无限膨胀导致 Token 滚雪球暴涨；
  - 监听上游 `goAway` 预告消息（连接即将到上游生命周期上限前），提前通知前端准备收尾，若仍在有效预算与单次总时长内，可选用 `sessionResumptionUpdate` handle 无感重连一次。
- **精确 Token 账本与估算费用**：
  - 从上游 `usageMetadata` 提取并累加 `inputAudioTokens`、`inputVideoTokens`、`inputTextTokens`、`outputAudioTokens`、`outputTextTokens`、`totalTokens`；
  - 结合内置参考费率表（音频输入 `$3/1M`、音频输出 `$12/1M`、视频/图输入 `$1/1M`、文本输入 `$0.75/1M`、文本输出 `$4.50/1M`，可配置调整）计算 `estimatedCostUsd`，同时记账 **Token 总量** 与 **估算美元**，方便对照 Google 每月赠送额度使用进度。

### 4.3 原位 `toolCall` 路由与防幻觉护栏
所有工具调用均由 `GeminiLiveGateway` 在服务端原地执行（单工具调用超时 `12s`），结果经脱敏后以 `BidiGenerateContentToolResponse` 回灌：

| 工具名（声明给 Gemini） | 能力范围 | 复用模块 | 防幻觉与安全边界 |
| --- | --- | --- | --- |
| `get_desk_status` | T3 Code 活跃任务、最近终态与主机状态 | `DeskStore` / `VoiceEngine` | 仅脱敏项目名/任务标题/状态，禁路径/源码/输出 |
| `get_host_metrics` / `get_model_usage` | Mac mini CPU/内存/磁盘与 Codex/Antigravity 配额 | `HostMetrics` / `ModelUsageSampler` | 严禁编造数字，无源标「不可读」 |
| `get_weather` / `get_current_time` | 默认/指定城市天气与精确北京时间 | `voice-weather.ts` / `voice-reminders.ts` | 严格按工具返回日期与数据回答 |
| `get_smart_home_status` | 全屋 L0 只读目录、在线计数与设备检索 | `voice-home.ts` | L4 实体已从目录层过滤 |
| `control_smart_home` / `trigger_home_scene` | 白名单内 L1 灯光、L2 空调/窗帘与工作/睡眠场景 | `@ai-desk/ha-client` / `home-scenes.ts` | L3/L4 硬拒绝；强制返回服务端生成的确定性事实文案（`accepted_unconfirmed` 禁猜模式） |
| `manage_reminders` | 设/查/取消/应答闹钟提醒 | `voice-reminders.ts` | 沿用 10 次循环、主机兜底与敏感词拦截 |
| `manage_memories` | 记住/忘记/列出长期记忆 | `store.ts` | 拒绝密钥/Token/路径写入 |
| `create_memo_draft` | 口头总结生成 `MEM-01` 待确认草稿 | `memos.ts` | **仅写草稿，不直接发布 Obsidian Vault** |
| `switch_desk_panel` | 切换 `/desk` 右侧面板 | `panel_command` WS | L0 只读视图切换 |
| **禁止注册** | 白名单语音增删、L3 关机、L4 禁区设备、修改 T3 Code / 执行命令、修改管理凭据 | — | 绝不出现在 `setup.tools` 声明中 |

### 4.4 场景 A：`/pad` 移动终端全双工语音 & 看题伴学模式
- **两种情景预设**：
  1. **`companion_audio`（全屋移动全双工语音）**：仅 16kHz 音频流（含浏览器硬件级 AEC + `AudioWorklet` 24kHz 播放 + 打断清队列），用于随身聊家居、查研发、设提醒。
  2. **`homework_tutor`（写作业实时看题伴学）**：音频流 + 显式开启后置/前置摄像头 `1 fps` JPEG 帧；System Prompt 锁定「中文启发式辅导老师，逐步引导思路、不直接给最终答案」，`automaticActivityDetection` 调大静默忍耐度，给孩子留思考停顿不抢话。
- **与 V1.4 本地 `Vision` 护姿协同**：
  - 开启 `homework_tutor` 摄像头流时，前端自动暂停该终端的 Apple `Vision` 本地护姿抽帧上报（服务端标记 `liveVideoActive: true` 冻结护姿计时，防 iPad Safari 抢摄像头且不误报离席）；挂断后立即自动恢复护姿监控。
- **防后台漏费**：监听 `visibilitychange` / `pagehide` 立即断开 WS 并释放音视频轨，服务端同步毫秒级关闭上游 Gemini WSS。

### 4.5 场景 B：`/console` 桌面单窗看屏研发排障副驾驶
- **情景预设 `dev_screen_copilot`**：
  - 开启前弹出一次性隐私提示卡（提醒仅选目标应用窗口、避开 `.env`/密钥终端窗口）；
  - 调用 `navigator.mediaDevices.getDisplayMedia({ video: { width: { max: 1280 }, height: { max: 720 }, frameRate: { max: 2 } }, audio: false })`，前端按 `1 fps` 抓帧编码 JPEG（`≤ 120 KB`）并辅以像素变化检测（画面完全静止超过 10s 时自动降频至 `0.2 fps`，大幅省图像 Token！）；
  - 监听 `videoTrack.onended` 自动降级纯音频或结束会话；
  - 支持口头说「把刚才的排查结论存成备忘草稿」落入 `MEM-01` 草稿箱，供人工复核写入 Obsidian；
  - `/desk` 5 英寸副屏同步亮起醒目红色 **`LIVE 看屏中 · 02:14`** 胶囊与一键停止入口。

### 4.6 SQLite Schema 与 HTTP / WS 契约概览
> 完整规范见 [SPEC.md §15](../../SPEC.md#15-v15--gemini-live-全双工实时多模态网关契约phase-1-线协议已锁定)。

- **3 张新表**：`live_settings`、`live_sessions`（保留 30 天）、`live_usage_ledger`（按北京时间自然日记录音频/视频/文本 Token、总 Token 与估算美元，保留 90 天）。
- **端点**：
  - `GET /api/v1/live/status`
  - `POST /api/v1/live/settings`
  - `POST /api/v1/live/sessions`（申请槽位与短票据）
  - `POST /api/v1/live/sessions/:id/close`（主动/管理员强断）
  - `WS /api/v1/live/ws?sessionId=<id>`（全双工音视频与脱敏控制帧通道）
- **现有 `WS /api/v1/stream` 扩展**：新增 `{ kind: "live_status", live }` 与按 `terminalId` 定向的 `{ kind: "live_event", terminalId, liveSessionId, event }`。

---

## 5. Phase 2 演进设计（Mac mini 主桌面双轨自适应语音引擎 · Swift 原生零依赖）

> **准入门槛**：Phase 1 稳定运行，且完成 `P0-AEC`（`UGREEN CM769` + `Mac mini 扬声器` 在 Apple `VoiceProcessingIO` 下的实机回声验证）与 `VOICE-MIC` 锁麦后启动。

- **双轨切换**：
  - 默认常驻快轨（Swift `SFSpeechRecognizer` 免费离线唤醒 + 本地确定性口令 + DeepSeek/Edge TTS）；
  - 说「你好小桌，进入实时对话」或按 `⌘⇧L` → Swift `VoiceController` 暂停离线识别，启动原生 `GeminiLiveAudioClient`（纯 Swift 6 `URLSessionWebSocketTask` 连 `ws://127.0.0.1:4170/api/v1/live/ws` 持 `voice-bridge.token` + `AVAudioEngine` 启用 `setVoiceProcessingEnabled(true)` 硬件回声消除，直接收发 16kHz/24kHz PCM，**零第三方依赖、无需 `WKWebView` 桥接**）；
  - 说「退出实时对话」/ 按 `⌘⇧L` / `⌘⇧M` / 静默超时 / 预算触顶 → 关闭 WS、释放 `VoiceProcessingIO` 引擎，延迟 250ms 无缝恢复免费离线唤醒。
- **`/desk` 副屏联动**：实时呈现 Live 角色动态表情、流式双语/中文对话气泡与今日赠送额度余量条。

---

## 6. Step 0 实机探针计划（`LIVE-01` · 10 分钟前置验证）

使用临时探针脚本验证 4 项关键事实并沉淀脱敏证据至 `docs/evidence/v1.5-live-probe.md`：

| 探针编号 | 验证目标 | 通过判据 | 锁定内容 |
| --- | --- | --- | --- |
| `P0-MODEL` | 调用 `GET /v1beta/models` 枚举当前 API Key 下所有支持 `bidiGenerateContent` 的可用模型 | 确认目标原生音频模型 ID 可用且有赠送额度 | **锁定默认 `model` ID 并回写 `SPEC.md §15`** |
| `P0-WIRE` | 实测 `WSS BidiGenerateContent` 握手（`setup` → `setupComplete`）、声明 1 个只读工具并触发 `toolCall` → `toolResponse`、采集 `serverContent`（24kHz PCM + 字幕）与 `usageMetadata` | 端到端首包响应 `< 1.5s`，工具调用与取消、Token 统计字段解析 100% 匹配 | **锁定 `setup`/`realtimeInput`/`toolCall`/`usageMetadata` 精确字段** |
| `P0-PAD` | 在 iPad Safari / 手机 Chrome 实测 `AudioWorklet` 16kHz 采集 + 24kHz 播放 + 打断清队列 + 1fps 后置拍题 | 无明显回声自触发，打断延迟 `< 400ms`，纸质算式可准确识别 | 锁定 `/pad` 默认音频块时长与 1fps JPEG 参数 |
| `P0-AEC`（Phase 2 前置） | Mac mini `UGREEN CM769` + `Mac mini 扬声器` 开启 Swift `VoiceProcessingIO` 实测 | 外放期间不自听打断，人声插话可即时截断 | 决定 Phase 2 放行标准 |

---

## 7. 验收用例矩阵（`L01`～`L08`）

| 用例 | 名称 | 验收判据 | 阶段 |
| --- | --- | --- | --- |
| `L01` | Keychain 隔离与零泄露 | `live:keychain` stdin 写入成功；浏览器、WS、SQLite、日志与 `self-check` 均零明文 Gemini Key | Phase 1 |
| `L02` | WS 代理与断连即刻止损 | 浏览器锁屏/强杀/断网后，服务端 `≤ 1s`（最坏心跳 `≤ 25s`）关闭上游 Gemini WSS 并准确写入 `live_usage_ledger` | Phase 1 |
| `L03` | 并发锁、静默超时与日额度熔断 | 第 2 端建连返回 `409`；静默 60s 自动关闭；达每日 Token/美元上限后返回 `429` 且在途会话温和终止 | Phase 1 |
| `L04` | 原位 `toolCall` 安全、取消与防幻觉 | 查研发、查/控白名单 L1/L2 家居准确且 `accepted_unconfirmed` 诚实播报；中途打断正确处理 `toolCallCancellation`；L3/L4/白名单改写/路径读取全拒 | Phase 1 |
| `L05` | `/pad` 看题伴学与护姿协同 | 开启 `homework_tutor` 时本地护姿抽帧暂停且不误报离席；1fps 拍题可实时打断追问；挂断自动恢复本地零上传护姿 | Phase 1 |
| `L06` | `/console` 单窗看屏、静止降频与备忘草稿 | 选单窗共享时 `/desk` 亮红色「LIVE 看屏中」；画面静止自动降频省额度；停止共享停发帧；口头结论可写 `MEM-01` 草稿 | Phase 1 |
| `L07` | 降级与零回归 | 未配 Gemini Key 或超额度时，V0.5～V1.4 副屏、飞书 5s、本地护姿与 DeepSeek+Edge TTS 100% 正常 | Phase 1 |
| `L08` | 主桌面原生 Swift 双轨切换与 `VoiceProcessingIO` | 口令/`⌘⇧L` 切入原生全双工、随时打断、退出后 `≤ 1s` 恢复离线唤醒，无卡麦与自听循环 | Phase 2 |

---

## 8. 多模型双态并行开发排期（遵循 `AGENTS.md §4 & §7`）

> 派单前执行 `bash scripts/probe-local-llm.sh`：
> - **模式 A（Strata 开机）**：常规切片交 **`OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K`**（`max_concurrency = 1`，单单 ≤3 文件/≤300 行，2 轮失败自动升云端）；
> - **模式 B（Strata 关机）**：常规切片交 **`DeepSeek V4.1 Flash`**，核心协议/网关/Swift 交 **`Codex 6.2 Sol`**；
> - **异厂独立只读审查**：严格遵循 **Antigravity ⇄ Codex 6.2 Sol** 交叉终审；默认禁用 Astra / Carbon。

### Phase 1 排期（`LIVE-00` ～ `LIVE-08`，Swift 零改动）

| 编号 | 波次 | 范围与文件所有权 | 推荐模型 / 并发约束 | 验收产出 |
| --- | --- | --- | --- | --- |
| `LIVE-00` | Wave 0 | 完成 Gemini Live 设计文档、`SPEC.md §15` 与 `TASKS.md`；待 `LIVE-01` 锁定模型与协议后补齐 `@ai-desk/shared` Live 共享类型 | Antigravity · Gemini 4 Neon（主控） | 设计文档 + 契约草案 + 共享类型 |
| `LIVE-01` | Step 0 探针 | 录入 Gemini API Key 至 `com.ai-desk.gemini-live` Keychain，执行 `P0-MODEL` / `P0-WIRE` / `P0-PAD`，输出 `docs/evidence/v1.5-live-probe.md` 并转正 `SPEC.md §15` | 主控 + 项目负责人（Key 与真机） | 实测可用模型 ID + 锁定精确线协议 |
| `LIVE-02` | Wave 1 | `apps/server` 凭据与账本：`live-keychain.ts`、`live-keychain-cli.ts`（`security -i` stdin）、SQLite 3 表迁移与 `live_usage_ledger`（Token + 美元双口径）单测 | OpenCode · Qwen4-35B 128K（模式 A）/ DeepSeek Flash（模式 B），微切片 ≤3 文件 | Keychain + SQLite 账本单测全绿 |
| `LIVE-03` | Wave 1 | `apps/server` 核心网关：`gemini-live-gateway.ts`（`BidiGenerateContent` 出站 WSS 代理、原位 `toolCall`/`toolCallCancellation` 接入 `VoiceEngine`、`contextWindowCompression`、`usageMetadata` 实时记账、并发/静默/时长/日额度硬熔断、`/api/v1/live/*` 与 `WS /api/v1/live/ws` 路由、`lan-gateway.ts` 放行与帧上限）+ Mock WSS 全套单测 | **Codex 6.2 Sol**（Cloud，独立 worktree） | Server Live 网关/原位委派/熔断单测全绿 |
| `LIVE-04` | Wave 2 | `apps/ui/src/lib/gemini-live-client.ts` + `AudioWorklet` PCM 处理器 & 单测：16kHz PCM 采集、24kHz 环形缓冲播放、收到 `interrupted` 毫秒清队列、1fps JPEG 抽帧与静止降频、`visibilitychange` 止损断连 | OpenCode · Qwen4-35B 128K / DeepSeek Flash（独立 worktree，复杂 AudioWorklet 边界必要时升云端） | 纯逻辑 + Mock WS/Audio 单测全绿 |
| `LIVE-05` | Wave 2 | `apps/ui` 核心视觉与交互：`/pad` 全双工语音与 `homework_tutor` 1fps 看题（含 V1.4 护姿暂停/恢复协同）、`/console` 单窗看屏研发副驾驶与隐私确认卡、`/desk` 5 英寸副屏醒目红色「LIVE 中」状态胶囊 | **Antigravity · Gemini 4 Neon**（Cloud UI，独立 worktree） | UI 构建通过 + 800×480 / 1280×720 / 移动竖屏视口验收 |
| `LIVE-06` | Wave 2 | `apps/ui` 控制台管理页：`ConsoleLiveSection.tsx`（开关、模型/音色、日 Token/费用预算上限、活跃会话强制踢断、历史会话与每日额度消费明细）+ 单测 | OpenCode · Qwen4-35B 128K / DeepSeek Flash | 控制台配置与单测全绿 |
| `LIVE-07` | Wave 3 | 全分支集成 + 异厂交叉只读终审（Antigravity 审 Codex 网关与常规切片；Codex 6.2 Sol 审 Antigravity UI、安全与熔断边界）并闭环 P0/P1 | **Antigravity ⇄ Codex 6.2 Sol**（并行双路只读） | 0 P0 / 0 未闭环 P1，全仓门禁全绿 |
| `LIVE-08` | Wave 4 | `self-check.sh` 扩展 Keychain/脱敏检查、PR 合入、Mac mini 热部署与实机 `L01～L07` 验收留证 | 主控 + 项目负责人（真机） | `docs/evidence/v1.5-live-acceptance.md` |

### Phase 2 排期（`LIVE-09` ～ `LIVE-12`，待 Phase 1 稳定 + `P0-AEC` & `VOICE-MIC` 就绪后启动）

| 编号 | 波次 | 范围与文件所有权 | 推荐模型 | 验收产出 |
| --- | --- | --- | --- | --- |
| `LIVE-09` | Phase 2-W0 | 实测 `P0-AEC`（`UGREEN CM769` + `Mac mini 扬声器` 开启 Swift `VoiceProcessingIO`），修订 `SPEC.md §15.5` | 主控 + 项目负责人 | 原生 AEC 实测放行结论 |
| `LIVE-10` | Phase 2-W1 | `apps/desk-shell`（Swift 6）：新增零第三方依赖 `GeminiLiveAudioClient`（`URLSessionWebSocketTask` + `AVAudioEngine` VoiceProcessingIO 16kHz/24kHz PCM + 打断清缓冲）、口令/`⌘⇧L` 与 `VoiceController` 麦权交接 + Swift 单测 | **Codex 6.2 Sol**（Cloud，独立 worktree） | Swift 单测 + `-warnings-as-errors` 持久签名构建通过 |
| `LIVE-11` | Phase 2-W1 | `apps/ui`：`/desk` 主机 Live 动态角色表情、流式对话气泡与赠送额度进度胶囊 + 视口验收 | **Antigravity · Gemini 4 Neon**（Cloud UI，独立 worktree） | `/desk` 1280×720 视口验收通过 |
| `LIVE-12` | Phase 2-W2 | 异厂交叉只读终审（Antigravity ⇄ Codex 6.2 Sol）、持久签名打包发布与实机 `L08` 验收 | 主控 + 异厂审查 + 负责人 | 原生双轨无缝切换验收通过 |
