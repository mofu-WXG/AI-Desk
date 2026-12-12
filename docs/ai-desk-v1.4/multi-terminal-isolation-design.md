# AI Desk · V1.4 多终端独立隔离架构详细设计（Multi-Terminal Isolation）

> **版本定位**：V1.4（将 V1.3 单租约互斥 Pad 模式升级为「主机 + 最多 N 台手机/Pad 完全独立并行」架构）  
> **设计日期**：2026-12-12  
> **前置基线**：`f2d8bf8`（V1.3 Pad 终端 + 新版局域网控制台）  
> **已确认参数**：默认上限 **`N = 3`** 台远程终端（不含 Mac mini 主机，环境变量 `AI_DESK_MAX_REMOTE_TERMINALS` 可配 `1..8`）；满额直接拒绝（HTTP `409 terminal_capacity_full`）并提示；心跳 `6s` 超时进入 `suspended` 冻结计时，持续离线 **`120s`（2 分钟）** 自动回收槽位；沿用 **`/pad`** 路由同时自适应手机竖屏与平板；长期记忆与备忘录全端共享、不分用户；闹钟发起端与 Mac mini 主机双端响铃（主机始终兜底），任一端确认全局同步消音。  
> **工程规范**：遵守 [AGENTS.md](../../AGENTS.md)、[SPEC.md §13](../../SPEC.md#13-v14多终端独立并行与完全隔离架构契约) 与 [TASKS.md](../../TASKS.md)。

---

## 1. 核心架构铁律

1. **主机永久独立，零抢占**：Mac mini 本机固定 `terminalId = "host"`，独立拥有 `Brio 505` 摄像头、本机麦克风、扬声器与 `/desk` 副屏；任何手机或 Pad 接入、切换模式、锁屏或断线，**绝不关闭、挂起或修改主机与其他远程终端**。
2. **远程终端配额与满额明确拒绝**：`TerminalSessionRegistry` 最多允许 `N`（默认 `3`）台远程终端同时占用槽位。新 `terminalId` 在 `slots.size >= N` 时直接返回 `409 terminal_capacity_full` 及当前在线脱敏列表，绝不自动踢掉已在线终端。同 `terminalId + ownerKey` 刷新/重连幂等复用原槽位。
3. **视觉完全按 `terminalId` 隔离**：每个终端拥有独立的 `VisionEngine`、独立 `vision_calibrations(terminal_id, mode)`、独立 `vision_daily_stats(terminal_id, date, mode)`、独立 `vision_terminal_settings(terminal_id)`，提醒语音仅定向回推给来源终端，严禁从主机扬声器串音。
4. **语音按来源隔离、数据按约定共享**：
   - 收音与播报完全在各终端本地浏览器完成；远程终端语音请求不刷新 `/desk` 副屏气泡/字幕，不占用主机发言锁；
   - 视觉类语音指令（模式切换、3 秒校准、暂停/恢复、查坐姿）严格路由至 `visionForTerminal(terminalId)`；
   - 长期记忆、个人备忘、智能家居 L0-L2 控制与天气/研发查询全端共享，但回复与家居回执仅回传来源终端；
   - 闹钟/提醒记录 `origin_terminal_id`，到点时发起终端（若在线）与 Mac mini 主机双端响铃兜底，任一端 `ack` 全局消音。
5. **M4 资源保护与零落盘**：每台远程终端在 Swift `RemoteTerminalVisionPool` 仅维护最新 1 帧覆盖槽（`≤ 160 KB` JPEG，零队列堆积），共享有界公平轮询调度器；离线 ASR 使用有界 FIFO 队列（深度 `4`，单请求 `8s` 超时）；所有 JPEG 与 WAV 仅存内存即时释放。

---

## 2. 终端状态机与超时策略

- `none → active`：`POST /api/v1/terminals/session { action: "claim", terminalId, deviceLabel, deviceKind, cameraActive }`，配额未满签发新 `leaseId`，绑定 `ownerKey`（LAN Session Hash）。
- `active → suspended`：终端上报 `suspend`（锁屏/切后台）或超过 `6s` 无心跳/无帧；立刻冻结该终端计时，保留槽位 `120s` 供亮屏无缝恢复。
- `suspended → active`：同一 `terminalId + ownerKey` 发送 `heartbeat` 或 `claim` 立即恢复。
- `active / suspended → evicted`：终端主动 `release`、持续 `suspended` 满 **`120s`** 自动回收、或控制台调用 `POST /api/v1/terminals/:terminalId/disconnect` 强制断开；立即释放槽位、通知 Swift 销毁推理槽并推送 WS `terminal_evicted`。

---

## 3. 多模型并行开发排期（`MT-00` ～ `MT-06`）

| 编号 | 波次 | 范围与文件所有权 | 负责 Agent | 状态 |
| --- | --- | --- | --- | --- |
| `MT-00` | Wave 0 | 落盘本文档、锁定 `SPEC.md` §13、`TASKS.md` 与 `packages/shared` 契约类型 | Antigravity · Gemini 4 Neon（主控） | 进行中 |
| `MT-01` | Wave 1 | `apps/server/**`：多终端注册表、SQLite 按 `terminal_id` 迁移、`VisionEnginePool`、`VoiceEngine` 按来源隔离与闹钟双端响铃、`lan-gateway` & 定向 WS | Codex 6.2 Sol（Cloud，独立 worktree） | 待启动 |
| `MT-02` | Wave 1 | `apps/ui/src/lib/**` & 单测：多终端 API 客户端、稳定 `terminalId`、仅语音模式与 409 满额解析 | OpenCode · Qwen4-35B-A3B Strata LAN（Local `max=1`，与 `MT-01` 并行） | 待启动 |
| `MT-03` | Wave 2 | `apps/desk-shell/**`（Swift 6）：移除 `usesPadSensor` 停本机逻辑、拆分本机与 `RemoteTerminalVisionPool`、FIFO ASR 队列与 Swift 单测 | Codex 6.2 Sol（Cloud，独立 worktree） | 待启动 |
| `MT-04` | Wave 2 | `apps/ui/src/pages/PadPage.tsx` & `/console` 终端标签栏、断开控制、满额提示、手机/平板双适配与视口验收 | Antigravity · Gemini 4 Neon（Cloud UI，与 `MT-03` 并行） | 待启动 |
| `MT-05` | Wave 3 | 集成合并全部分支 + 异厂交叉只读终审（Antigravity ⇄ Codex 6.2 Sol）并闭环 P0/P1 | Antigravity ⇄ Codex 6.2 Sol | 待启动 |
| `MT-06` | Wave 4 | 全仓门禁、持久化代码签名打包 `AI Desk.app`、PR 合入、生产部署与 `self-check.sh` 验收 | 主控 + Codex 6.2 Sol | 待启动 |
