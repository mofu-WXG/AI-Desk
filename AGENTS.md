# AI Desk · AGENTS.md（v1.0）

> 本文件是 **AI Desk** 仓库的统一协作与研发规范，供项目负责人及 T3 Code 中所有 AI Agent 共同遵守。
> 基线依据：[docs/ai-desk-v1.1/design.md](docs/ai-desk-v1.1/design.md)（《AI Desk 整体方案与第一阶段详细设计 V1.1》）与交互原型 [docs/ai-desk-v1.1/desk-demo.html](docs/ai-desk-v1.1/desk-demo.html)。

---

## 1. 项目概览与阶段边界

- **目标主机**：Mac mini M4（macOS）
- **首期终端**：WOKYIS M5 5 英寸桌面副屏（参考逻辑画布 `800 × 480`，真实分辨率/缩放以 W1 实机勘验为准）
- **首期产品（W1～W4 · V0.5 研发感知副屏）**：
  - 开发者在原研发平台启动任务后可离开主屏，副屏持续显示当前运行状态、重点任务、数据新鲜度与主机指标；
  - 真实任务进入完成或失败终态后，手机通过单一已授权推送通道收到脱敏摘要通知；
  - **首期唯一硬性验收口径**：一次真实研发任务从原平台终态（`T0`）走到副屏渲染（`T2`）与手机锁屏可见（`T4`），满足 **`T4 - T0 ≤ 5.0 秒`**，且运行号、项目、终态准确、无重复、可恢复。
- **版本路线（严守阶段门槛，不跨阶段提前扩散）**：
  1. **W1～W4 · V0.5**：研发感知副屏（单真源只读采集 + SQLite 事务与 outbox + `/desk` & `/console` + 单一推送通道）
  2. **W5～W8 · V1.0**：家居与电源中枢（独立 HA、灯/空调/窗帘能力回读、本地摄像头预览、Windows WOL 与受控正常关机）
  3. **W9～W12 · V1.2**：语音与个人备忘（按键录音 + ASR + 确定性工具 + macOS TTS + Obsidian 指定目录写入）

### 一期严格禁止事项（Scope & Safety Guardrails）
- **不扩展多平台并行接入**：W1 从已安装的 T3 Code / Codex / Orca 中只选定**一个**有可信终态证据的数据源；审批、继续任务和代码操作留在原平台。
- **不把模拟数据算入验收**：合成样例仅用于单测与 UI 回归，不可替代真实平台任务与真机通知验收。
- **不做假终态推断**：采集源失联、权限被撤销、字段变更或解析失败时，保留上次观测并显式标记“过期/未知”，严禁推断为“完成”或“失败”。
- **严守本地安全与脱敏边界**：
  - 一期服务默认仅监听回环地址（`127.0.0.1`），浏览器写入口校验 Origin 与本地会话；
  - 推送密钥/令牌仅存 macOS Keychain，严禁写入仓库、日志或 SQLite 明文；
  - 原始文件路径、提示词、源码、访问凭据、原始命令输出严禁进入浏览器响应或手机推送载荷。
- **后续阶段权限分级红线**：L0 只读查询 / L1 普通灯光 / L2 空调与窗帘（参数校验与联锁）/ L3 电脑关机（逐次人工确认且拦截活动任务）/ L4 门锁、燃气与高风险电热设备默认禁止 AI 接触。

---

## 2. 权威资料与目标工程结构

### 已有资料
- `docs/ai-desk-v1.1/design.md`：V1.1 整体方案与第一阶段详细设计
- `docs/ai-desk-v1.1/desk-demo.html`：副屏交互原型（800×480 参考布局、三态像素形象与演示台）
- `docs/ai-desk-v1.1/desk-preview.png`：副屏运行态视觉基线

