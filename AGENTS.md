# AI Desk · AGENTS.md（v1.3）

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

## 4. T3 Code 多模型分工与协同体系（v1.3 · 双套餐动态均衡 + 本地优先 + 零额外消费）

本仓库在 T3 Code 中采用 **三厂互审（Gemini 4 Neon + Codex 6.3 Astra / 6.2 Sol + Claude 5.5）+ Strata 开机本地硬分流（Qwen4 UD-IQ4_XS 128K）+ Strata 离线双套餐动态均衡（耗尽默认等待刷新，额外按量付费预算 ¥0）+ Worktree 隔离与四道硬门禁** 的混合协作模式。模型 ID 以当前 T3 Code 环境 `orchestrator_capabilities` 实际可用列表为准：

| 角色 | 默认模型（T3 Code 配置） | 备选 / 升级模型 | 核心职责 | 写代码权限 |
| --- | --- | --- | --- | --- |
| **云端主控与架构师（Cloud Architect / Orchestrator）** | **Antigravity · Gemini 4 Neon**（`antigravity / gemini-4-neon`, `thought_level: high`，项目默认主控） | Gemini 池进入保额/保护档或达上限时切 **Claude Sonnet 5.5**（常规）/ **Claude Opus 5.5**（复杂架构与终审）；**Gemini 4 Carbon**（`antigravity / gemini-4-carbon`）须经项目负责人确认后启用（负责人主动指定除外） | 需求拆解、顶层架构与 `SPEC.md` 契约锁定、维护 `TASKS.md`、开工前探活 Strata 与核对双套餐水位并公示路由账单、审查分歧仲裁（同厂分歧交项目负责人）、集成合并、热部署与 ROI 账单交付；**严守轻父线程，禁止在父线程顺手代写大块常规代码** | 协调文档、契约与 **≤ 80 行** 集成微调；超 80 行一律走独立 `worktree` 委派 |
| **本地一线分流节点（Strata 开机主力 · 现金 ¥0）** | **OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K (Strata LAN)**（`opencode / strata/qwen4-35b-a3b-ud-iq4_xs`，RTX 4090 24GB，默认日常编码预设；旧 `Balanced 64K` 已退役） | **视觉专档 `UD-IQ4_XS 64K（有图）`**（仅在 Strata 已实测为 `images: true`，或**经项目负责人确认并手动切换 Strata 模型后**才可启用）；Strata 离线时不自动切换按量付费通道，转入 §4.1 模式 B 由双套餐（`Codex 6.2 Sol` / `Gemini Neon` / `Claude 5.5`）按剩余水位承接 | **模式 A 强制串行承接非禁区 L0～L4 任务**：L0 只读全库检索索引、L1 纯函数/校验/API 封装与错误映射、L2 常规控制台表单/列表 UI 组件、L3 前后端单元测试补全、L4 文档更新（`TASKS.md` 等）与审查已指明行号的 P2/简单 P1 修复 | 限定在微切片指定目录/文件内（独立 worktree）；**严禁触碰核心架构契约、SQLite 破坏性 Schema、跨服务/租约并发状态机及安全脱敏红线** |
| **云端核心开发主力** | **Codex 6.3 Astra**（`codex / gpt-6.3-astra`, 默认 `reasoningEffort: high`，复杂并发/疑难排障可升 `xhigh`） | 常规云端开发与保额档使用 **Codex 6.2 Sol**（`codex / gpt-6.2-sol`）；Codex 水位进入保护档（`< 10%`）或耗尽时向充裕的 Antigravity 套餐转移或等待刷新；**`max` / `ultra` / `persistent`** 超高耗能档位须经项目负责人确认后启用 | **核心后端与关键开发主力**：专注 `apps/server` 核心服务、SQLite 事务与崩溃恢复、多终端/Live 并发状态机、Swift 6 原生引擎、接管本地 2 轮熔断难题；**6.3 优惠仅按可核实适用范围评估（Standard 速度下相较 6.2 Astra 约 3× 套餐可用量，不直接套用 6.2 Sol，严禁从 API 标价推断套餐消耗倍数），优惠结束后重新评估主力模型**；**不担任仲裁者** | 完整写权限（独立 worktree） |
| **图形交互与 UI 视觉验收** | **Antigravity · Gemini 4 Neon**（`antigravity / gemini-4-neon`, `thought_level: high`） | Neon 池紧张时用 **Claude Sonnet 5.5** / **Claude Opus 5.5** 替代；视觉初筛可在 Strata 已切至 `UD-IQ4_XS 64K（有图）` 时由本地辅助，但最终视觉签收归云端 | `/desk` 副屏（800×480、1280×720、三态像素形象、远距可读性、断线/过期态）与高复杂度视觉交互设计；常规控制台表单/列表仍优先拆微切片交本地 Qwen4，主控负责视觉验收与签收 | 前端 `apps/ui` 写权限（复杂交互走独立 worktree）+ 视觉验收签收 |
| **云端独立审查（只读 Reviewer · 三厂互审）** | **严格异厂只读审查**：**Codex 6.3 Astra / 6.2 Sol**、**Gemini 4 Neon** 与 **Claude Sonnet 5.5 / Opus 5.5** 三厂交替，**Grok 已弃用** | 按异厂且当前额度更充裕的原则选派；Codex 紧张时由 **Anthropic `Claude Sonnet 5.5` / `Opus 5.5`** 对 Google Neon 实现无缝接力终审；**双套餐均应预留审查额度** | 独立审查代码质量、状态机与异步竞态边界、接口契约一致性、脱敏与回环安全红线、5 秒时延预算风险；单轮把同类边界问题成组指明，避免碎步乒乓 | **只读，不直接改业务代码**；输出分级审查意见（P0 阻塞 / P1 建议 / P2 备注） |
| **额外按量付费通道（默认禁用 · 预算 ¥0）** | **DeepSeek（`opencode / deepseek/*`）及任何按量付费 / AI Credits 额外通道** | **默认关闭，每日额外预算 ¥0** | 仅在 §4.1.2 所列 5 项条件全部满足且获得项目负责人**单独付费授权**后才可启用；**严禁自动切换，严禁擅改账号计费或 AI Credits 设置** | 仅限获授权后的非禁区微切片 |

