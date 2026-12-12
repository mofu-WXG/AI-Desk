# AI Desk · V1.3 平板无线终端（Pad Satellite Terminal）详细设计与开发排期

> **版本定位**：V1.3（在 V1.2 书桌双模式视觉感知与局域网 HTTPS 控制台之上，扩展无线平板终端 I/O 能力）  
> **设计日期**：2026-12-12  
> **目标终端**：iPad（Safari / Chrome WebKit）与 Android Pad（Chrome Blink）  
> **核心中枢**：Mac mini M4（`apps/server` + `AI Desk.app` Swift 6 原生引擎 + Apple Vision / Speech ANE）  
> **工程规范**：遵守 [AGENTS.md](../../AGENTS.md) 多模型跨厂家交替协作、Worktree 隔离与安全脱敏红线；契约同步至 [SPEC.md](../../SPEC.md#12-v13平板无线终端-pad-satellite-terminal-契约) 与 [TASKS.md](../../TASKS.md)。

---

## 1. 产品目标与核心原则

将任意带浏览器的闲置 iPad / Android Pad 变为 AI Desk 的无线输入输出终端（摄像头、麦克风、扬声器与全屏交互），覆盖两大核心场景：
1. **孩子书桌独立写作业终端（`/pad` 专注护姿模式）**：平板立于书桌正前方，前置摄像头抽帧至 Mac mini 做 Apple Vision 骨骼推理，Pad 屏幕展示专注计时与护眼休息倒计时，Pad 扬声器就近轻声提醒，不打扰 Mac mini 主工位。
2. **全屋移动语音中控（`/pad` 语音模式 & `/console` 随处可说）**：在客厅、卧室点按或连续语音对话，控制 Home Assistant 家居、查天气/研发任务/提醒，回复语音与家居执行回执仅在当前 Pad 扬声器播放。

### 四大架构铁律
1. **轻采集、重中枢**：Pad 仅负责采音、低帧率抽帧、播音与渲染；ASR（Apple Speech）、视觉推理（Apple Vision）、大模型工具链、SQLite 与飞书日报全部集中在 Mac mini M4 内存中完成。
2. **单活跃视觉源租约（Single Active Vision Lease）**：全局同一时刻仅允许 `local`（Mac mini Brio 505）或一个已获租约的 `pad` 驱动视觉状态机，彻底消除双端重复计时与状态冲突。
3. **谁发起、谁发声（Origin-Bound Audio Routing）**：Pad 语音对话和 Pad 护姿/护眼/校准提醒定向路由至该 Pad 播放；Mac mini 本机唤醒词与本机视觉提醒继续走 Mac mini 扬声器。
4. **零落盘、零上云与诚实挂起**：所有 JPEG 帧与 16kHz PCM WAV 音频仅在 Mac mini 内存中流转并即时释放；Pad 锁屏、切后台或心跳超时（`> 6s`）立即标为 `suspended` 并冻结专注计时，严禁假在席或假离席推断。

---

## 2. 跨平板与跨浏览器兼容设计（iPadOS Safari/Chrome & Android Chrome）

| 能力 | 兼容方案 | 关键细节 |
| --- | --- | --- |
| **局域网信任链（TLS）** | 本地两级证书（`AI Desk Local Root CA` + 含 IP & `.local` SAN 的叶证书） | `GET /api/v1/lan/ca.crt` 公开只读下载根证书（不含私钥），`/console` 与 `/pad` 提供 iPadOS 与 Android 安装信任指引；信任后 Safari/Chrome 均持久化摄像头/麦克风权限并支持 `wss://` |
| **音频采集格式** | Web Audio API（`AudioWorklet` + 回退节点）直出 `16kHz 单声道 16-bit PCM WAV` | 绕开 Safari `audio/mp4` 与 Chrome `audio/webm` 的编码分裂；无需安装 `ffmpeg`；单秒仅 `32 KB`，最长 `15s`（`≤ 1 MB`），自带回声消除与前端 RMS/VAD 自动静音断句（`1.1s`） |
| **扬声器自动播放解锁** | `/pad` 首屏提供「启动平板终端」手势激活卡 | 单次用户点击同步完成 `AudioContext.resume()` + 静音帧播放解锁、申请 `WakeLock` 与权限检测；之后 WS 推送的坐姿/护眼 TTS 可全程免触播报 |
| **摄像头离屏抽帧与灭灯** | `getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 360 } }, audio: false })` | 隐藏 `<video>` 强制设 `playsInline`、`muted`、`autoplay`；预览镜像但上送原传感器方向；切 `off/paused` 立即 `track.stop()`，500ms 内灭灯；动态按 `200ms / 500ms / 2000ms` 单飞抽帧 |
| **横竖屏与息屏保活** | `navigator.wakeLock.request("screen")` + `visibilitychange` 挂起通知 | 帧头携带实际宽高与方向角，复用 `frameAspectRatio` 等比肩角算法；横竖屏旋转 90° 提示重校准；锁屏/切后台立即上报 `suspend` |

---

## 3. 系统通信与内存桥接架构

- **LAN 侧（Pad ↔ `apps/server` `:4171` HTTPS）**：沿用 LAN 管理员登录 Session Cookie + 同源校验，新增：
  - `GET /api/v1/lan/ca.crt`：下载本地 Root CA 证书（公开只读）
  - `POST /api/v1/pad/lease`：`claim` / `heartbeat` / `suspend` / `release`
  - `POST /api/v1/pad/vision-frame`：单帧 JPEG（`≤ 160 KB`）+ `X-AI-Desk-Pad-Lease`
  - `POST /api/v1/pad/voice-turn`：16kHz PCM WAV（`≤ 1 MB`）→ 转写并执行 `VoiceEngine.handleTurn`
  - `GET /api/v1/pad/home-receipts/:id`：LAN Session 可读的脱敏家居执行确认回执
  - `WS /api/v1/stream`：增量推送 `pad_lease` 与 `pad_speech`（按 `leaseId` 定向播放）
- **本机回环桥接（`apps/server` ↔ `AI Desk.app`）**：
  - `AI Desk.app` 主动连向 `ws://127.0.0.1:4170/api/v1/pad/native-bridge`（严格列入 `lan-gateway.ts` `loopbackOnlyPaths`，仅认证 `voice-bridge.token`，不新增监听端口）；
  - 承载双向内存消息：`pad_asr_request` / `pad_asr_result`（Apple `SFSpeechRecognizer` 内存识别 PCM）、`pad_vision_frame`（Apple `VNImageRequestHandler(data:)` 内存推理 JPEG）、`pad_speech`（`activeSensorSource == .pad` 时将提醒与校准提示回推给服务端，不走本机音箱）。
- **校准存储隔离**：`vision_calibrations` 无损迁移为按 `(source, mode)` 复合主键存储（`source IN ('local', 'pad')`，存量自动归为 `'local'`），本机 Brio 505 与 Pad 前置镜头互不覆盖。

---

## 4. 开发排期与多模型并行波次（`PAD-00` ～ `PAD-08`）

| 编号 | 阶段 | 任务 | 执行模型 / 并发约束 |
| --- | --- | --- | --- |
| `PAD-00` | Wave 0 | 锁定设计文档、`SPEC.md`、`TASKS.md` 与 `packages/shared` 契约类型 | Antigravity · Gemini 4 Neon（主控） |
| `PAD-01` | Wave 1 | 本地两级 Root CA + 叶证书签发工具、`GET /api/v1/lan/ca.crt` 与安全网关白名单/限流 | Codex 6.2 Sol（Cloud，worktree） |
| `PAD-02` | Wave 1 | 服务端 Pad 租约状态机、`(source, mode)` 校准迁移、`/api/v1/pad/*` 路由与回环 `native-bridge` WS | Codex 6.2 Sol（与 `PAD-01` 合并同后端 worktree 保证一致性） |
| `PAD-03` | Wave 1 | `apps/ui` 跨浏览器 16kHz PCM WAV 录音器（`AudioWorklet` + VAD 自动断句）、Pad 抽帧器与纯逻辑单测 | OpenCode · Qwen4-35B-A3B Strata LAN（Local `max=1`，独立 worktree） |
| `PAD-04` | Wave 2 | `apps/desk-shell`（Swift 6）：`PadNativeBridge`（内存 PCM `SFSpeechRecognizer` + 远程 JPEG `VisionFrameAnalyzer`）、`activeSensorSource` 互斥灭灯与 `pad_speech` 音频路由隔离 | Codex 6.2 Sol（Cloud，独立 worktree） |
| `PAD-05` | Wave 2 | `apps/ui`：全新 `/pad` 全屏终端页（一键激活音频/WakeLock、语音对话+连续对话+家居回执、写作业专注护姿与校准视图）及 `/console` 证书下载向导与视觉输入源切换 | Antigravity · Gemini 4 Neon（Cloud UI + 视口验收） |
| `PAD-06` | Wave 3 | 集成合并全部分支、跑通全仓 `typecheck` / `build` / Node + UI + Swift 测试 | 主控 |
| `PAD-07` | Wave 3 | 异厂交叉只读审查（Codex 审 UI/状态流/安全；Antigravity 审后端/Swift 内存零落盘与并发边界）并闭环 P0/P1 | Codex 6.2 Sol ⇄ Antigravity |
| `PAD-08` | Wave 4 | 签名打包 `AI Desk.app`、部署重启本机服务与健康自检，生成真机验收指引（`P01～P06`） | 主控 |

---

## 5. 双平板真机验收清单（`P01` ～ `P06`）

- **`P01` Root CA 与权限持久性**：iPad（Safari/Chrome）与 Android Pad（Chrome）安装 `ai-desk-ca.crt` 后访问 `/pad` 无安全拦截，刷新后摄像头/麦克风授权持久有效。
- **`P02` 全屋语音与家居回执隔离**：Pad 点按说话控空调/问天气，回复及 HA 回执仅在 Pad 播放，Mac mini 保持静音。
- **`P03` 单活跃视觉源互斥灭灯**：切至 `pad` 后 Mac mini Brio 505 `≤ 0.5s` 灭灯；Pad 暂停或关闭后平板摄像头绿点 `≤ 0.5s` 熄灭。
- **`P04` 双源独立校准与正视护姿**：Pad 完成写作业 3 秒校准后引导语与完成提示均在 Pad 播报；切回 `local` 后 Brio 505 旧基准完好无损。
- **`P05` 锁屏/后台诚实挂起**：合上平板盖子 `6s` 后状态切为 `pad_suspended`，停止专注计时；亮屏回前台自动续租恢复。
- **`P06` 零落盘隐私核验**：连续运行后核查磁盘与 SQLite 无任何 `.jpg` / `.wav` 原始媒体文件残留。