### 规划目录（按阶段逐步建立）
- `SPEC.md`：从 `design.md` 固化的接口契约、状态机、字段与安全基线（变更须主控端评审）
- `TASKS.md`：当前阶段任务清单、实机勘验结论、阻塞项与验收证据索引
- `apps/ui`：TypeScript + React + Vite + Tailwind CSS，承载 `/desk`（无触控副屏）与 `/console`（桌面历史/健康/诊断）
- `apps/server`：Node.js + Fastify + `better-sqlite3` + `EventEmitter` 单进程核心服务
- `apps/server/adapters/agent-watcher`：唯一启用的研发真源适配器（最小契约：`probe()` / `snapshot()` / `watch(cursor)`）
- `apps/server/adapters/{ha-client,pc-power,obsidian}`：仅在 V1.0 / V1.2 阶段引入
- `docs/evidence/`：脱敏后的实机验收记录表（禁止提交含密钥或未脱敏源码日志的原始文件）

---

## 3. 核心架构与契约铁律

1. **存储与事务一致性（SQLite）**：
   - 4 张核心表：`runs`（主键 `(source, projectId, runId, attempt)`）、`events`（单调 `seq` + 唯一 `eventKey`）、`source_offsets`、`outbox`（唯一 `(eventKey, channel)`）。
   - **写入顺序**：插入事件 → 更新任务投影 → 写入待发 outbox → 推进采集游标，**四者在同一 SQLite 事务提交后再广播**。
   - **幂等与重试**：已达终态的 attempt 不被晚到的 `running` 覆盖，不重复建业务通知；网络响应丢失标为 `uncertain`，无渠道幂等键时不得盲目重发。
2. **接口契约（一期基线）**：
   - `GET /api/v1/desk`：同一快照的 `seq`、活动数、重点任务、主机指标、健康与新鲜度
   - `GET /api/v1/events?after=<seq>`：按 `seq` 递增分页与后继游标
   - `WS /api/v1/stream?after=<seq>`：先订阅缓冲、再补齐持久事件、按 `seq` 去重，主机样本仅发最新值
   - `GET /api/v1/health`：分项健康与上次成功时间（不回显路径/密钥/Webhook）
   - `POST /api/v1/notify/test`：仅限本地控制台确认后触发，校验同源与限流，不计入任务验收
3. **时间与状态展示初值（可在 W1 实测后修订并回写 `SPEC.md`）**：
   - 轮询备选周期 `1s`（单飞不重入）；健康心跳 `2s`；过期阈值 `6s`；离线阈值 `15s`；终态突出展示 `15s`；CPU/内存采样 `2s`，磁盘采样 `30s`。
   - 副屏状态优先级：来源失联/未知 > 新失败告警 > 活动任务 > 最近完成 / 待机。

---

## 4. T3 Code 多模型分工与协同体系

本仓库在 T3 Code 中采用 **主控编排 + 专业分工 + 独立审查 + Worktree 并行开发** 的多模型协作模式。模型 ID 以当前 T3 Code 环境 `orchestrator_capabilities` 实际可用列表为准：