### 4.1 双套餐动态水位调度、零额外消费策略与四道硬门禁

1. **派单前探活与双套餐水位评估（路由建议 vs 实际执行分离）**：
   - 主控在启动开发波次前先运行 `bash scripts/probe-local-llm.sh` 与 `node scripts/quota-routing-report.mjs`（仅使用获授权的只读本地缓存与本地 Strata `/health`，严禁输出明文 IP、路径或凭据；报告输出仅为**路由建议**，不自动修改 T3 Code 执行模型或任何账号计费设置）：
   - **模式 A（Strata 开机 · 本地优先 + 双套餐均衡，额外现金 ¥0）**：
     - 本地 `UD-IQ4_XS 128K` 串行承接 **所有非禁区 L0～L4 微切片**（目标本地分流占非禁区输出 **≥ 30%–50%**）；
     - 云端按 Codex 与 Antigravity 各自剩余额度与刷新时间动态平衡：`Codex 6.3 Astra (high)` 负责核心后端/并发/Swift，常规云端保额用 `Codex 6.2 Sol`，`Gemini 4 Neon` 负责主控/架构/视觉与异厂审查；
     - DeepSeek 及一切额外按量付费通道保持停用（预算 ¥0）。
   - **模式 B（Strata 离线 · 双套餐动态均衡 · 耗尽等待刷新，额外现金 ¥0）**：
     - **取消旧版 v1.2「Strata 关机自动启用 DeepSeek」规则**；
     - 优先使用已购 **Codex（6.3 Astra 核心 / 6.2 Sol 常规与保额）** 与 **Antigravity（Gemini 4 Neon / Claude 5.5）** 双套餐，按水位高者多承担适合任务、并始终保留异厂审查额度；
     - 若双套餐均进入保护档或耗尽，默认进入 **等待刷新（`WAIT_FOR_RESET`）**，严禁自动开启 DeepSeek 或 AI Credits 额外消费。
