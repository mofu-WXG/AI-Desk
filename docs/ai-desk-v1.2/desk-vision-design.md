# AI Desk · V1.2 书桌双模式视觉感知详细设计与开发规划

> **版本定位**：V1.2（接入现有 V1.1 语音中枢、闹钟、Home Assistant 与飞书通知之后的新一阶段核心能力）  
> **设计日期**：2026-12-06  
> **目标硬件**：Mac mini M4 + WOKYIS M5（1280×720）+ `UGREEN USB MIC-CM769` + **罗技 Brio 500 / Brio 505（USB-C，90° 广角，旋转物理隐私盖）** + 侧前方 30°～45° 桌面支架  
> **工程规范**：遵守 [AGENTS.md](../../AGENTS.md) 多模型跨厂家交替协作与安全脱敏红线；契约基线同步至 [SPEC.md](../../SPEC.md#10-v12规划基线--书桌双模式视觉感知与罗技-brio-500505-契约) 与 [TASKS.md](../../TASKS.md)。

---

## 1. 模型余量核查与多模型分工方案（Grok 优先重负载版）

### 1.1 实时模型可用性与余量核查（2026-12-06 13:22 CST 实机读数）

数据来源：T3 Code `orchestrator_capabilities` 与本机运行中 AI Desk 服务 `GET http://127.0.0.1:4170/api/v1/desk`（`modelUsage` 实时采样）。

| 通道 / 模型 | T3 Code 通道状态 | 实时余量读数 | 本阶段角色定位（2026-12-06 负责人最新排班指令） | 当前可用判断 |
| --- | --- | --- | --- | --- |
| **Grok · `grok-4.7` / `grok-4.7-build-fast`** | `enabled`（可派发子任务） | 7d 窗口已用 **32% / 剩余 68%**（2026-12-12 00:25 重置） | **🔥 优先主力开发（加大排量）**：凡能胜任的编码、单测、前后端与原生模块实现优先全量派给 Grok；**额度耗尽后自动无缝回切至原定 Codex + Antigravity + DeepSeek 排班** | **✅ 优先拉满使用** |
| **Codex · `gpt-6.2-sol`** | `enabled`（可派发子任务） | 5h 窗口已用 **28% / 剩余 72%**（14:23 重置）；7d 窗口已用 **17% / 剩余 83%**（12-12 23:09 重置） | **🛡️ 硬核跨厂家只读审查 + 疑难攻坚 + Grok 耗尽后第一顺位接管开发**（仅用 `gpt-6.2-sol`，不切 Astra） | **✅ 充裕可用（省着做裁判与兜底）** |
| **Antigravity · `gemini-4-neon`** | `enabled`（当前默认主控） | 官方无公开百分比接口（`quota_unavailable`）；当前会话正常 | **🧭 总体框架/主控编排 + 前端三视口视觉验收 + 跨厂家只读审查**；达上限切同通道 `claude-opus-5-5` / `claude-sonnet-5-5` | **✅ 在线可用** |
| **Antigravity · `claude-opus-5-5` / `claude-sonnet-5-5`** | `enabled`（Antigravity 通道） | 同上（无官方百分比接口） | 作为 Neon 配额耗尽时的 Antigravity 侧无缝替代 | **✅ 备选就绪** |
| **OpenCode · `deepseek/deepseek-flash`** | `enabled`（可派发子任务） | 无官方百分比接口（`quota_unavailable`）；受限时降级 `deepseek-v4.1-flash-free` | **🔧 辅助单测/脚本 & Grok 耗尽后的纯逻辑接替**；连错 ≥ 3 次按 §4.2 升级 | **✅ 备选就绪** |
| `claudeAgent` / `cursor` / `kiro` / `muse` / `pi` / `fx` | `disabled` | — | 环境未启用 | **⛔ 不可用** |

### 1.2 V1.2 模型排班策略（主策略：Grok 主力开发 + 跨厂家严格审查；兜底：耗尽自动回切）

| 研发环节 | 主排班（Grok 额度充足时） | 跨厂家只读审查 / 验收 | Grok 耗尽后自动回切方案 | 权限边界 |
| --- | --- | --- | --- | --- |
| **1. 框架设计、状态机与契约总控** | **Antigravity · Gemini 4 Neon**（定框架、拆 Brief、审契约）+ **Grok 4.7**（写 `packages/shared` 类型与校验单测） | **Codex 6.2 Sol**（只读审契约） | Antigravity（Neon / Opus 5.5）独立完成契约锁定 | 文档与共享契约 |
| **2. 核心开发 A：Swift 原生视觉引擎（`apps/desk-shell`）** | **Grok · `grok-4.7`**（`reasoningEffort: high` / 复杂算法 `xhigh`，独立 worktree） | **Codex · `gpt-6.2-sol`**（`high`，重点审相机断流灭灯、TCC、线程安全与 Vision 内存零落盘） | **Codex · `gpt-6.2-sol`** 接管剩余开发 → **Antigravity（Neon / Opus 5.5）** 审查 | 独立 worktree：`apps/desk-shell/**` |
| **3. 核心开发 B：服务端状态机/语音工具/日报（`apps/server`）** | **Grok · `grok-4.7`**（`reasoningEffort: high`，独立 worktree，与 A 并行） | **Codex · `gpt-6.2-sol`**（`high`，重点审 SQLite 事务、L0 红线、脱敏与鉴权） | **Codex · `gpt-6.2-sol`** 接管核心 + **DeepSeek Flash** 补纯函数单测 → **Antigravity** 审查 | 独立 worktree：`apps/server/**` |
| **4. 前端 UI 开发（`apps/ui`）** | **Grok · `grok-4.7`**（`reasoningEffort: high`，独立 worktree：`/desk` 胶囊/护姿动画 + `/console` 校准向导/统计 + 前端单测） | **Antigravity · Gemini 4 Neon**（代码只读审查 + `preview_*` 三视口 `800×480` / `1280×720` / `1440×900` 视觉验收） | **Antigravity · Gemini 4 Neon**（达上限切 Sonnet/Opus 5.5）接管开发 → **Codex 6.2 Sol** 审查 | 独立 worktree：`apps/ui/**` |
| **5. 本地手势/手语与回归测试（`V1.2-05` + `deploy/`）** | **Grok · `grok-4.7`**（手势骨骼与防误触引擎）+ **`grok-4.7-build-fast`**（合成关键点 fixture、单测与 `self-check.sh` 扩展） | **Codex 6.2 Sol**（逻辑/性能只读）+ **Antigravity（Neon）**（交互与误触回归复核） | **Codex 6.2 Sol**（Swift 手势引擎）+ **DeepSeek Flash**（防抖/模板单测）→ **Antigravity** 审查 | 独立 worktree |
| **6. 疑难 Bug 升级与配额回切规则** | 同一缺陷 Grok 连续失败 **≥ 3 次**，或涉及隐蔽并发/内存泄漏前 1～2 次卡壳 → 立即按 §4.2 升级给 **Codex 6.2 Sol**（系统/后端）或 **Antigravity Neon**（前端视觉） | 保持跨厂家审查（绝不自审） | 一旦 Grok 7 天额度归零或连续限流，保留已完成 worktree 提交，未完成子任务**自动按右侧回切表交接**，零返工 | 主控端负责交接 Handoff Packet |
| **7. 真机硬件验收（`V01`～`V06`）** | **项目负责人（真机）+ 主控（Neon）** | — | 同左 | 真机签收落盘 `docs/evidence/` |

---

## 2. 硬件与安装基线（罗技 Brio 500 / Brio 505）

### 2.1 硬件规格适配点
- **型号兼容**：罗技 **Brio 500（消费版）** 与 **Brio 505（商用版，正规国行 3 年质保）** 硬件完全一致，均作为标准 UVC 设备被 macOS `AVFoundation` 免驱识别。
- **物理接口**：原生 USB-C 直插 Mac mini M4（无需 USB-A 转接头）。
- **核心光学参数**：
  - 最高 `1080p @ 30fps` 或 `720p @ 60fps`（支持 RightLight 4 弱光与 HDR 补偿）；
  - **90° 对角线广角**（可在 Logi Tune 调 65°/78°/90°；**AI Desk 双模式建议固定在 90° 或 78°**，确保抬头看屏幕和低头伏案写字同时在框内）；
  - **机身一体化旋转物理隐私快门**：无需额外配件，合上后端侧自动识别全黑帧并切为 `occluded`（镜头已遮挡）状态。
- **音频防冲突铁律**：
  - 主力语音输入**继续锁定 `UGREEN USB MIC-CM769`**（14mm 电容心型麦，近场音质、离线 ASR 准确度与防回声均优于 Brio 内置双波束成形麦）；
  - `AI Desk.app` 的 `VisionController` 仅申请与打开 **视频轨（`.video`）**，**绝不打开摄像头音频输入**；首次插入后在 `V1.2-00` 验收中核对 macOS 系统默认输入仍为 `UGREEN USB MIC-CM769`。

### 2.2 “一机双模、免动镜头”黄金机位
- **安装位置**：书桌**侧前方 30°～45°**（右手写字放在书桌**左前方**，避免写字手臂遮挡脸部与肩部），配 1/4 英寸螺口桌面加重支架或悬臂夹（高度 **35～45 cm**，微向下俯角 **10°～15°**）。
- **设计约束**：切模式时**无需手动拧动镜头角度**，且严禁开启任何云台/自动构图跟踪（保持固定参考坐标系，避免自动裁切吞掉低头/趴桌位移）。

---

## 3. 系统总体架构与模块边界

延续 AI Desk 单进程 Fastify + SQLite + Swift 原生壳架构，**所有像素帧严格封闭在 `AI Desk.app` 进程内存中，服务端与浏览器永远接触不到视频流和原始图像**。

```mermaid
flowchart LR
    Cam["罗技 Brio 500 / 505<br/>仅视频轨 · USB-C"] --> VC["AI Desk.app · VisionController<br/>AVFoundation + Apple Vision"]
    VC -->|"内存推理 · 0 落盘<br/>VNDetectHumanBodyPose / HandPose / Face"| VL["VisionLogic<br/>防抖 / 校准比对 / 冷却 / 手势确认"]
    VL -->|"轻量化 JSON 状态与事件<br/>0600 bridge token · 127.0.0.1"| Srv["apps/server · vision-engine<br/>双模式调度 / 久坐 / 语音工具 / 日报"]
    Voice["你好小桌 语音中枢<br/>离线直达口令 + DeepSeek 工具"] <-->|"开/关/切模式/校准/查统计"| Srv
    Srv --> DB[("SQLite desk.sqlite<br/>vision_settings / calibrations / daily_stats")]
    Srv -->|"WS vision 更新 & 护姿动画指令"| Desk["/desk 副屏（WOKYIS M5）"]
    Srv -->|"配置 / 校准向导 / 统计面板"| Console["/console 电脑控制台"]
    Srv -->|"电脑模式在席分流 / 写作业脱敏日报（无图）"| Feishu["飞书 Outbox 通知"]
    Srv -.->|"可选 L1：夜间离席关书房灯"| HA["Home Assistant（L0-L2 策略引擎）"]
```

### 3.1 模块所有权切分（适配多 Worktree 并行）

| 位置 | 职责 | 禁止触碰边界 |
| --- | --- | --- |
| `packages/shared/src/index.ts` | 锁定 `VisionMode`、`VisionPresenceState`、`PostureIssueKind`、`VisionGestureKind`、`VisionCalibrationBaseline`、`VisionSnapshot`、`VisionDailySummary`、WS 与 API 契约 | 不放业务逻辑与平台实现 |
| `apps/desk-shell/Sources/VisionLogic.swift` | 纯 Swift 几何与状态机：双模式姿态指标计算、3 秒校准基线聚合、时间防抖与冷却、21 点手部骨骼手势分类与 0.7s 驻留确认、黑帧遮挡判定 | 不依赖硬件摄像头，100% 可离线单测 |
| `apps/desk-shell/Sources/VisionController.swift` | `AVCaptureSession` 生命周期管理（`off` 立即 `stopRunning()` 灭灯）、按 Brio 500/505 优先挑选固定视频设备、动态抽帧（`0.5fps` / `5fps` / `10fps`）、Apple `Vision` 执行与桥接同步；扩展 `Info.plist` `NSCameraUsageDescription` 与菜单栏「视觉感知」子菜单 | 不打开音频轨、不写任何图片/视频文件 |
| `apps/desk-shell/Sources/VoiceLogic.swift` & `VoiceController.swift` | 离线确定性语音口令直达（开/关监控、切电脑/写作业模式、暂停 10 分钟、开始校准）、手势直达控制（举掌停闹钟/暂停播报）、写作业模式研发语音静默策略 | 不破坏现有唤醒、打断与闹钟回归 |
| `apps/server/src/vision-engine.ts` & `store.ts` | 双模式持久化与调度、久坐有效休息计时（离席 ≥ 2 分钟清零）、写作业自动静默研发播报、电脑模式在席通知分流、脱敏家长日报生成、SQLite 3 张新表、回环 REST 路由与 WS 广播 | 严格 L0 只读感知，不越权触发 L3/L4 |
| `apps/server/src/voice-engine.ts` & `safe-data.ts` | 新增视觉感知白名单语音工具（`set_vision_mode`、`calibrate_posture`、`pause_vision`、`get_vision_status`）与离线兜底解析 | 工具输出与飞书载荷严禁含原始图像/路径 |
| `apps/ui/src/**` | `/desk` 顶栏视觉模式胶囊、无声护姿动画条、手势反馈轻提示；`/console`「书桌视觉感知」双模式设置、3 秒倒计时校准、每日统计与手势映射开关 | 不直接调用硬件摄像头 API |

---

## 4. 核心算法、双模式状态机与防误报设计

### 4.1 顶层运行状态机

`VisionMode`:
- `off`：视觉感知关闭；**彻底停止 `AVCaptureSession`，释放相机，硬件工作灯熄灭**（默认初始态）。
- `computer`：**💻 电脑模式**（面对显示器平视基准）。
- `homework`：**✏️ 写作业模式**（学生书桌伏案写字基准）。

`VisionRuntimeState`（在非 `off` 模式下细化）：
- `starting` → `active`（正常监测）
- `calibrating`（3 秒个人坐姿基准采样中）
- `paused`（语音或手势临时暂停 `N` 分钟，到点自动恢复 `active`；暂停期仅冻结提醒，不中断有效离席计时）
- `occluded`（物理旋转隐私盖合上，连续 3 帧亮度均值与方差极低 → 明确标为“镜头已遮挡”，**绝不误判为离席或不良坐姿**）
- `permission_denied` / `device_missing` / `error`（诚实上报权限与设备断连，严禁假装正常）

### 4.2 分层动态抽帧策略（压低 Mac mini M4 功耗）

| 当前运行场景 | 采集分辨率（内部缩放） | 抽帧频率 | 启用的 Apple Vision 请求 | 预期 M4 资源占用 |
| --- | --- | --- | --- | --- |
| `off` / `paused` | 不采集（`off` 断流） | `0 fps` | 无 | `0%` |
| `active` + 当前 `away`（无人） | `640×360` | `0.5 fps`（每 2 秒 1 帧） | 仅 `VNDetectHumanRectanglesRequest` | `~1%～2% CPU` |
| `active` + `present`（仅坐姿/久坐，手势关） | `960×540` | `2 fps`（每 0.5 秒 1 帧） | `VNDetectHumanBodyPoseRequest` + `VNDetectFaceRectanglesRequest` | `~2%～4% CPU` |
| `active` + `present`（含本地手势/手语） | `1280×720`（Brio `720p@60fps` 降采） | `6～10 fps` | `VNDetectHumanBodyPoseRequest`（2Hz）+ `VNDetectHumanHandPoseRequest`（6～10Hz，仅手部 ROI/在席时跑） | `~5%～8% CPU`（ANE 加速） |

### 4.3 3 秒个人基准校准（消除身高、椅高与桌面距离差异）
在 `computer` 与 `homework` 下**分别保存独立基线**（`vision_calibrations` 表，支持多套用户/模式基线）：
- 触发方式：语音说“小桌，校准坐姿”或 `/console` 点击“3 秒校准”。
- 采样流程：语音播报“请按标准姿势坐好，保持 3 秒” → 连续采集约 15 帧有效骨骼关键点（`nose`、`leftEye`、`rightEye`、`leftEar`、`rightEar`、`neck`、`leftShoulder`、`rightShoulder`）→ 剔除置信度 `< 0.5` 的离群帧 → 取中位数固化为 4 个归一化基准：
  1. `shoulderAngleDeg`：双肩连线基准水平角
  2. `headTiltDeg`：双眼/双耳连线基准倾角
  3. `headToShoulderRatio`：`(shoulderMidY - noseY) / shoulderWidth`（抗缩放、判断低头与趴桌的核心无量纲指标）
  4. `scaleMetric`：`shoulderWidth` 与 `faceWidth` 的组合尺度（判断凑近屏幕/凑近桌面的距离变化）
  5. `forwardLeanOffset`（侧前 30°～45° 机位特化）：`earMidX - shoulderMidX` 相对 `shoulderWidth` 的水平偏移比（准确捕捉含胸驼背与探头乌龟颈）

### 4.4 双模式不良坐姿判据与分级提醒

| 指标 | 💻 `computer`（电脑模式） | ✏️ `homework`（写作业模式） |
| --- | --- | --- |
| **趴桌 / 埋头过低** | `headToShoulderRatio` 较基准下降 `> 30%` 持续 `10s` | 允许自然微低头基准；较**写作业基准**再下降 `> 25%` 持续 `8s` |
| **歪头 / 脊柱侧倾** | `|headTiltDeg - base| > 15°` 或 `|shoulderAngleDeg - base| > 10°` 持续 `12s` | `|headTiltDeg - base| > 15°` 或 `|shoulderAngleDeg - base| > 10°` 持续 `10s` |
| **凑近屏幕 / 眼距过近** | `scaleMetric` 较基准放大 `> 20%` 持续 `12s` | `scaleMetric` 较基准放大 `> 18%` 持续 `10s` |
| **含胸驼背 / 探头** | `forwardLeanOffset` 偏移 `> 0.22` 持续 `15s` | `forwardLeanOffset` 偏移 `> 0.20` 持续 `10s` |
| **久坐阈值 / 休息重置** | 默认 `50 min`（可配 `20..120`）；离席 `≥ 2 min` 自动重置 | 默认 `35 min`（可配 `15..60`）；离席 `≥ 2 min` 自动重置 |
| **分级提醒策略** | 1 级：`/desk` 轻提示条<br>2 级（+12s 未纠正）：温和短语音（麦克风被通话占用时仅视觉提示）<br>冷却：`180s` | 1 级：`/desk` 可爱无声“挺直腰板”动画（不打断思路）<br>2 级（+10s 未纠正）：轻柔短语音（如“坐直一点、眼睛离书本远一点哦”）<br>冷却：`150s` |
| **与现有功能协同** | • 在席时可选静默重复飞书任务推送（默认关，控制台开启）<br>• 夜间离席超 15 分钟可选联动 HA L1 关书房灯 | • **自动静默研发任务语音播报**（仍更新副屏静态角标与家长飞书）<br>• 结束学习或语音查询生成**脱敏文字日报**（仅统计时长/端正占比/提醒次数，零原图） |

### 4.5 本地手势与定制有限手语词表（Apple `Vision` 21 点骨骼）

**防误触硬规则**：
- 仅在 `present` 且手势功能开启时运行；
- 必须处于胸前/画面有效区、连续保持 **`0.7s`（静态）** 或完成清晰横向位移（动态），命中后冷却 **`2.0s`**，避免写字挥笔、托腮、挠头误触发。

| 手势标识 | 物理定义（21 关键点特征） | 💻 电脑模式默认动作 | ✏️ 写作业模式默认动作 |
| --- | --- | --- | --- |
| `open_palm`（✋ 摊掌） | 五指伸直且张开、掌心朝向镜头保持 `0.7s` | 立即停止响铃闹钟 / 暂停小桌播报 | 立即停止响铃闹钟 / 静音当前坐姿语音 |
| `ok_sign`（👌 OK） | 拇指与食指指尖闭合，其余三指伸直保持 `0.7s` | 确认当前提醒已读 | 确认已收到坐姿/休息提醒（重置本轮提醒） |
| `quiet_finger`（☝️/🤫 单指竖起） | 仅食指竖直伸直、其余四指收拢保持 `0.8s` | 切换播报静音 / 免打扰 | 临时暂停写作业检测 5 分钟（喝水/上厕所） |
| `victory`（✌️ 比耶） | 食指与中指伸直张开、其余收拢保持 `0.8s` | 切换 `WOKYIS M5` 副屏右侧面板 | 语音播报“已学习多久 + 距离下次休息还有几分钟” |
| `custom_sign_1..N`（有限手语短语扩展） | Phase 3 预留：基于 21 点归一化坐标模板匹配（余弦相似度阈值 + 驻留确认），支持 8～15 个用户自定义家庭静态手势短语 | 可绑定短语播报 / 副屏大字显示 / L1 灯光开关 | 可绑定“需要帮助 / 写完了 / 休息一下”等副屏与语音反馈 |

---

## 5. 全语音控制矩阵（离线直达 + DeepSeek 语义双路由）

### 5.1 离线确定性直达口令（`VoiceLogic.swift` + `voice-engine.ts` 离线层，断网可用）
- **开启/切电脑模式**：「打开电脑模式」「开启电脑坐姿检测」「切到电脑模式」「我要办公了」
- **开启/切写作业模式**：「打开写作业模式」「开启学生坐姿检测」「切到写作业模式」「开始写作业了」「孩子要写作业了」
- **彻底关闭监控**：「关闭坐姿检测」「关闭摄像头监控」「关掉视觉感知」「结束写作业」
- **临时暂停/恢复**：「暂停检测十分钟」「先休息五分钟」「恢复坐姿检测」
- **启动校准**：「校准坐姿」「重新校准电脑坐姿」「重新校准写作业坐姿」
- **查询状态**：「现在是什么检测模式」「今天坐姿怎么样」「今天学了多久」

### 5.2 新增服务端语音工具白名单（在现有 16 项基础上扩展至 20 项）
1. `set_vision_mode({ mode: "off" | "computer" | "homework", sendReportOnEnd?: boolean })`
2. `calibrate_posture({ mode?: "computer" | "homework" })`
3. `pause_vision({ minutes: number })`（范围 `1..60`）
4. `get_vision_status({ includeTodayStats?: boolean })`

> **安全约束**：视觉工具仍处于 **L0 感知配置层**，绝不因视觉检测结果自动调用 L3 电脑关机或 L4 门锁/燃气/电热设备。

---

## 6. 数据存储、API 与 WS 契约（规划基线）

### 6.1 SQLite 新增 3 张表（`desk.sqlite`）
1. `vision_settings`：持久化默认开关策略、各模式久坐阈值、提醒冷却秒数、手势开关、写作业静默研发播报开关、电脑模式在席静默飞书开关、家长日报飞书开关与自定义手势短语映射。
2. `vision_calibrations`：主键 `mode`（`computer` / `homework`），保存归一化个人基准指标、校准时间戳、摄像头型号名与分辨率摘要（**绝不存图像帧**）。
3. `vision_daily_stats`：主键 `(date, mode)`（按 `Asia/Shanghai` 自然日），保存 `presentSeconds`、`goodPostureSeconds`、`postureAlertCount`、`sedentaryAlertCount`、`breakCount`、`gestureTriggerCount`、`updatedAt`，默认保留 90 天。

### 6.2 回环接口与实时流扩展
- `GET /api/v1/vision`：返回脱敏 `VisionSnapshot`（当前模式、运行态、权限态、设备在线/名称、在席状态与连续久坐秒数、当前坐姿健康度与最近提醒、双模式校准状态、当日统计与配置）。
- `POST /api/v1/vision/state`：仅限 `AI Desk.app` 通过 `0600` 本地 `voice-bridge.token` 上报端侧结构化检测快照与触发事件（在席变更、不良坐姿事件、校准完成、手势触发、遮挡状态）。
- `POST /api/v1/vision/mode` / `POST /api/v1/vision/calibrate` / `POST /api/v1/vision/pause` / `POST /api/v1/vision/settings`：控制台（同源 + `adminToken` + 限流）与语音工具统一写入，下发 `vision_command` 指令给 `AI Desk.app`。
- `GET /api/v1/desk` 新增可选 `vision?: VisionSnapshot`；`GET /api/v1/health` 可选新增 `components.vision`（不拉低核心研发 `overall`）；`WS /api/v1/stream` 新增 `{ kind: "vision", vision }` 与 `{ kind: "vision_command", command }`。

---

## 7. 隐私、安全与部署红线

1. **零录像、零原图落盘、零画面上云**：`CMSampleBuffer` 仅在 `VisionController` 内存中喂给 Apple `Vision`，回调结束立即释放；全链路无任何 JPEG/PNG/MP4 写入磁盘，无任何图像发送到外部 LLM 或飞书。
2. **真断流灭硬件灯**：切到 `off`、点击菜单栏关闭或语音说“关闭监控”后，必须在 `500 ms` 内 `AVCaptureSession.stopRunning()`，罗技 Brio 500/505 的白色硬件工作指示灯同步熄灭。
3. **固定签名保 TCC 权限**：复用 [SPEC.md §9.6](../../SPEC.md#96-ai-deskapp-持久化本机代码签名免重复麦克风语音授权) 的 `AI Desk Local Code Signer` 固定证书指纹签名，补充 `NSCameraUsageDescription` 后，重编译不丢失 macOS 相机授权。
4. **物理隐私快门诚实降级**：合上 Brio 500/505 旋转隐私盖后，识别为 `occluded` 并在副屏/控制台显示「镜头已遮挡」，不伪造正常或离席。

---

## 8. 接下来阶段的开发计划（V1.2 · 已并入 AI Desk 整体路线）

### 8.1 任务拆解与并行节奏（Grok 优先重负载 + 耗尽自动回切）

| 编号 | 阶段任务 | 主责模型（优先） | 独立审查 / 验收模型 | Grok 耗尽后回切模型 | 交付物与完成判据（DoD） |
| --- | --- | --- | --- | --- | --- |
| **V1.2-00** | **硬件与机位实机勘验**（买前 0 元手机试机 / Brio 500·505 到货验收） | 项目负责人 + 主控（Neon） | — | 同左 | 确认 30°～45° 侧前机位视野覆盖看屏+伏案双区、台灯暗光画质、UVC `720p@60fps`/`1080p@30fps` 实测、插入后 `UGREEN CM769` 仍为默认麦；结论写入 `docs/evidence/` 并锁定 `SPEC.md §10` |
| **V1.2-01** | **锁定 V1.2 共享契约** | Antigravity（Neon 定边界）+ **Grok 4.7**（写 `packages/shared` 类型与校验单测） | Codex 6.2 Sol（只读） | Antigravity（Neon） | `SPEC.md §10` 定稿 + `packages/shared/src/index.ts` 新增 `Vision*` 类型 + `typecheck` 通过 |
| **V1.2-02** | **基础闭环 · Swift 原生视觉引擎 + 语音控开关/双模式 + 在席/久坐**（可与 V1.2-03 并行 worktree） | **Grok 4.7**（`high`/`xhigh`，worktree：`apps/desk-shell/**`） | **Codex 6.2 Sol**（`high` 审 Swift 并发/断流灭灯/TCC） | Codex 6.2 Sol（→ Antigravity 审） | `VisionController.swift` + `VisionLogic.swift` + `NSCameraUsageDescription` + 离线直达口令；`off` 立即灭灯、遮挡 `occluded`、动态抽帧与 Swift 单测全绿 |
| **V1.2-03** | **服务端状态机、双模式校准持久化、久坐计时、语音工具与飞书分流/日报**（与 V1.2-02 并行 worktree） | **Grok 4.7**（`high`，worktree：`apps/server/**`）+ **`grok-4.7-build-fast`**（纯几何/统计单测） | **Codex 6.2 Sol**（`high` 审 SQLite 事务/L0 红线/脱敏） | Codex 6.2 Sol + DeepSeek Flash（→ Antigravity 审） | `vision-engine.ts` + SQLite 3 表 + 4 个新语音工具 + 写作业研发播报静默 + 电脑模式在席分流 + 脱敏日报 + 服务端全量单测全绿 |
| **V1.2-04** | **前端 `/desk` 护姿动画/胶囊 + `/console` 双模式设置与 3 秒校准向导** | **Grok 4.7**（`high`，worktree：`apps/ui/**`） | **Antigravity（Neon）**（代码审查 + `800×480` / `1280×720` / `1440×900` 视口视觉验收） | Antigravity（Neon，→ Codex 6.2 Sol 审） | `/desk` 顶栏模式胶囊、无声护姿动画、遮挡/断连态；`/console` 模式切换、3 秒校准倒计时、参数与每日统计面板；前端单测与三视口验收通过 |
| **V1.2-05** | **本地手势控制与有限手语词表扩展 + 部署自检** | **Grok 4.7**（21 点手部骨骼与防误触）+ **`grok-4.7-build-fast`**（fixture/回归/`self-check.sh`） | **Codex 6.2 Sol**（逻辑/性能）+ **Antigravity（Neon）**（交互复核） | Codex 6.2 Sol + DeepSeek Flash（→ Antigravity 审） | 4 个内置静默手势（✋/👌/☝️/✌️）+ 自定义静态短语词表；0.7s 驻留防误触与写字挥笔零误报回归测试全绿 |
| **V1.2-06** | **全栈集成、持久化签名回归与真机验收（`V01`～`V06`）** | 主控（Neon）+ 项目负责人（真机） | 跨厂家最终复检 | 同左 | 全仓 `typecheck` / `build` / Node + Swift + Deploy 测试全绿；`self-check.sh` 扩展通过；实机签收 `V01`～`V06` 并登记证据至 `docs/evidence/v1.2-desk-vision-acceptance.md` |

### 8.2 V1.2 实机验收用例清单（`V01`～`V06`）

| 编号 | 验收项 | 操作方法 | 硬性通过判据 |
| --- | --- | --- | --- |
| **V01** | **语音控开关与硬件灭灯** | 语音说“打开电脑模式” → 确认绿灯亮起与副屏状态 → 语音说“关闭坐姿检测” | 500 ms 内硬件指示灯熄灭、副屏变关闭、`lsof`/系统状态无相机句柄残留；`UGREEN CM769` 默认麦未被抢占 |
| **V02** | **在席感知与久坐重置** | 坐桌前 5 分钟 → 起身离开 30 秒 → 回来再离开 2 分钟以上 | 离开 20～30s 变 `away`；30s 短离开不清空久坐计时；≥ 2 分钟有效离席自动清零计时；合上旋转隐私盖显示「镜头已遮挡」 |
| **V03** | **双模式语音切换与独立校准** | 语音切「电脑模式」并 3 秒校准；再语音切「写作业模式」并由学生伏案 3 秒校准；来回语音切换 3 次 | 两套基线互不覆盖；正常伏案写字 10 分钟内误报率 `= 0`；写作业期间触发测试研发任务，端侧不打断朗读 |
| **V04** | **分级坐姿提醒与防唠叨** | 在写作业模式刻意趴桌 / 歪头 25 秒；在电脑模式凑近屏幕 25 秒 | 先出副屏无声护姿动画（8～12s），再出轻柔短语音（+10s），冷却期内不重复播报；结束学习后飞书日报无任何图像/路径 |
| **V05** | **本地手势与防误触** | 闹钟响铃时举掌 ✋；提醒时比 👌；正常写字/翻书/敲键盘 15 分钟 | ✋ 1 秒内停闹钟，👌 准确确认；15 分钟日常写字/打字零误触发 |
| **V06** | **隐私、算力与重启恢复** | 连续运行活跃模式 30 分钟监控 `AI Desk.app` CPU 与磁盘；重启服务检查配置恢复 | 活跃 CPU `< 10%`、磁盘零图片/视频新增；重启后 `vision_settings` 与两套校准基线自动恢复且默认安全待机（或按策略恢复） |