| 角色 | 默认模型（T3 Code 配置） | 备选模型 | 核心职责 | 写代码权限 |
| --- | --- | --- | --- | --- |
| **主控端（PM / 项目经理 / Orchestrator）** | **Antigravity · Gemini 4 Neon**（`antigravity / gemini-4-neon`, `thought_level: high`，项目默认主控） | Neon 达上限时用 **Antigravity · Claude Opus 5.5**（`antigravity / claude-opus-5-5`, `thought_level: high`）或 **Claude Sonnet 5.5**（`antigravity / claude-sonnet-5-5`, `thought_level: high`）；与 **Codex 6.2 Sol**（`codex / gpt-6.2-sol`, `reasoningEffort: high`）交替 | 需求拆解、维护 `SPEC.md`/`TASKS.md`、拆分任务契约、通过 `delegate_task` 调度并行子任务、仲裁审查意见、组织集成与向项目负责人汇报阻塞 | 协调文档与小修；大块功能按不同厂家交替原则派发专业角色 |
| **主力架构与核心开发 / 系统集成** | **Codex 6.2 Sol**（`codex / gpt-6.2-sol`, `reasoningEffort: high` / `xhigh`） | 无特殊需求**仅使用 Codex 6.2 Sol**（取消 Astra / Astra Max 自动接管；Codex 达配额上限时，Codex 负责的开发暂停并待恢复后继续） | 工程骨架搭建、`apps/server` 核心服务、SQLite schema 与事务状态机、`agent-watcher` 勘验与实现、主机指标、outbox 推送投递器、多分支集成与回归 | 完整写权限（独立 worktree） |
| **图形交互与 UI 验收** | **Antigravity · Gemini 4 Neon**（`antigravity / gemini-4-neon`, `thought_level: high`） | Neon 达上限时用 **Antigravity · Claude Opus 5.5**（`antigravity / claude-opus-5-5`）或 **Claude Sonnet 5.5**（`antigravity / claude-sonnet-5-5`）替代 | `/desk` 副屏（800×480、1280×720、三态像素形象、远距可读性、断线/过期态）与 `/console` 前端实现；使用 T3 Code `preview_*` / `html_preview` 做视觉验收、交互检查与截图留证 | 前端 `apps/ui` 写权限 + 视觉验收签收 |
| **独立审查（只读 Reviewer）** | **不同厂家模型交替只读审查**：**Codex 6.2 Sol** 与 **Antigravity（Gemini 4 Neon，达上限时由 Claude Opus 5.5 / Sonnet 5.5 替代）**（按 §7 根据实现方分派） | 按 §4.2 提档复审（不打破不同厂家交替原则） | 独立审查代码质量、状态机边界（重复终态/乱序/重启/日志轮转）、接口契约一致性、脱敏与回环安全红线、5 秒时延预算风险 | **只读，不直接改业务代码**；输出分级审查意见（P0 阻塞 / P1 建议 / P2 备注） |
| **规格清晰的独立子任务** | **OpenCode · DeepSeek V4.1 Flash**（`opencode / deepseek/deepseek-flash`, `variant: high`） | `opencode / opencode/deepseek-v4.1-flash-free`<br>`opencode / deepseek/deepseek-v4-pro` | 契约已锁定的独立模块：纯函数工具、Schema 校验、单测/边界测试、合成日志 fixture、脚本与文档整理 | 限定在任务明确指定的目录/文件内（独立 worktree） |

### 4.1 并行多线程开发规则

1. **契约先行，再并行派发**：
   - 先由主控端与 Codex 6.2 锁定 `SPEC.md` 中的数据结构、API 协议与共享类型，再并行拆分后端、前端与测试任务。
2. **Worktree 隔离**：
   - 所有**修改代码**的并行子任务，一律使用 `delegate_task` 且设置 `isolation: "worktree"`，保证各线程在独立工作树与分支中开发，互不污染。
   - **调研与独立审查**使用 `isolation: "shared"`。
   - 同时进行的写代码子任务建议不超过 **2～3 个**，且必须在任务说明中写明**文件所有权边界**（例如：Codex 负责 `apps/server/**`，Neon 负责 `apps/ui/**`，DeepSeek Flash 负责 `packages/shared/**` 或 `tests/fixtures/**`），严禁两个并发任务同时修改同一核心契约文件。
3. **标准任务交付闭环**：
   ```text
   主控拆解任务 & 锁定契约
        ↓
   并行开发（Codex 6.2 后端 / Neon 前端 / DeepSeek Flash 独立模块，各占独立 worktree）
        ↓
   自测通过（typecheck + build + unit test）
        ↓
   Codex 与 Antigravity 按 §7 不同厂家交替只读审查 + Antigravity 副屏视口 UI 验收（前端变更）
        ↓
   修复 P0/P1 问题（小改动直接修；重大变更按 §7 重新开 delegate_task 复审）
        ↓
   主控 / Codex 6.2 集成合并 -> 提交 Git & 推送 GitHub
   ```