2. **动态额度水位分界、刷新时间调节与保守兜底规则**：
   - **初始剩余额度分界**（Codex 套餐、Antigravity · Gemini、Antigravity · Claude & GPT 分别独立评估）：
     - 🟢 **60%～100%（`abundant` 充裕）**：正常使用 `Codex 6.3 Astra (high)` 与 `Gemini 4 Neon (high)`，充分利用套餐价值；
     - 🟡 **30%～<60%（`balanced` 平衡）**：常规云端编码向 `Codex 6.2 Sol` 与本地 `Qwen4` 倾斜，`6.3 Astra` 保留给核心开发；
     - 🟠 **10%～<30%（`conserve` 保额）**：`6.3 Astra` 仅用于关键任务，优先向另一方更充裕的套餐转移，并开始预留异厂审查额度；
     - 🔴 **0%～<10%（`protect` 保护）**：严格保留应急与审查额度，本地优先，必要时等待刷新；
     - ⚪ **未知（`unknown`）**：缺失观测、快照过期（`stale`）、定时窗口已过期未更新、未授权（`usage_access_required`）或等待同步（`quota_pending`），一律按保守口径处理，绝不假设充裕。
   - **刷新时间调节与周限优先铁律**：
     - 仅当短周期（如 5 小时窗口）剩余处于 `10%～<30%`、距刷新时间 **`≤ 30 分钟`**、且对应 **周周期（7 天窗口）剩余 ≥ 30%** 且未过期时，才可适度放宽一档（`conserve -> balanced`）；
     - **周限优先**：只要周周期剩余 `< 30%`、缺失或已过期，严禁因短周期临近刷新而放宽，并按周周期水位收紧调度；
     - **共享配额池保守处理**：若提供方未拆分分组窗口（共享池）或某子池缺失，不得跨组借用他组余量，受影响池按保守口径封顶并提示人工核对。
   - **DeepSeek 与额外按量付费通道 5 项同时满足授权红线**：
     - 默认每日额外预算 **¥0**，禁止自动启用或切换任何额外付费通道；仅当以下 5 项同时满足时才允许人工启用：① Strata 不可用；② Codex 与 Antigravity 可用套餐额度均不足；③ 任务紧急不可等待刷新；④ 属于允许交给按量通道的非禁区任务；⑤ 获得项目负责人**明确单独付费授权**（或在预先书面批准预算内）。
3. **四道不可绕过的执行硬门禁（以机制替代口头自律）**：
   - **门禁 ① · 开工前强制公示「路由账单」**：运行 `probe-local-llm.sh` 与 `quota-routing-report.mjs` 后、**动第一行代码之前**，主控必须在回复中先输出 4 列路由表（`切片 | 级别(L0–L4/禁区) | 指派模型 | 理由`）。模式 A 下凡属 L0–L4 非禁区任务，**默认强制派给 `strata/qwen4-35b-a3b-ud-iq4_xs`**；若由云端执行，必须显式注明命中的禁区条文。
   - **门禁 ② · 主控「80 行代码红线」与「25 轮线程保鲜」**：
     - 主控在父线程直接编写业务代码（不含 `AGENTS.md`/`SPEC.md`/`TASKS.md` 与契约类型声明）累计净改动 **严禁超过 80 行**；凡新页面、常规表单/列表组件或完整单测文件，一律通过 `delegate_task(..., isolation: "worktree")` 派发，杜绝「图快顺手代写」。
     - 同一父线程达到 **~25 轮** 或切换独立大需求时，主控须主动建议执行 `/compact` 或新开干净父线程，防止在百兆级历史缓存上反复付费。
   - **门禁 ③ · 异厂审查「3 轮收敛闸」**：
     - 审查者第 1 轮应按边界类型成组给出全部 P0/P1；修复方须按根因彻底修透而非打点补丁；若同一特性审查 **第 3 轮仍未收敛**，暂停自动乒乓，由主控列出精确分歧与取舍方案请项目负责人拍板，避免碎步拉锯耗尽套餐额度。
   - **门禁 ④ · 完工必交「ROI 审计单」**：
     - 每个功能波次交付收尾**必须实跑** `node scripts/ai-usage-roi.mjs --hours 24`（或指定 `--since`），并在最终回复中附**本波次模型分流、本地占比、双套餐水位、实际额外现金支出与套餐内 API 等值参考（严格分列，无证据标未知）**；若模式 A 下本地分流为 `0%` 或明显偏低，须明确自查说明原因。