4. **委派说明（Brief）必填项**：
   - 目标与对应的 `TASKS.md` 编号（如 `W2-03`）
   - 允许修改的目录/文件范围与禁止触碰的边界
   - 依赖的 `SPEC.md` 章节或样例路径
   - 验收命令与完成标准（Definition of Done）
5. **需要立刻询问项目负责人的情形**：
   - W1 真源勘验结果不符合终态可靠性要求，需要改选平台或调整排期；
   - 需要硬件实机操作（接 WOKYIS M5 测分辨率/休眠、外接麦克风拾音、手机真机收通知录屏测 T0～T4）；
   - 涉及外部凭据、付费通道、仓库远端历史改写、破坏性操作或安全边界变更。

### 4.2 模型升级与兜底机制（Escalation Policy）

为避免低成本或特定擅长方向的模型在复杂问题上陷入死循环，建立**“3 次失败强制升级”**机制：

1. **触发条件（满足任一项即升级，禁止原地空转）**：
   - **OpenCode（DeepSeek）** 实现任务或 **Codex / Antigravity** 执行独立审查时，在同一任务或缺陷上连续 **≥ 3 次** 出现：
     - 无法准确理解需求、反复偏离 `SPEC.md` 契约或遗漏约束；
     - Bug 修复失败、测试/构建未通过，或修复后引入同类回归；
     - 审查意见连续 3 轮出现明显误判、脱离架构上下文或无法收敛。
   - **提前升级（快速通道）**：涉及 SQLite 事务一致性、崩溃恢复、5 秒时延瓶颈或安全红线问题，若前 1～2 次已明显超出当前模型边界，主控端可不等满 3 次直接升级。

2. **升级路由表**：

| 原执行模型 / 场景 | 触发条件 | 升级目标模型（T3 Code 配置） | 说明 |
| --- | --- | --- | --- |
| **OpenCode · DeepSeek V4.1 Flash**（后端/逻辑/单测/修 Bug） | 需求理解偏差或修复失败 **≥ 3 次** | **Codex 6.2 Sol**（`codex / gpt-6.2-sol`, `reasoningEffort: high` / `xhigh`）<br>或 **Antigravity**（优先 `Gemini 4 Neon`，达上限时用 `Claude Opus 5.5` / `Claude Sonnet 5.5`） | 核心逻辑、并发与疑难排障优先升 **Codex 6.2 Sol**；跨模块需求理解与方案重梳可由 **Antigravity** 协助（无特殊需求不切 Astra / Astra Max） |
| **OpenCode · DeepSeek V4.1 Flash**（前端/样式/交互问题） | 理解偏差或修复失败 **≥ 3 次** | **Antigravity**（优先 `Gemini 4 Neon`，`thought_level: xhigh`；达上限时用 `Claude Opus 5.5` / `Claude Sonnet 5.5`） | 结合 `preview_*` 在 `800×480` 与 `1280×720` 视口实测收口 |
| **Codex / Antigravity**（独立审查） | 无法理解复杂需求或审查结论 **≥ 3 轮** 无法收敛 | 按 §7 保持**不同厂家模型交替**，优先提高该侧模型的推理档位（Codex 侧仅用 `gpt-6.2-sol`；Antigravity 侧 Neon 达上限时用 `Claude Opus 5.5` / `Sonnet 5.5`）。最高档位仍无法收敛时，由主控端仲裁。 | 主控端与实现方属于同一厂家时，由项目负责人仲裁 |
| **Codex 6.2 Sol**（常规主力开发） | 顽固架构/系统 Bug 修复失败 **≥ 3 次** | 提高 **Codex 6.2 Sol** 推理档位 + **Antigravity**（`Gemini 4 Neon` / `Claude Opus 5.5` / `Claude Sonnet 5.5`）跨厂家交叉诊断 | **取消 Astra / Astra Max 自动接管规则**（无项目负责人明确指定不启用 Astra）；若连续 2 次仍无法收敛，暂停自动迭代并带精确现象上报项目负责人 |

3. **升级交接规范（Handoff Packet）**：
   - 升级时须**新开一个 `delegate_task`**（不复用已陷入死循环的旧会话；如旧任务仍在跑先 `task_cancel`）。
   - 新 Brief 必须携带完整失败上下文，避免新模型重复踩坑：
     - 原始需求与 `SPEC.md` / `TASKS.md` 编号；
     - 前 3 次失败的精确现象、错误输出/失败测试用例，以及已证伪的尝试路径；
     - 当前分支/worktree 位置与涉及的文件范围。
   - 在 `TASKS.md` 中简记升级原因（原模型 → 目标模型、失败次数与最终根因），用于持续优化后续任务派发边界。

---

## 5. GitHub 与 Git Commit 规范

- **远程仓库**：`https://github.com/mofu-WXG/AI-Desk.git`（远端名 `origin`）
- **默认主干**：`main`（始终保持可构建、可测试、可回滚的干净状态）

### 5.1 分支策略
- 禁止多任务直接在 `main` 上并行提交未审查的半成品；日常开发使用短生命周期分支：
  - `feat/<scope>-<short-desc>`：新功能（如 `feat/watcher-t3-probe`、`feat/ui-desk-screen`）
  - `fix/<scope>-<short-desc>`：缺陷修复（如 `fix/outbox-uncertain-retry`）
  - `docs/<short-desc>`：方案、SPEC、TASKS、AGENTS 与验收记录
  - `test/<scope>-<short-desc>`：测试与合成样例
  - `chore/<short-desc>`：脚手架、依赖、CI 与工具配置
  - `exp/w1-<short-desc>`：W1 探索性只读探针（结论沉淀后再合入或归档）
- 合并方式：推荐 **PR + Squash Merge**（单个功能分支合入 `main` 保持清晰单提交），或由主控端在本地完成集成测试与 §7 规定的独立审查后 Fast-Forward / 普通合并并保留清晰 commit 历史。
- **严禁**：对 `main` 执行 `git push --force` 或重写已推送的共享历史。

### 5.2 Commit Message 规范（Conventional Commits）

格式：
```text
<type>(<scope>): <简明摘要，不超过 72 字符>

[可选正文：说明变更原因、关键设计取舍、测试与审查结果]

Refs: <P1-xx / W1-xx>
Reviewed-by: <Codex-6.2-Sol / Gemini-4-Neon / Claude-Opus-5.5 / Claude-Sonnet-5.5 / Human（如适用）>
```

- **允许的 `<type>`**：
  - `feat`：新增功能或能力
  - `fix`：缺陷修复
  - `docs`：文档（`AGENTS.md`、`SPEC.md`、`TASKS.md`、验收记录等）
  - `refactor`：不改变外部行为的重构
  - `test`：补充或修正测试与合成样例
  - `perf`：性能优化（如降低采集/通知延迟）
  - `chore`：构建脚本、依赖、T3 脚本或仓库配置
- **推荐的 `<scope>`**：
  - `spec`、`agent`、`server`、`watcher`、`sqlite`、`notify`、`ui-desk`、`ui-console`、`host-metrics`、`deploy`、`evidence`
- **颗粒度原则**：一次 commit 只做一件逻辑完整的事；文档/规范调整与业务代码改动分开提交；禁止提交包含 `WIP`、`tmp` 或明文密钥的提交。

### 5.3 提交与合并前检查清单（Pre-Commit / Pre-Merge Gate）
1. **无敏感信息泄露**：检查 `git diff --cached`，确认不含 Token、Webhook URL、Keychain 密码、个人敏感绝对路径、本地 SQLite `.db` 文件或未脱敏原始日志。
2. **自动化验证通过**（代码仓库初始化后强制执行）：
   - TypeScript 类型检查通过
   - 前端与后端构建通过
   - 状态机、去重、游标恢复与脱敏单元测试通过