4. **契约先行，权限分级**：
   - 先由云端主控锁定 `SPEC.md` 中的数据结构、SQLite Schema、API 协议与共享类型，再并行拆分任务下发。
   - **本地禁区（须云端直接执行）**：`SPEC.md` 核心契约、SQLite 四表破坏性 Schema 或“四步同事务提交”、复杂跨终端/Live 并发与租约状态机、Keychain/Origin/L0–L4 权限与脱敏安全边界。
5. **本地节点单并发硬限制（`max_concurrency = 1`）与预设切换纪律**：
   - 本地 Strata 引擎对 `Qwen4-35B-A3B` 为单请求排队执行。T3 Code 编排器**同一时间只能向 `OpenCode (Strata LAN)` 派发 1 个活跃任务**，**严禁并发轰炸本地 Strata 端点**。
   - **默认日常预设**：**`UD-IQ4_XS 128K`**（`opencode / strata/qwen4-35b-a3b-ud-iq4_xs`，实测 50K 热命中 98.9% / `0.62s`、112K 稳跑 `316 tok/s`，远胜旧 `Balanced 64K`）。
   - **视觉专档 `UD-IQ4_XS 64K（有图）` 的人工确认约束**：因 Strata 侧无法由 Agent 远程自动切换模型预设，**严禁在未确认前擅自假定本地已开图形模式**；仅当 `probe-local-llm.sh` 实测返回 `images: true`，或**先向项目负责人申请确认、待其手动切至 `UD-IQ4_XS 64K（有图）` 后**，方可派发本地看图/UI 初检任务。
   - **混合并发模型**：全项目同时进行的写代码子任务总数建议不超过 **2～3 个**，即 **最多 `1 个 Local Worker + 1～2 个 Cloud Agent`**。
6. **微切片派单硬标准（Local Qwen4，目标一次通过率 ≥ 85%）**：
   - **规模上限**：单张任务 **≤ 3 个业务文件**、预计净改动 **≤ 300 行**、初始输入上下文 **≤ 20K tokens**；涉及 ≥ 3 个文件的功能拆为串行两单：`实现单（过 typecheck）` → `单测单（过 test）`。
   - **禁止盲扫，Brief 直喂坐标**：派单 Brief 必须直接给出精确文件路径 + 行号区间、粘贴已锁定的 TypeScript 接口签名、明确禁改文件列表；要求读取大文件（> 400 行）时按行号局部读取（每次 ≤ 250 行）。
   - **静默定向自测**：Brief 指定轻量单测命令（如 `pnpm --filter @ai-desk/ui typecheck && node --test <单测文件>`），冗长输出加 `| tail -n 40`，避免日志冲刷前缀缓存。
7. **Worktree 隔离纪律**：
   - 所有**修改代码**的并行子任务一律使用 `delegate_task` 且设置 `isolation: "worktree"`；**调研与独立审查**使用 `isolation: "shared"`；严禁两个并发任务同时修改同一核心契约文件。