3. **独立审查闭环**：
   - 涉及核心状态机、SQLite 事务、采集器、通知投递或安全边界的变更，合入 `main` 前须按 §7 完成独立审查并关闭所有 P0 问题；
   - 涉及 `/desk` 或 `/console` 的视觉与交互改动，须经过 **Antigravity**（优先 Neon，达上限时由 Claude Opus 5.5 / Sonnet 5.5 替代）在 `800×480`、`1280×720` 及桌面视口下验收。

---

## 6. 实机验收与证据规范（V0.5）

所有一期验收项（`H01`、`R01`、`R02`、`R03`、`N01`、`N02`、`S01`）统一按以下字段登记在 `TASKS.md` 或 `docs/evidence/`：

| 字段 | 说明 |
| --- | --- |
| 日期与版本 | 测试日期、Git Commit SHA、原平台版本、macOS 与硬件信息 |
| 来源与通道 | 选定的研发真源与手机推送通道 |
| 任务标识 | `runId` / `attempt`（及 `eventKey` / `seq`） |
| 时延分段 | `T0`（原平台终态）→ `T1`（入库）→ `T2`（副屏显示）→ `T3`（服务商受理）→ `T4`（手机可见）、最大时钟误差、实测 `T4 - T0` |
| 结论与证据 | `通过` / `失败` / `证据不足`，附脱敏日志路径或视频/截图索引及验收人 |

---

## 7. 已确认基线约定

- **规范文件命名**：固定采用 `AGENTS.md`（Codex / OpenCode / Antigravity / T3 Code 自动加载）。
- **项目默认主控**：`Antigravity · Gemini 4 Neon`（`thought_level: high`），新建线程默认启用 `worktree` 隔离；环境后台调度为 `performance`，Source Control 风格为 `conventional_commits`。
- **Codex 侧模型约束**：**取消 Astra / Astra Max 自动接管规则**。没有项目负责人明确指定的特殊需求时，Codex 侧统一**仅使用 Codex 6.2 Sol**（`codex / gpt-6.2-sol`）。若 Codex 触发配额上限，由 Codex 负责的开发/修复部分暂停，待 Codex 配额恢复后继续。
- **Antigravity 侧配额替代**：默认使用 **Gemini 4 Neon**（`antigravity / gemini-4-neon`）；当 Neon 达到配额上限时，使用 **Claude Opus 5.5**（`antigravity / claude-opus-5-5`）和 **Claude Sonnet 5.5**（`antigravity / claude-sonnet-5-5`）替代。
- **GitHub 提交流程**：仓库绑定 `https://github.com/mofu-WXG/AI-Desk.git`，提交身份 `mofu-WXG <144998571+mofu-WXG@users.noreply.github.com>`；功能开发采用短生命周期分支 + PR（推荐 Squash Merge），合入前通过自动验证与独立审查。
- **OpenCode DeepSeek 渠道**：优先 `deepseek/deepseek-flash`，额度受限时降级 `opencode/deepseek-v4.1-flash-free`；连续失败 ≥ 3 次严格触发 4.2 升级机制。
- **不同厂家模型交替开发与独立审查基线（重要原则）**：**Antigravity 与 Codex 交替**推进并执行交叉只读审查，审查者必须来自与实现者**不同厂家**，严禁自审；Grok 退出审查排班。
  - **Codex 实现**（`codex / gpt-6.2-sol`）→ **Antigravity 审查**（优先 `antigravity / gemini-4-neon`, `thought_level: xhigh`；Neon 达上限时用 `antigravity / claude-opus-5-5` 或 `antigravity / claude-sonnet-5-5`, `thought_level: high`）。
  - **Antigravity 实现**（`gemini-4-neon` / `claude-opus-5-5` / `claude-sonnet-5-5`）→ **Codex 6.2 Sol 审查**（`codex / gpt-6.2-sol`, `reasoningEffort: high`；若 Codex 达配额上限，待恢复后完成跨厂家复审）。
  - **OpenCode · DeepSeek 实现** → 由主控端按变更范围从 Antigravity 或 Codex 6.2 Sol 中指派一位不同厂家模型审查。