8. **标准任务交付闭环**：
   ```text
   探活 Strata（probe-local-llm.sh）+ 读双套餐水位（quota-routing-report.mjs）→ 云端主控锁契约 & 公示路由账单（门禁 ①）
        ↓
   双态执行（模式 A：1 路 Qwen4 128K 串行微切片 + Codex 6.3 Astra / 6.2 Sol 核心并行；模式 B：Codex + Antigravity 双套餐均衡，耗尽等待刷新，额外付费预算 ¥0；主控守 ≤ 80 行红线 门禁 ②）
        ↓
   本地门禁自测通过（typecheck + 定向 unit test 跑绿再回报）
        ↓
   三厂异厂只读审查（Codex 6.3 Astra / 6.2 Sol / Gemini Neon / Claude 5.5，预留审查额度）+ 视觉验收（前端变更）；≤ 3 轮收敛（门禁 ③）
        ↓
   修复 P0/P1（明确行号小修可回本地最多 2 轮，核心竞态直走云端；每次复审新开 delegate_task）
        ↓
   云端主控集成合并 -> 提交 Git & 推送 GitHub -> 实跑 scripts/ai-usage-roi.mjs 并贴出分列 ROI 审计单（门禁 ④）
   ```
9. **需要立刻询问项目负责人的情形**：
   - 需要启用 **`Gemini 4 Carbon`（`antigravity / gemini-4-carbon`）** 或 Codex **`max` / `ultra` / `persistent`** 档位（除非项目负责人本轮已主动指定使用它们）；
   - 需要启用 **DeepSeek** 或任何额外按量付费 / AI Credits 付费通道（默认预算 ¥0，须项目负责人单独授权）；
   - 需要使用本地视觉专档 **`UD-IQ4_XS 64K（有图）`**（需请项目负责人在 Strata 手动切换模型后确认）；
   - 需要硬件实机操作（WOKYIS M5 副屏、外接麦克风、摄像头、手机真机收通知/多终端联调）；
   - 涉及外部凭据、计费设置变更、仓库远端历史改写、破坏性操作或安全边界变更。

### 4.2 任务移交与防死循环熔断机制（Escalation Policy）

为防止本地/低价模型陷入死循环或高价旗舰模型静默烧干包月额度，建立**分层强制升级与审批锁**机制：

1. **触发条件（满足任一项即熔断，禁止原地空转）**：
   - **Local Worker（`Qwen4-35B-A3B`）或 `DeepSeek Flash` —— 2 轮失败自动升级**：
     - 针对同一个编译/运行报错或测试用例连续修改 **2 次仍未通过**；
     - 连续 **2 轮** 偏离 `SPEC.md` 契约、遗漏约束或修复后引入同类回归。
     - 触发后立即停止重试、释放本地唯一并发槽位，保留完整报错日志与 `git diff`，移交云端接管修复。
   - **Cloud 主力（`Codex 6.3 Astra` / `Gemini 4 Neon` / 独立审查）—— 3 轮失败强制收敛/申请审批**：
     - 同一任务、缺陷或审查意见连续 **≥ 3 轮** 出现需求偏差、修复失败或无法收敛。
   - **提前升级（快速通道）**：涉及 SQLite 事务一致性、多终端/Live 并发竞态、崩溃恢复、5 秒时延瓶颈或安全红线问题，若第 1 轮已明显超出本地/Flash 能力边界，主控端直接升级至云端，不等满 2 轮。

2. **升级路由表**：

| 原执行模型 / 场景 | 触发条件 | 升级目标模型（T3 Code 配置） | 说明 |
| --- | --- | --- | --- |
| **Local Worker（`Qwen4-35B-A3B`）** 或 **DeepSeek Flash**（后端/逻辑/单测/常规报错） | 同一报错或契约偏差连续失败 **2 轮**（核心事务/安全问题 **1 轮**可直升） | **Codex 6.3 Astra**（`codex / gpt-6.3-astra`, `reasoningEffort: high` / `xhigh`）<br>或 **Antigravity**（`Gemini 4 Neon`，限额时 `Claude Sonnet 5.5` / `Opus 5.5`） | 立即停试并释放本地槽位；核心逻辑、并发与后端排障优先升 **Codex 6.3 Astra**，跨模块重梳或 Codex 限额时由 **Antigravity** 接管 |
| **Local Worker（`Qwen4-35B-A3B`）** 或 **DeepSeek Flash**（前端/样式/交互） | 连续失败 **2 轮** | **Antigravity**（`Gemini 4 Neon`, `thought_level: xhigh`；限额时 `Claude Opus 5.5` / `Sonnet 5.5`） | 结合 `preview_*` 在 `800×480`、`1280×720` 与桌面视口实测收口 |
| **云端独立审查（Codex 6.3 Astra / Antigravity / Claude 5.5）** | 审查结论 **≥ 3 轮** 无法收敛 | 按 §7 保持**不同厂家模型交替**，暂停自动乒乓；由 **主控端（Antigravity）** 整理分歧并仲裁（**Codex 不作为仲裁者**） | 若实现方与主控同属 Antigravity，或涉及核心架构/安全红线分歧，直接由**项目负责人仲裁** |
| **Codex 6.3 Astra (`xhigh`) / Gemini 4 Neon (`xhigh`)**（顽固架构或系统级死锁） | 提高推理档位并做异厂交叉诊断后，仍连续 **≥ 3 轮** 未攻克 | **向项目负责人申请确认后**，按问题类型启用 **Gemini 4 Carbon**（`antigravity / gemini-4-carbon`）或 **Codex 6.3 Astra (`max` / `ultra`)** | **硬审批锁：严禁未经确认静默调用 Carbon 或 Codex `max`/`ultra`/`persistent`**（项目负责人主动指定使用除外）；启用后若连续 2 轮仍未收敛，暂停自动迭代并上报精确现象 |

3. **升级交接规范（Handoff Packet）**：
   - 升级时须**新开一个 `delegate_task`**（不复用已陷入死循环的旧会话；如旧任务仍在跑先 `task_cancel` 释放槽位）。
   - 新 Brief 必须携带完整失败上下文，避免新模型重复踩坑：
     - 原始需求与 `SPEC.md` / `TASKS.md` 编号；
     - 失败轮次的精确现象、完整报错日志、失败测试用例、`git diff` 摘要以及已证伪的尝试路径；
     - 当前分支/worktree 位置与涉及的文件范围。
   - 在 `TASKS.md` 中简记升级原因（原模型 → 目标模型、失败轮次与最终根因），用于持续优化后续本地/云端任务派发边界。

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
Reviewed-by: <Codex-6.3-Astra / Codex-6.2-Sol / Gemini-4-Neon / Claude-Opus-5.5 / Claude-Sonnet-5.5 / Human（如适用）>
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
- **双套餐动态均衡与四道硬门禁基线（v1.3 · 2026-12-20 生效）**：
  - 每次开发波次前运行 `bash scripts/probe-local-llm.sh` 与 `node scripts/quota-routing-report.mjs`，并先公示**路由账单**（门禁 ①）；主控父线程直接写业务代码严守 **≤ 80 行红线**、满 ~25 轮主动提示 `/compact` 或新开线程（门禁 ②）；异厂审查 **≤ 3 轮** 收敛或升级仲裁（门禁 ③）；波次交付必跑 `node scripts/ai-usage-roi.mjs` 并贴出区分实际额外现金支出与套餐内 API 等值参考的 ROI 审计单（门禁 ④）。
  - **Strata 开机（模式 A）**：默认路由至局域网 Strata 节点 **`Qwen4-35B-A3B UD-IQ4_XS 128K`**（`opencode / strata/qwen4-35b-a3b-ud-iq4_xs`，严格执行 `max_concurrency = 1`、微切片 ≤3 文件 / ≤300 行 / ≤20K 初始上下文、2 轮失败自动升级云端；旧 `Balanced 64K` 已退役）；所有非禁区 L0–L4 切片默认强制交本地，额外按量付费通道保持停用（预算 ¥0）。**视觉专档 `UD-IQ4_XS 64K（有图）` 须经项目负责人确认并手动切换 Strata 后方可启用**（或探活已实测 `images: true`）。具体局域网端点见本地 OpenCode 配置，严禁以明文 IP 写入仓库。
  - **Strata 离线（模式 B · 零额外现金）**：优先在已购 **Codex（6.3 Astra 核心 / 6.2 Sol 常规与保额）** 与 **Antigravity（Gemini 4 Neon / Claude 5.5）** 双套餐间按短周期/周周期剩余额度与距刷新时间动态调度（初始分界 60%/30%/10%，短周期临近刷新 ≤30 分钟且周额度 ≥30% 才可适度放宽，周限优先；未知、陈旧或共享配额池保守处理；预留审查额度）；双套餐均不足时默认等待刷新。**DeepSeek 按量付费默认关闭、每日额外预算 ¥0**，未经项目负责人单独授权严禁启用或切换任何额外付费通道，亦严禁擅改账号计费/AI Credits 设置。
- **高耗能模型/档位审批锁与 6.3 优惠口径**：
  - **Codex 6.3 Astra**（`codex / gpt-6.3-astra`，`high` / `xhigh`）保留为 Codex 核心开发主力；6.3 优惠仅按可核实适用范围评估（Standard 速度下相较 6.2 Astra 约 3× 套餐可用量，不直接套用 6.2 Sol，不以 API 标价推断套餐消耗倍数），优惠结束后重新评估；
  - **Gemini 4 Carbon**（`antigravity / gemini-4-carbon`）以及 Codex **`max` / `ultra` / `persistent`** 超高耗能档位默认禁用，仅在连续 ≥ 3 轮未解顽固系统级死锁时，**经项目负责人确认后方可启用**（项目负责人主动指定时除外）。
- **Codex / Antigravity 配额约束**：
  - Codex 默认主力为 **Codex 6.3 Astra**（`codex / gpt-6.3-astra`, `reasoningEffort: high`），轻量保额备选为 **Codex 6.2 Sol**（`codex / gpt-6.2-sol`），**不作为仲裁者**；若 Codex 整体达配额上限，跨厂家终审由 **Anthropic `Claude Sonnet 5.5` / `Opus 5.5`** 无缝接力。
  - Antigravity 默认使用 **Gemini 4 Neon**（`antigravity / gemini-4-neon`）；达配额上限时无缝切换 **Claude Sonnet 5.5**（常规）与 **Claude Opus 5.5**（复杂架构/终审）。
- **Grok 状态**：**Grok 已弃用**，不再参与任何开发或审查环节。
- **GitHub 提交流程**：仓库绑定 `https://github.com/mofu-WXG/AI-Desk.git`，提交身份 `mofu-WXG <144998571+mofu-WXG@users.noreply.github.com>`；功能开发采用短生命周期分支 + PR（推荐 Squash Merge），合入前通过自动验证与独立审查。
- **三厂交替开发与独立审查基线（重要原则）**：审查者必须来自与实现者**不同厂家**（Google / OpenAI / Anthropic），严禁自审；Local Worker 与 DeepSeek 不担任最终 Reviewer，Codex 不担任仲裁者。
  - **OpenCode Local（`Qwen4-35B-A3B`）或 DeepSeek Flash 实现** → 常规/前端/单测变更默认由 **Antigravity**（`Gemini 4 Neon` / `Claude Sonnet 5.5` / `Opus 5.5`）执行异厂只读审查（前端同步完成视口验收）；后端核心逻辑/SQLite/性能变更可指派 **Codex 6.3 Astra** 或 **Antigravity** 审查。
  - **Codex 实现**（`codex / gpt-6.3-astra` 或 `gpt-6.2-sol`）→ **Antigravity 独立只读审查**（`Gemini 4 Neon` / `Claude Opus 5.5` / `Claude Sonnet 5.5`）。
  - **Antigravity 实现**（`gemini-4-neon` / `claude-opus-5-5` / `claude-sonnet-5-5` / 经确认或指定后的 `gemini-4-carbon`）→ 优先 **Codex 6.3 Astra 独立只读审查**（`codex / gpt-6.3-astra`, `reasoningEffort: high`）；若 Codex 达配额上限，由 **Anthropic `Claude Sonnet 5.5` / `Opus 5.5`**（对 Gemini 异厂）或等待 Codex 恢复完成跨厂家复审。
