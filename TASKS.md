# AI Desk · 第一阶段任务与验收跟踪（TASKS.md）

> 当前阶段：**V1.2 书桌双模式视觉感知 · 第一、二阶段软件已完成（待负责人确认，不推进第三阶段手势与生产部署）**
> 阶段状态：**全仓软件校验全绿（Server 99 + UI 42 + Deploy 29 + Swift 原生壳 782 绿 + `-warnings-as-errors` 签名构建通过）；经 Grok 4.7 重负载实现 + Codex 6.2 Sol 多轮跨厂家独立只读审查与全量收口，详细设计见 [docs/ai-desk-v1.2/desk-vision-design.md](docs/ai-desk-v1.2/desk-vision-design.md)**
> 协作规范见 [AGENTS.md](AGENTS.md)，工程契约见 [SPEC.md](SPEC.md)，V0.5 实机验收报告见 [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md)。
> **当前排班（2026-12-08）**。Grok 停用，首审和复审恢复为 Codex 6.2 Sol 与 Antigravity 交叉只读。具体分派见 [AGENTS.md §7](AGENTS.md#7-已确认基线约定)。

---

## 1. 阶段总览（W1～W4）

| 周次 | 重点目标 | 状态 | 负责人 / 主力角色 |
| --- | --- | --- | --- |
| W0 | 方案导入、T3 Code 多模型与 Worktree 配置、`AGENTS.md` / `SPEC.md` / `TASKS.md` 与 GitHub 建仓同步 | 已完成 | 主控（Gemini 4 Neon）+ 项目负责人 |
| W1 | 真源勘验与锁定（T3 Code 0.1.13）、最小只读探针与 Grok 审查、两条真实轨迹实测、副屏实测与飞书通道锁定 | 已达标（仅剩外接麦克风插上补测，不阻塞后续） | Codex 6.2 + Grok 4.7 + 主控 + 项目负责人 |
| W2 | Fastify 单进程、SQLite 4 表事务与游标持久化、归一化状态机、`outbox` 骨架、主机指标与健康检查 | 已完成 | Codex 6.2 + DeepSeek Flash + Grok 4.7 + 主控 |
| W3 | `/desk`（实机 `1280×720` 副屏、三态像素形象、远距大字号、断线/过期态）与 `/console`（时间线/健康/诊断）及静态托管 | 已完成 | Gemini 4 Neon + Codex 6.2 + Grok 4.7 审查 |
| W4（已结项） | 飞书签名投递（Keychain + outbox 工作器 + `uncertain` 保护）、原生 macOS Swift `WKWebView` 副屏壳（`AI Desk.app`）、macOS `launchd` LaunchAgent 部署与自检、变更点 1（直显项目名与任务标题）、真机 5 秒端到端验收 | 已完成并验收 | Codex 6.2 + DeepSeek Flash + Claude Opus 5.5 / Codex Astra 审查 + 主控 + 项目负责人（真机） |

---

## 2. W1 启动前准备清单（W0）

- [x] 提取 V1.1 方案与交互原型至 `docs/ai-desk-v1.1/`
- [x] 核对本机 T3 Code 多模型能力（Neon / Codex 6.2 / Grok 4.7 / OpenCode DeepSeek）
- [x] 完成 T3 Code 项目级（`AI-DESK`）与环境级配置（默认主控、worktree 模式、performance 档位、Conventional Commits、Saved Scripts）
- [x] 建立 `AGENTS.md`（含 3 次失败自动升级机制）、`SPEC.md`、`TASKS.md` 与 `.gitignore`
- [x] 完成 `gh auth login` 浏览器授权并推送首批提交到 `https://github.com/mofu-WXG/AI-Desk.git`
- [x] 开启 `AI-DESK` 项目 `autoPull`
- [x] 项目负责人确认启动 W1 正式开发（2026-12-01）

---

## 3. W1 任务拆解

| 编号 | 任务 | 推荐模型 | 交付物 / 完成判据 | 状态 |
| --- | --- | --- | --- | --- |
| W1-01 | 盘点本机已安装 T3 Code / Codex / Orca 版本、运行账户与只读数据/日志/接口位置 | Codex 6.2（只读调研） | 已完成候选对比表与 6 项能力核验，**唯一推荐 T3 Code (Beta) 0.1.13** 进入 W1-02 | 已完成 |
| W1-02 | 在首选平台（T3 Code 0.1.13）验证 2 条真实任务轨迹（1 成功含失败子步骤 + 1 平台级失败），实测 `runId`/`attempt`/终态与 WAL 可见延迟 | 主控 + 探针实测 | 已完成：成功样本实时 WAL 延迟 **3～4 ms** 且抑制二次重复终态，失败样本解析准确；证据见 [w1-02-real-traces.md](docs/evidence/w1-02-real-traces.md)，`SPEC.md` 已锁定 | 已完成 |
| W1-03 | 实现最小只读探针（`packages/shared` + `apps/server/adapters/agent-watcher`），验证 `probe/snapshot/watch`、重复读取、重启、WAL 裁剪与断源恢复 | Codex 6.2（worktree）+ Grok 4.7 审查 | 已通过 Grok 4.7 / Fast 复审 **APPROVE**，27/27 测试通过，已合入 `main`（`ac44113`）并推送 | 已完成 |
| W1-04 | 实机验机（`H01`）：WOKYIS M5 扩展显示、原生分辨率/缩放、全屏网页、休眠唤醒 + 外接麦克风拾音 | 主控探测 + 项目负责人（实机） | 已探明 M5 为 `1280 × 720 @ 60Hz` (16:9) 并回写 `SPEC.md`；待外接麦克风接入及一次全屏/唤醒实拍补齐 `H01`（不阻塞 W2） | 部分完成（核心参数已锁定） |
| W1-05 | 选定并确认唯一手机推送通道：**飞书群自定义机器人 Webhook + 签名校验**，确认手机锁屏通知权限 | 项目负责人 | 已锁定接入方式（凭据 W4 通过 `request_secret` 存 macOS Keychain；无外部幂等键，`uncertain` 不自动重发） | 已完成 |

---

## 4. W2 任务拆解（并行 Worktree 开发）

| 编号 | 任务 | 负责模型 / 所有权 | 交付物 / 完成判据 | 状态 |
| --- | --- | --- | --- | --- |
| W2-01 | 锁定 W2 共享契约（`@ai-desk/shared` 响应/WS/健康/指标类型与 workspace globs） | 主控（Gemini 4 Neon） | `packages/shared` 与根配置类型检查通过并推送 `main` | 已完成 |
| W2-02 | 实现 `apps/server` 单进程核心服务（Fastify 回环 `127.0.0.1` + SQLite 4 表同事务写入与 `EventEmitter` 广播 + `agent-watcher` 接入 + 5 个 API/WS 端点 + 30 天保留窗口淘汰） | Codex 6.2（worktree · `apps/server/**`） | 15 项服务/事务/WS/安全测试全绿，通过 Grok 4.7 审查与复审 `APPROVE`（`1c50fa7`） | 已完成 |
| W2-03 | 实现 `packages/host-metrics` macOS 主机指标采集模块（CPU 2s 差值、内存 `total - available` + 总量、APFS `/System/Volumes/Data` 30s 磁盘采样及不可读降级 `null`） | OpenCode DeepSeek V4.1 Flash（worktree · `packages/host-metrics/**`） | 41 项单测与真机冒烟全绿，通过 Grok 4.7 审查与复审 `APPROVE`（`cecb930`） | 已完成 |
| W2-04 | 独立只读审查 W2 全部变更（事务/并发/脱敏/回环安全/5s 时延） | Grok 4.7 + Grok 4.7 Fast（只读） | 两路均无未关闭 P0/P1，双 `APPROVE` 签收 | 已完成 |
| W2-05 | 集成 `apps/server` 与 `packages/host-metrics`，端到端冒烟（含真实 `statev2.sqlite` 只读联调）并合入 `main` | 主控（Gemini 4 Neon） | 全仓 `typecheck` / `build` / **83/83 测试全绿**；真机联调 `GET /api/v1/desk` 与 `/api/v1/health` 均 200、`overall: healthy`、实时读到本机运行任务与 M4 主机指标、脱敏检查通过 | 已完成 |

---

## 5. W3 任务拆解（并行开发：UI + 静态托管）

| 编号 | 任务 | 负责模型 / 所有权 | 交付物 / 完成判据 | 状态 |
| --- | --- | --- | --- | --- |
| W3-01 | 搭建 `apps/ui`（React + Vite + Tailwind CSS + TS），实现 `/desk`（实机 `1280×720` 副屏、三态像素形象、WS 增量/断线冻结与退避重连、主机指标与趋势线）与 `/console`（时间线分页、分项健康、告警已读、测试通知确认入口）及状态单测 | Antigravity · Gemini 4 Neon（`apps/ui/**`） | 8 项前端状态/WS/冻结/地板分页单测全绿，Vite 生产构建通过，通过 Grok 4.7 审查与复审 `APPROVE`（`8cf7fc0`） | 已完成 |
| W3-02 | 为 `apps/server` 增加安全静态 UI 托管（托管 `apps/ui/dist`，`/` 跳转 `/desk`，`/desk` 与 `/console` SPA 回退，严防路径穿越，`/api/*` 保持 JSON 错误）与单测 | Codex 6.2（worktree · `apps/server/**`） | 19/19 服务端测试通过，一次通过 Grok 4.7 审查 `APPROVE`（`1dbd627`） | 已完成 |
| W3-03 | 独立只读审查 W3 变更（前端 WS 去重/断线保护/脱敏 + 服务端静态托管安全边界） | Grok 4.7 + Grok 4.7 Fast（只读） | 两路均无未关闭 P0/P1，双 `APPROVE` 签收 | 已完成 |
| W3-04 | 集成 `apps/ui` 与 `apps/server`，新增 T3 Code `Run AI Desk (Live)` 快捷脚本，全栈真机冒烟并合入 `main` | 主控（Gemini 4 Neon） | 全仓 `typecheck` / `build` / **95/95 测试全绿**；真机实测 `/` 302、`/desk` 200、`/console` 200、`/assets/*.js` 200、穿越拦截 404、`/api/v1/desk` 200 | 已完成 |

---

## 5.5 W4 任务拆解（并行 Worktree 开发：飞书推送 + 原生副屏壳 + launchd 部署）

| 编号 | 任务 | 负责模型 / 所有权 | 交付物 / 完成判据 | 状态 |
| --- | --- | --- | --- | --- |
| W4-01 | `apps/server` 飞书自定义机器人 HMAC-SHA256 签名投递、macOS Keychain（`security -i` stdin 安全写入）与 SQLite `outbox` 异步投递工作器（重启残留 `sending → uncertain` 绝不重发、鉴权暂停、`/api/v1/notify/test` 真实联调） | Codex 6.2（worktree · `apps/server/**`） | 30/30 服务端测试全绿；通过 Claude Opus 5.5 独立只读审查 `APPROVE` 并补修 5xx `uncertain`/连接前重试/Keychain 降级，已合入 `main` | 已完成 |
| W4-02 | `apps/desk-shell` 极简原生 macOS Swift `WKWebView` 副屏桌面壳（`AI Desk.app`：零第三方依赖、回环导航隔离、自动锁定 `Wokyis` 副屏与单屏防锁死安全阀、菜单栏控制、防休眠与断连自动恢复） | Codex 6.2（worktree · `apps/desk-shell/**`） | 49/49 Swift 逻辑校验 + 离屏 WebKit 验证 + ad-hoc 签名包构建全绿；通过 Claude Opus 5.5 独立只读审查 `APPROVE` 并补修 LaunchServices 参数与重复打开唤回，已合入 `main` | 已完成 |
| W4-03 | `deploy/` macOS `launchd` LaunchAgent 模板（`com.ai-desk.server` & `com.ai-desk.shell`）、安装/卸载/状态/脱敏自检脚本与回归测试 | OpenCode DeepSeek V4.1 Flash（worktree · `deploy/**`） | 28/28 部署与安全回归测试全绿 + Bash 3.2 语法校验通过；经 Codex 6.2 Astra 多轮只读审查闭环全部 P0/P1/P2，已合入 `main` | 已完成 |
| W4-04 | 集成验证（Node 106 + Swift 49 + Deploy 28 = 183 绿）、Keychain 录入飞书凭据、安装 `launchd` 与运行 `AI Desk.app`、变更点 1（项目/任务直显）与 `【完成】` 飞书表情冲突修复、执行实机验收并登记证据 | 主控 + 项目负责人（真机） | 6 条连续实时任务 `T3 - T0 = 388~613 ms`、`self-check` 11/11 PASS、脱敏证据见 [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) | 已完成 |

---

## 6. W1-01 本机研发真源勘验结论（2026-12-01 · Codex 6.2 只读）

- **唯一推荐进入 W1-02**：**T3 Code (Beta) 0.1.13**（主库 `~/.t3/userdata/statev2.sqlite` + WAL/SHM，严格 `mode=ro` + `query_only` 沙盒只读验证通过，12 次查询中位耗时约 `2.5 ms`、最大约 `3.9 ms`）。
- **候选对比与拒选理由**（三者均已安装且以 UID `501` 运行）：
  - **T3 Code (Beta) 0.1.13（选中）**：61 条运行投影全部可通过 `thread_id` 关联 `project_id`、`run_id` 与 `(run_id, attempt_ordinal)` 唯一索引；运行级状态已观测 `completed(44)` / `failed(11)` / `interrupted(5)` / `running(1)`，且 11 条最终 `completed` 运行包含失败 `command_execution`，可区分单步失败与任务终态；`orchestration_events`（`application_event_version=2`）具备自增 `sequence`、唯一 `event_id` 与 UTC ISO 8601 毫秒级 `completedAt`/`occurred_at`。
  - **Codex CLI 0.172.0（拒选）**：`threads` 21 条记录均未填 `project_id`，原生 `completed_at` 仅秒级精度，同一运行 `attempt` 与跨 JSONL 续读语义均未证实。
  - **Orca 1.4.279（拒选）**：未观测到运行级失败或中断；编排库 `coordinator_runs` / `tasks` / `dispatch_contexts` 为空，尚无证据串起稳定项目、运行、尝试与终态。
- **关键架构边界（已同步回写 `SPEC.md` 草案，待 W1-02 实测锁定）**：
  1. 存在未先进入 `running` 即直接 `failed` 的运行，以及 `interrupted` 态（须退出活动数但不触发完成/失败推送）。
  2. 同一尝试可出现多次后续终态更新（各自不同 `event_id`），通知去重必须同时按 `(source, projectId, runId, attempt, terminalState)` 约束。
  3. 源库存在序号缺口与裁剪水位，首次接入必须以同读事务投影 + 水位建基线；禁用 `immutable=1`，实时采用目录/WAL 监听触发单飞读取 + 定时兜底查询。
  4. `thread.title` 脱敏属性未证实，摘要默认使用 `project_id` 本地别名 + 短运行号 + 固定安全状态短句（仅白名单校验的 `failure.class`/`failure.code` 可细化短原因）。

---

## 5. V0.5 实机验收证据索引（`docs/evidence/`）

| 用例 | 名称 | 状态 | 实测 `T4 - T0` / 关键指标 | 证据位置 |
| --- | --- | --- | --- | --- |
| H01 | 硬件与阅读（M5 1280×720 全屏 + 麦克风） | 通过（麦克风延 V1.2） | 原生 `AI Desk.app` 1280×720 满屏通过（~87 MB RSS） | [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |
| R01 | 真源成功与失败识别 | 通过 | 实时 6 条成功 + W1-02 失败轨迹 + 单步失败不误报 | [w1-02-real-traces.md](docs/evidence/w1-02-real-traces.md) / [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |
| R02 | 多任务与断源未知保护 | 通过 | 优先级与断线/过期冻结计时通过审查与单测 | [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |
| R03 | 去重、日志轮转与崩溃恢复 | 通过 | 实机双写去重 + 停机 `【延迟通知】` 续读（469 ms） | [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |
| N01 | 手机端到端时延（≤ 5.0s） | 通过 | `T1 - T0 = 4~8 ms`，`T3 - T0 = 388~613 ms`，手机秒级可见 | [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |
| N02 | 通道故障、凭据失效与 `uncertain` 保护 | 通过 | 实机通道切换 `uncertain` 零重发 + 鉴权暂停/测试恢复 | [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |
| S01 | 回环监听、脱敏抽检与重启自拉起 | 通过 | `self-check` 11/11 PASS、`127.0.0.1:4170`、`launchd` 运行中 | [v0.5-live-acceptance.md](docs/evidence/v0.5-live-acceptance.md) |

---

## 6. 决策记录、后续迭代 Backlog 与模型升级日志

### V0.5 结项决策与后续阶段 Backlog
- **V0.5（W1～W4）已正式结项（2026-12-02）**：
  - 变更点 1（家庭工作室直显）：已将 `projection_projects.title` 与 `orchestration_v2_projection_threads.title` 清洗后直接展示在 `/desk`、`/console` 与飞书通知，同时保留 `workspace_root`/提示词/命令输出/Keychain 密钥隔离红线；
  - 实机发现并修复飞书 `[完成]` 表情短码渲染 `[undefined]` 问题，统一改为 `【完成】` / `【失败】` / `【延迟通知】` / `【测试】`。
- **V0.6 研发副屏增强包（已完成并上线 · 2026-12-02）**：
  - **[NEW-01] 任务模型图标透出**：`agent-watcher` / `store` / `/desk` / `/console` 贯通运行级 `modelProvider` 与 `modelId`（品牌按 `modelId` 优先，支持 `antigravity / claude-opus-5-5 -> Claude`），前端展示品牌 SVG 图标，飞书纯文本附带轻量 Emoji（`✨` / `🟠` / `🧠` / `⚡` / `🐋`）；
  - **[NEW-02a/b] 右侧可扩展多面板框架 + 模型用量与配额面板**：`/desk` 右侧支持 15s 自动轮播、锁定暂停、`←`/`→`/`L` 快捷键及 `AI Desk.app` 顶部菜单栏「右侧面板」控制；独立 Worker 线程 60s 低频只读采集 Codex 5h/7d 配额窗口与 `usage-scan-cache-v17.json` 本地用量，无官方余量源显式标「余量不可读」；预留 V1.0 `smart_home` 面板槽位。
- **V1.0 Phase A · Home Assistant 家居与 L0～L4 权限中枢（W5～W6 · 软件已完成并上线 · 2026-12-03）**：
  - `V1.0-W5-01`（主控端，`41b6c83`）：锁定 [SPEC.md](SPEC.md) §7～§8 与 [packages/shared/src/index.ts](packages/shared/src/index.ts) 家居与 L0～L4 权限契约。
  - `V1.0-W5-02`（Codex 6.2，`a2811e9`）：新增 `@ai-desk/ha-client`（L4 门锁/安防/燃气/阀门/电热硬拦截、私网/回环 URL + DNS 重绑定防护 + `redirect: "error"`、macOS Keychain `com.ai-desk.ha` `security -i` 写入、三阶段回读审计 `requestedAt`/`haAcceptedAt`/`confirmedAt` 与单向红外诚实 `accepted_unconfirmed`）及服务端 `GET /api/v1/home`、`POST /api/v1/home/action`、`WS home` 推送与 `home.action` SQLite 事务审计广播；经 **Grok 4.7** 独立审查无 P0，修复 P1（L4 英文词边界防误伤 `clock`/`theater`/`woven` + 中文去分隔符拦截）。
  - `V1.0-W6-01`（Gemini 4 Neon，`acb5434`）：正式启用 `/desk` 右侧第 3 面板 `smart_home`（「智能家居」）并新增 `/console`「智能家居中枢（L0～L2 受控面板）」；经 **Grok 4.7** 独立审查无 P0，修复 P1（空调 `[max(16,minTemp), min(30,maxTemp)]` 倒置禁用与 0.1℃ 向内取整）及 P2（畸形 2xx 不默认 `confirmed`、全局在途锁）。
  - `V1.0-W6-02`（Codex 6.2，`7f8c6d8`）：`AI Desk.app` 菜单栏「右侧面板」新增「锁定：智能家居」与 3 面板循环步进；经 **Grok 4.7** 独立审查无 P0，修复 P1（保持所有面板模式可预选一致）。
  - **硬件实机验收状态**：软件全量验证通过（`231/231` 项自动化测试 + 实机热重载 `self-check` 11/11 PASS，未接入 HA 时诚实展示「未配置」）；**真实 Home Assistant 与实体硬件联动验收（`H02`）待本机家居硬件部署后独立补测，不以模拟数据计入硬件验收**。接入指引见 [apps/server/adapters/ha-client/README.md](apps/server/adapters/ha-client/README.md)。
- **V1.1 语音交互、唤醒词与大模型对话中枢（已完成并上线 · 2026-12-03，优先于 HA 实体部署与摄像头 Phase B）**：
  - 实机音频勘验已确认：`UGREEN USB MIC-CM769`（默认输入，48kHz）+ `Mac mini扬声器`（默认输出）+ macOS `SFSpeechRecognizer(zh-CN)` 本地离线识别（`onDevice: true`）+ `AVSpeechSynthesizer` 中文语音（`Tingting`）。
  - `V1.1-01`（主控端，`a7d06dd`）：锁定 [SPEC.md](SPEC.md) §9、[packages/shared/src/index.ts](packages/shared/src/index.ts) 与 `self-check.sh` 语音契约。
  - `V1.1-02`（Gemini 4 Neon，`b1d9bdd`）：服务端 `com.ai-desk.voice-llm` Keychain CLI + OpenAI/DeepSeek 兼容多轮对话与白名单工具调用引擎（查研发/T3 Code/主机/模型用量/切面板/L1-L2 家居，L3/L4 硬禁止）+ 离线确定性降级 + `0600` 本地桥接令牌与 `/api/v1/voice/*` 路由；经 **Grok 4.6** 独立审查 `APPROVE` 并补齐语音家居审计失败 fail-closed 修复（服务端 51/51 通过）。
  - `V1.1-03`（Gemini 4 Neon，`a144379`）：原生壳 `AI Desk.app` 集成 `AVAudioEngine` + 强制本地离线 `SFSpeechRecognizer(zh-CN)` 45s 无缝滚转唤醒词（「你好小桌」等 + 一步直达）+ 快捷键（`⌘⇧Space` / `⌘⇧M`）+ `AVSpeechSynthesizer`（Tingting）防回声播报与菜单栏「语音助手」；经 **Grok 4.6** 两轮审查修复 P0（播报休眠唤醒恢复）与 P1（强制离线 ASR、静音立即取消、非 `ok` 不切面板、打断 350ms 尾音窗）后 `APPROVE`（137 项断言通过）。
  - `V1.1-04`（Gemini 4 Neon，`fd140c1`）：`/desk` 顶部实时语音胶囊、活跃态字幕条与 WS 面板联动 + `/console`「语音交互与大模型对话中枢」；经 **Grok 4.6** 独立审查无 P0，修复 P1（`clearVoiceHistory` 畸形 2xx 不假造成功）与聆听态权限校验（前端 19/19 通过）。
  - **V1.1 体验与记忆深度升级（2026-12-03 · 已合入并上线）**：
    - 契约锁定（主控端，`f6f48c7`）：扩展 [SPEC.md](SPEC.md) §9.4 与 [packages/shared/src/index.ts](packages/shared/src/index.ts)（Edge 音色枚举、SQLite 长期记忆记录/API 与工具白名单）。
    - `V1.1-05`（Gemini 4 Neon，`94a6606` + `4b37a8c`）：纯 TypeScript 移植 Microsoft Edge `Sec-MS-GEC v2` 预热长连接 `EdgeTtsService`（晓晓/云希神经语音 + 启动自动预缓存 3 句唤醒应答 MP3 至 `~/.ai-desk/tts-cache` `0600`）+ SQLite `voice_memories` / `voice_settings` 持久化（上限 100 条、敏感密钥/路径硬拦截）+ DeepSeek 4 个长期记忆/换声工具（`remember_memory` / `forget_memory` / `list_memories` / `set_voice_persona`）与每轮 System Prompt 自动注入 + 补全 `safe-data.ts` 12 项工具白名单；经 **Grok 4.6** 独立审查无 P0，修复 P1（`POST /api/v1/voice/memories` 响应字段 `memory` → `record` 对齐前端，服务端 57/57 通过）。
    - `V1.1-06`（Gemini 4 Neon，`a3fe848` + `cdab58f`）：`AI Desk.app` 补齐 `小周`/`小酌`/`小洲` 同音唤醒词、接入 Edge Neural MP3 播放（失败自动无感回落本地 `AVSpeechSynthesizer`）、启动预载 0ms 唤醒语音应答（「我在呢」/「嗯，请说」/「来啦」）与 250ms 防回声后重开干净识别会话、菜单栏音色切换；经 **Grok 4.6** 独立审查无 P0，修复 P1（纯唤醒空尾词 280ms 稳定窗保护一步直达、`localVoiceSelectionEpoch` 防止旧快照覆盖本地音色切换）与 P2（校验 `Content-Type: audio/` 与先赋 `audioPlayer` 后播放，Swift 199/199 通过）。
    - `V1.1-07`（Gemini 4 Neon，`2b52dc7`）：`/console` 新增晓晓/云希音色切换器与长期记忆可视化管理面板（新增/分类/删除/刷新 + 12 项工具中文徽章）；**Grok 4.6** 一次审查 **`APPROVE`**（0 P0 / 0 P1，前端 21/21 通过）。
  - **V1.1 闹钟/时间提醒与持久化代码签名（2026-12-03 · 反重力设计 → Codex 开发 → 反重力审查与实机验证）**：
    - 契约锁定（Antigravity，`d7f5c34`）：扩展 [SPEC.md](SPEC.md) §9.5～§9.6 与 [packages/shared/src/index.ts](packages/shared/src/index.ts)（闹钟/提醒 SQLite 状态机、10 次间隔循环、免唤醒应答与持久化代码签名规范）。
    - `V1.1-08`（Codex 6.2 Sol，`a6c9c4e`）：服务端 SQLite `voice_reminders` 表、1s 单飞调度器（默认 15s 间隔循环 10 次 + 第 10 次后留 15s 应答窗再自动 `expired`，停机超 10 分钟 `missed_offline` 防补响）、4 个 DeepSeek 工具（`set_reminder` / `list_reminders` / `cancel_reminder` / `ack_reminder`，工具白名单扩展至 16 项）+ 北京时间注入 + 离线中文解析 + 5 个回环路由与 WS 同步（服务端 67/67 通过）；经 Antigravity 审查补齐 `ack` / `ack-all` `reason` 透传与离线 `后天`/顺延次日解析。
    - `V1.1-09`（Codex 6.2 Sol，`4ba61f3`）：原生壳 `AI Desk.app` 1s 提醒轮询与同轮去重播报、250ms 防回声后自动免唤醒应答监听、菜单栏「停止响铃」与 `⌘⇧X`，以及持久化代码签名脚本 [setup-signing.sh](apps/desk-shell/setup-signing.sh) 与 [build.sh](apps/desk-shell/build.sh)（固定证书 SHA-1 指纹 Designated Requirement 消除 `cdhash` 变动）；经 **Antigravity（Gemini 4 Neon `xhigh`）** 独立只读审查修复 P0（精确短应答白名单 + 280ms 稳定窗，防止流式 `"你好"`/`"你好小"` 截断唤醒一步直达）、P1（`triggerTalkNow` 不在播报期间覆写状态、`stopSpeaking` 不误停未出声后台响铃）与 P2（多条响铃不饿死、纯唤醒 `reason: "wake_word"`、菜单标题截断、`-warnings-as-errors`，Swift 358/358 通过）。
    - `V1.1-10`（Codex 6.2 Sol，`6eacce0`）：`/desk` 顶部响铃脉冲横幅与下条提醒轻提示、`/console`「闹钟与时间提醒」管理面板与 `self-check.sh` 持久化签名检查；经 **Antigravity（Gemini 4 Neon `xhigh`）** 独立只读审查修复 P1（放宽入站 `isVoiceReminderSummary` 过约束、合并实时 `voice.ringingReminder` 防止缓存遮蔽并监听 `nextReminder` 变更）与 P2（写后触发 `onTurnComplete`、`self-check.sh` 先 `--verify --strict` 再判 `cdhash`，前端 24/24 + 部署 29/29 通过）。
  - **实机验证状态**：全仓 **560/560** 自动化校验通过；本机一次性签发并验证 `AI Desk Local Code Signer` 固定代码签名（两次重编译 Designated Requirement 完全一致且无 `cdhash`），`com.ai-desk.server` 与 `com.ai-desk.shell` 已热重载上线并完成实机 DeepSeek 设闹钟/响铃循环/应答停止联调。
- **审查流程决策（2026-12-03）**。后续审查与复审按 [AGENTS.md §7](AGENTS.md#7-已确认基线约定) 由 Codex 和 Antigravity 交叉只读完成。Grok 因额度用尽退出审查排班。
- **多模型协作规则修订（2026-12-04）**：取消 Astra / Astra Max 自动接管规则，无特殊需求 Codex 侧统一仅用 **Codex 6.2 Sol**（`codex / gpt-6.2-sol`）；Neon 达到配额上限后可用 **Claude Opus 5.5** / **Claude Sonnet 5.5**（`antigravity` 通道）替代；坚持 **Antigravity 与 Codex 不同厂家模型交替开发与检查**核心原则；Codex 负责的开发任务在配额耗尽期间暂停，待 Codex 恢复后继续。
- **延后 / 后续迭代 Backlog**：
  1. **Home Assistant 实体部署验收（`H02`）与 V1.0 Phase B（摄像头预览 + Windows WOL / L3 受控关机）**：按负责人要求顺延至语音交互闭环完成后再推进；
     - **H02-01 全屋 HA 状态**。按 [SPEC.md §8.2](SPEC.md#82-home-assistant-适配与三阶段回读审计appsserveradaptersha-client) 扩展全区域只读发现、按区域或设备语音查询及副屏在线设备列表。功能分支已在 Mac mini 部署，实测读到 11 个区域、100 个只读实体，37 个具有可展示的当前状态。语音接口与 TTS 生成了中文音频，`800×480`、`1280×720` 视口的分页均通过核对。首轮审查问题已修复，控制指令分流、失联提示和已知状态筛选已加回归验证。工作区 181 项测试、部署 29 项测试及本机自检 12 项均通过。实体控制验收仍按 `H02` 单独记录。
  2. **`/console` `uncertain` 人工核对归档按钮**：提供界面化一键“已核对”出口；
  3. **独立专项 · 飞书自建应用长连接（WebSocket）双向对话**：
     - 支持在飞书群/私聊直接回复任务通知续推对应 T3 Code 线程或下发查询指令（无需公网 IP，强制发送者 `open_id` 白名单与高风险二次确认）。
  4. **V1.3 · 个人备忘（Obsidian 指定目录写入与语音口述归档）**（原 V1.2 顺延至书桌视觉感知之后）。

### V1.2 书桌双模式视觉感知（已并入 AI Desk 下一阶段规划 · 2026-12-06）

> **目标硬件**：罗技 Brio 500 / Brio 505（USB-C 直插 Mac mini M4、90° 广角、旋转物理隐私盖）+ 侧前方 30°～45° 桌面支架；主力音频继续锁定 `UGREEN USB MIC-CM769`。  
> **详细设计与余量核查见**：[docs/ai-desk-v1.2/desk-vision-design.md](docs/ai-desk-v1.2/desk-vision-design.md)，契约规划基线见 [SPEC.md §10](SPEC.md#10-v12规划基线--书桌双模式视觉感知与罗技-brio-500505-契约)。  
> **整体迭代顺位**：`V0.5 研发感知副屏 ✅` → `V0.6 用量与多面板 ✅` → `V1.0 Phase A 家居中枢 ✅` → `V1.1 语音/闹钟/全屋只读/授权 ✅` → **`V1.2 书桌双模式视觉感知（软件全部三阶段开发与跨厂家终审已完成 · 分支 feat/v1.2-desk-vision · 生产未更新，待通知上线与硬件实机验收）`** → `V1.3 个人备忘（Obsidian） / 家用 RTSP 摄像头 / Windows L3 电源 / 飞书长连接双向对话`。
> **Git 分支隔离基线（2026-12-06）**：V1.2 之前基线已单独封存在 `release/v1.1-pre-vision`（`1a5fb92`，已推送远端）；V1.2 全量开发（Stage 1～3）独立推进于 `feat/v1.2-desk-vision`，`main` 及 Mac mini 本机线上服务与 `AI Desk.app` 均未触碰，待负责人通知更新后再合入与部署。

> **排班记录（2026-12-06，已被 2026-12-08 规则取代）**。V1.2 当时由 Grok 优先实现，Codex 与 Antigravity 承担独立审查和验收。下表保留对应阶段的分工与结果。

| 编号 | 任务 | 阶段主责 | 独立审查 / 验收模型 | 交付物与完成判据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `V1.2-00` | 硬件与机位实机勘验（0 元试机或 Brio 500/505 到货：侧前 30°～45° 双区视野、台灯暗光、UVC 60fps、确认 `UGREEN CM769` 不被抢麦） | 项目负责人 + 主控（Gemini 4 Neon） | — | 实机勘验记录落盘至 `docs/evidence/` 并锁定 `SPEC.md §10` | 待硬件实机勘验 |
| `V1.2-01` | 锁定 `SPEC.md §10` 与 `packages/shared` 视觉感知契约（双模式/校准/手势/统计/API/WS） | Antigravity（Neon） | Codex 6.2 Sol（只读） | 共享契约、`VISION_SETTINGS_BOUNDS`、`VISION_CUSTOM_SIGN_LIMITS` 与 `recordingId` 锁定、类型检查通过（`77561ac` / `87bf884` / `87bcb20`） | 已完成 ✅ |
| `V1.2-02` | `apps/desk-shell` Swift 原生视觉引擎（`VisionController` + `VisionLogic` + `NSCameraUsageDescription` + 动态抽帧 + 物理遮挡 `occluded` + 离线语音直达口令） | **Grok 4.7**（主体 + 两轮修复）+ 主控收口 | **Codex 6.2 Sol**（多轮跨厂家只读审查） | 纯视频轨不碰麦、`off` 断流灭灯、零原图落盘、782/782 Swift 校验 + 签名发布构建全绿 | 已完成 ✅ |
| `V1.2-03` | `apps/server` 视觉状态机（双模式 3 秒校准、久坐 ≥ 2min 离席清零、4 项语音工具、写作业静默研发播报、电脑在席飞书分流与脱敏日报）+ 纯逻辑单测 | **Grok 4.7**（主体 + 复审修复）+ 主控收口 | **Codex 6.2 Sol**（多轮跨厂家只读审查） | SQLite 3 表原子事务、L0 红线、严格鉴权分离、99/99 服务端测试全绿 | 已完成 ✅ |
| `V1.2-04` | `apps/ui` `/desk` 顶栏模式胶囊与无声护姿动画 + `/console` 双模式切换、3 秒校准向导、阈值与统计面板 | **Grok 4.7**（worktree · `apps/ui/**`）+ 主控对齐上下限 | **Antigravity（Neon）**（跨厂家审查）+ **Codex 6.2 Sol**（契约核验） | 42/42 前端单测（含 `VISION_SETTINGS_BOUNDS` 漂移护栏）与 Vite 生产构建全绿 | 已完成 ✅ |
| `V1.2-05` | 本地手势控制（✋停闹钟/播报、👌确认、☝️静音/暂停、✌️切面板/进度）与 21 点自定义有限手语短语词表（上限 15 条、2s 录制、余弦 ≥ 0.92）+ `self-check.sh` 扩展 | **Grok 4.7**（Swift/Server/UI 主体与修复）+ 主控（Neon）跨端收口 | **Codex 6.2 Sol**（多轮跨厂家只读审查，最终 **`APPROVE`** @ `ad7faf4`） | 全栈 **1,142 项测试全绿**（Swift **963/963** + `-warnings-as-errors` 签名构建、Server **104/104**、UI **46/46**、Deploy **29/29**）；0.7s/0.8s 驻留 + 2.0s/2.5s 冷却、连续姿态一致录制、`recordingId` 绑定、原子去重与严格 L0 边界全通过 | 已完成（Codex 终审 `APPROVE`）✅ |
| `V1.2-06` | 全栈集成、持久化签名回归与真机验收（`V01`～`V06`） | 主控（Neon）+ 项目负责人（真机） | 跨厂家最终复检 | 软件侧全仓测试与签名包已就绪；待负责人通知上线并结合罗技 Brio 500/505 完成真机 `V01`～`V06` 验收后写入 `docs/evidence/v1.2-desk-vision-acceptance.md` | 待硬件到货与通知更新 |
| `V1.2-09` | 双模式四档姿势提醒、离席语音、写作业分段休息 | Codex 6.2 Sol（原生与集成），Antigravity（界面），DeepSeek（服务端） | Codex 审查前后端，Antigravity 两轮只读核对原生状态机。复审提出的短暂丢帧、睡眠唤醒与在席上报问题已修复并加入回归检查 | [SPEC.md §11.4](SPEC.md#114-四档姿势离席和写作业休息v12-09)。308 项 Node 测试、1,174 项 Swift 检查、29 项部署测试及持久签名构建通过 | Mac mini 已上线 `97becfe` |

- 2026-12-08，随四档上线校准收尾与「打开感知模式」口令修复，保留 Mac mini 上已有的硬件时钟音频预录。上线自检 12/12 通过。用文本入口执行「打开感知模式」后，Brio 505 进入电脑模式检测。11:54 实测电脑模式约 3.2 秒完成校准，SQLite 保存新坐姿基准和座位区，随后连续上报在席与端正坐姿。麦克风实说和写作业全程提醒仍待实机验证。
- 同日上线校准复核补丁 `d0bccad`。自动化覆盖关闭后校准、旧版服务端进度重放、摄像头启动和中断，以及基准保存确认。1,186 项 Swift 检查、308 项 Node 测试和上线自检 12/12 通过。升级后已核对线上基准、座位区和保存时间与部署前一致。

### 模型升级日志（按 `AGENTS.md` 4.2 登记）
| 日期 | 任务编号 | 原模型 → 目标模型 | 失败次数 | 根因与结果 |
| --- | --- | --- | --- | --- |
| — | — | — | — | 暂无升级记录 |

### 下一轮开发安排

- 摄像头预览、Windows WOL 与受控关机按项目负责人指示暂停。
- Codex 6.2 Sol 负责设计、实现与集成，Antigravity 负责其独立只读审查。Antigravity 实现的改动由 Codex 6.2 Sol 审查。算法或边界清楚的独立问题交给 DeepSeek，其审查按 [AGENTS.md §7](AGENTS.md#7-已确认基线约定) 分派。

| 编号 | 范围 | 验收 | 当前状态 |
| --- | --- | --- | --- |
| MEM-01 | Obsidian 手写备忘、语音草稿、修订与保存 | 在指定目录生成 Markdown，返回文件名，重复提交只保存一次 | `da3c92c` 经 Grok 复验通过。已上线，待配置保存目录，真实 Obsidian 与麦克风待验收 |
| SCENE-01 | 工作与睡眠场景，控制台和语音触发 | 对已配置步骤逐项回读，离线或无权限时给出实际跳过原因 | `08530d2` 经 Grok 复审通过，12 项家居隔离测试通过。已上线，待配置设备动作和真实 HA 验收 |
| NOTIFY-01 | 飞书投递结果未知的通知人工核对 | 标为已核对后待办数减少，重启后仍生效，零重发 | `164d50b` 经 Grok 4.7 复审通过，25 项隔离测试及 51 条列表补位验证通过。已上线，管理员可查看待核对列表 |
| NOTIFY-02 | `outbox` `uncertain` 记录阻塞同一 `runId` 后续 `attempt` 终态通知（`store.ts:536-539` `WHERE NOT EXISTS` 契约修订与修复） | 锁定 `SPEC.md`（L120/L280）方案 A 口径；实现 `store.ts` 与 `notifier.test.mjs` 回归；全仓 `typecheck`/`build`/`test` 通过并经 **Codex 6.2 Sol** 异厂只读审查 | **已完成（Codex 3 轮复审 0 P0 + 项目负责人仲裁收口）✅**（2026-12-11：落地 `SPEC.md` 方案 A 与 `store.ts`/`notifier.test.mjs` 修复——`aa21b11` / `2bf0901` / `0496455` / `5446d56`，关闭保留期级联重开 P0、快照重同步/来源库替换游标/在途 `failed_retryable`/同 attempt 终态反转/`interrupted` 清理等边界；服务端 163/163 测试与全仓构建通过；Round 3 剩余 2 项极端 P1 经负责人按 `AGENTS.md §4.2` 仲裁豁免——`sending` 期间后续终态仅记历史遵从 `SPEC.md:120`，`agent-watcher` 非终态游标留待后续专项） |
| FEISHU-01 | 长连接查询及回复任务通知续接线程 | 正确绑定目标线程，越权或重复消息无副作用，真实群聊和私聊验证 | 只读查询及 `e2f58bb` 的去重保留期经 Grok 复审通过，11 项隔离测试通过。查询代码已上线，待配置飞书自建应用；真实 T3 续接仍待受控验证 |

- 集成候选 `514dcdf` 的代码通过 247 项 Node、520 项 Swift、29 项部署检查、类型检查和构建。应用按持久签名构建，签名要求与 Mac mini 上的上一版一致，原生配置自检通过。
- 2026-12-06，Mac mini 上线 `925dd2b`，健康与回环部署自检 12/12，已验证副屏及控制台资源、管理鉴权、场景配置状态、备忘状态与飞书通知列表。升级前后待核对通知均为 99 条。备忘目录、工作与睡眠场景、飞书自建应用尚未配置，真实设备、麦克风及飞书交互待验收。
- 默认天气城市已在 Mac mini 启动配置设为上海，以真实天气和现网文字问句核实。烟台未答的原因是腾讯城市搜索返回空集，显式使用山东、烟台可取得实况。`ada737c` 增加控制台默认城市设置、持久化和本地省市匹配。247 项 Node 测试通过，隔离服务对上海、烟台与成都进行了真实天气验证。上线前按 [AGENTS.md §7](AGENTS.md#7-已确认基线约定) 完成独立复核。

- **H02-02 副屏设备概览与角色语音（合入前验证通过）**。已确认采用设备归并、按问句展示详情、四类角色与方案 A 气泡，默认参数与接口见 SPEC §9.7。常规实现由 Codex 6.2 Sol 负责，Antigravity（Neon；达上限时 Claude Opus 5.5 / Sonnet 5.5）负责不同厂家独立审查与视口验收。
  - 真实 HA 只读核对了 11 个区域、100 个实体和 12 个登记组。8 台符合整机展示条件，3 台在线且缺少可判断工作状态的信号。服务端集成测试阶段，按名称提问返回该设备 34 个成员的详情，但直接追问「它还有哪些数据」未延续设备上下文，部分已约定的语音改参说法（如「把气泡停留改成 15 秒」）未命中。
  - **状态更新（2026-12-04）**：副屏界面与 Mac 播报端已集成至 `feat/desk-device-roles`（`880c92a`），全量构建与自动化测试通过（Swift 363 + Node 193 绿）；原 Astra Max 接管子任务因 Codex 配额耗尽（预计 18:17 恢复）已失败结束。按负责人最新指示取消 Astra Max 接管规则，Codex 开发与修复部分暂停等待恢复。
  - **跨厂家只读审查结论（Antigravity · Gemini 4 Neon，目标 `880c92a`，`Request Changes` · 0 P0 / 4 P1 / 5 P2）**：
    - **已通过项**：`apps/desk-shell/**` 当轮分角色播报与 3 音色（`macOS 中文` / `云希` / `晓晓`）及 363/363 Swift 校验；`/desk` 在 `800×480` 与 `1280×720` 下无遮挡/截断、首页仅展示在线整机不漏部件、35 行详情完整滚动至少一遍后自动还原、4 角色视觉区分、WS 断线保护与重载不复现过期状态、`/console` 1440×900 音色试听。
    - **首轮审查与集成发现的问题**：
      1. **服务端语音（2 项）**：追问「它还有哪些数据」延续上一轮设备上下文与家居角色；补齐「把气泡停留改成 15 秒」等已约定语音改参口令。
      2. **UI P1（4 项，合入前必改）**：
         - `P1-1`：气泡过期后调大 `bubbleSeconds` 会复活旧对话气泡（`DeskConversationBubble.tsx` / `desk-voice-presentation.ts`，过期时需清除或按 `turnId` 永久抑制）；
         - `P1-2`：重置内置形象后再选「已上传形象」保存，因保存前预请求 404 导致 `failedPath` 卡死仍显示内置机器人（`DeskRoleAvatar.tsx` / `ConsoleDeskPreferences.tsx`）；
         - `P1-3`：播报中途触发闹钟响铃会提前启动气泡倒计时导致仍在说话时气泡消失（`desk-voice-presentation.ts`，`!voice.ringingReminder` 仅应限制 `pending -> speaking`）；
         - `P1-4`：`/console` 试听音色 `<select>` 受 `FIELD` 中 `w-full` 覆盖撑宽至 `1036px` 导致工具栏折成 3 行（`ConsoleDeskPreferences.tsx`）。
      3. **UI P2（5 项，顺带打磨）**：上传 PNG/WebP 形象不应继承 `image-rendering: pixelated`（限定 `canvas.desk-role-avatar`）；`voiceToolLabel` 补齐 `set_desk_preferences` 与 `desk_scroll` 中文标签；`DeskSmartHomePanel` 隐藏切回时同步重置滚动相位；语音改参时不关闭当前详情面板；头像上传提示补齐 `512×512` 尺寸限制并修正禁用态光标。
  - Codex 6.2 Sol 已在 `2826e03` 和 `6e8a1de` 提交修复。集成验证通过 199 项 Node 测试和 363 项 Swift 检查。隔离服务接入真实 HA 做了 11 轮只读语音验证，包括 35 行设备详情、紧邻追问、时长与速度设置、按角色切换音色和暂停、继续、返回。
  - 目标提交 `6e8a1de` 的两路 Neon 复审因配额上限结束。Claude Opus 5.5 接续服务端与 HA 独立审查时触发 Antigravity 第三方额度上限，审查未完成。Claude Sonnet 5.5 接续副屏与控制台视口复审时也触发同一额度上限。两路审查均未出结论。
  - 项目负责人授权本次由 OpenCode · DeepSeek V4.1 Flash 接续服务端与 HA 的独立审查，以及副屏和控制台视口验收。两路以 `6e8a1de` 为审查目标。审查期间生产副屏运行原主干版本。
  - DeepSeek 副屏与 macOS 播报端审查通过（`6e8a1de`，0 P0 / 0 P1）。Neon 首轮 4 项 P1 和 5 项 P2 均已关闭。隔离 Chrome 核对 `800×480`、`1280×720` 和控制台 `1440×900`，验证了 35 行详情完成滚动、角色气泡、断线恢复和头像切换。补充观察为目录格式异常时副屏显示空目录，现有用例覆盖该行为。
  - DeepSeek 服务端与 HA 独立审查通过（`6e8a1de`，0 P0 / 0 P1 / 6 P2）。Codex Sol 在 `0e5d7ab` 补齐了改设置、暂停或继续滚动后的设备追问，以及本地家居概览和计数问法。复跑类型检查、构建和 199 项 Node 测试通过。其余观察为同区同名消歧、设备登记暂缺时的目录回退与高风险设备名称变体覆盖，作为后续改进记录。Mac 应用候选包通过签名验证，使用与已安装版本相同的指定要求。

- **V1.1-11 播报打断与响应提速**。缩短端侧语音停顿判定时间。播报支持本地停止、暂停和原位恢复。394 项 Swift 检查已通过，覆盖口令匹配、播放位置附近的回声过滤与端点参数。DeepSeek 首轮审查提出暂停期间新提醒可能漏播及回声过滤过宽，已加入暂停上限和提醒优先，并缩小回声比对范围。真实麦克风重叠录音、网络播报和系统音色暂停续播仍待实机验收。

- **V1.1-12 首次唤醒监听与应答**。线上旧流程实测三条云希短音频时长 1.872～2.136 秒，连同稳定窗及回声等待，重新收音前约有 2.402～2.666 秒。新流程保持监听，用本地「嗯」应答，首轮没听清时用「请重说」开启一次 6.5 秒重听窗口。回归覆盖完整唤醒词出现在连续缓冲中、短称呼边界、重听提示回声与副屏播报状态的发布和清除。播报控制使用带「小桌」前缀的完整口令。真实麦克风重叠说话和首次唤醒采集留待现场验收。

- **V1.1-13 语音家居控制可靠性（DSML 泄漏 · 控制确认 · 事实播报）**。**执行模型：OpenCode · DeepSeek V4.1 Flash（`deepseek/deepseek-flash`）**；DSML 泄漏修复于 **2026-12-04 23:13（CST）** 提交 `953bf78`，控制确认与事实播报修复于 **2026-12-04 23:41（CST）** 完成。
  - 根因：LLM 最后一轮请求不带 `tools`，DeepSeek 将 `<｜｜DSML｜｜ …>` 工具编码写入 `content`，被当作回答播报；泄漏文本进入 20 轮内存历史后持续自我强化。
  - 修复：所有轮次始终携带 `tools`；`content` 中的 DSML 解析回真实工具调用；回复、历史回灌与播报统一清洗标记。
  - P1 控制确认：climate 的 `turn_on` 按 HVAC 模式判定；`turn_on/turn_off` 按实体域路由服务（`climate.turn_on`）；未在 1.5s 回读窗内确认的动作登记为待确认，后续轮询命中即自动清除 `unconfirmed`（90s 过期兜底）。策略层允许空调 `turn_on/turn_off`。
  - P2 事实播报：存在 `control_smart_home` 时，最终回复由工具返回的 `outcome`/`device` 确定性生成；`accepted_unconfirmed` 只播报"已发送，设备状态尚未确认"，禁止模型推断空调模式。
  - 验证：类型检查与构建通过，Node 测试 **130/130** 通过（新增 climate 服务路由、慢回读自愈、模式禁推断与未确认播报用例）。
  - 验收补充（同日 23:44，DeepSeek V4.1 Flash）：控制前必须先由 `get_smart_home_status` 解析白名单 `entityId`；`entity_not_allowed` 工具结果附带重试提示，避免模型用设备分组 id 或别名猜测。Node 测试 **131/131** 通过。

- **H02-03 控制台唤醒词与设备授权**。将自定义唤醒词和 HA 控制白名单管理集成到 `/console`，契约见 SPEC §9.8。
  - DeepSeek 独立审查通过，控制台在桌面及两种窄视口中通过模拟添加、撤销和唤醒词保存。依据审查意见，旧授权被封禁时显示可撤销占位。202 项 Node 测试与 428 项 Swift 检查通过，包含以模拟 HA 验证立即撤销和旧条目保留。

- **V1.1-14 飞书降频与小桌语音可靠性**。按 12 月 5 日负责人指示由 Codex 6.2 Sol 实现，Grok 4.7 恢复独立只读审查。主任务结果汇总子任务数量并显示北京时间。语音修复转写修订后漏问、重复问题被拦截与退回待命无提示，长回复可先播首句，并规范常见多音词。真实麦克风和扬声器首音节验收单独记录。
  - 候选 `9e0e3b6` 通过类型检查、构建及 Node 214 项、Swift 430 项、部署 29 项检查。对最近 24 小时 T3 数据做只读回放，选出 43 个可通知主任务，其中 13 个带子任务汇总。离线系统音色合成测试取得完整的 PCM 缓冲，未通过扬声器播放。
  - Grok 4.7 首审提出两项 P1。待发和明确可安全重试的旧通知现可随有效终态更新，发送中、已受理和结果未知的通知记录会保留。通用句子的发音改写已移除，仅保留语义明确的独立重听提示。补测后 Node 221 项、Swift 430 项和部署 29 项通过。
  - Grok 4.7 对 `9e0e3b6..6e0930e` 的独立只读复审通过，两项 P1 均已关闭，无新 P0/P1。通知若已开始发送，后到终态继续记入本地历史。GitHub 分支只包含 V1.1-14 的改动。
  - 从 GitHub 主干构建的独立 PR 分支复跑类型检查、构建、Node 212 项、Swift 430 项及部署 29 项，全部通过。该分支不含 Mac mini 上此前单独维护的语音和家居修复。
  - Mac mini 反馈跟进：唤醒应答改为「我在，请说」，旧版缓存按应答文本起新文件。播报文本用同音字区分「重复」「重新」的 chóng 和「重要」「重量」的 zhòng，保留屏幕和历史原文。PR 分支复跑 Node 212 项和 Swift 432 项通过。
  - Grok 独立审核发现连续汉字可能跨词误读。已改成按词匹配，补测「尊重新用户」「侧重新闻」「体重新高」「严重启动失败」等重叠场景；单独「嗯」类播报改为「好的」。
  - **唤醒后指令开头吞字（2026-12-08）**。Codex 6.2 Sol 修复识别任务交接与唤醒应答时机，Antigravity Gemini 4 Neon 最终复审 `APPROVE`，五项 P1 均已关闭，无新增 P0 / P1。1,112 项 Swift 检查、签名构建和配置自检通过。候选版本待部署，实机验收需使用 UGREEN CM769 核对唤醒后直接连说和短停顿接话时的首字完整度，以及无有效时间戳时的退化表现。

- **H02-03 白名单语音确认与局域网地址恢复**。语音通过本机原生桥发起白名单加减，确认一台具体设备及一次性数字后才写入。局域网控制台通过指定 Wi-Fi 网口跟随地址变化并沿用 mDNS 证书。契约见 SPEC §7、§9.8。

- **H02-04 家居语音统计与设备检索**。区分整机、实体与控制白名单，在线状态取 HA 明确证据。支持品牌、型号、区域和自定义简称，两条打印机记录先澄清再追问。验收覆盖在线计数、可用与不可用名单、打印机在线、惠普简称、2606 墨粉，以及卡纸次数与当前卡纸状态。契约见 SPEC §9.9。
  - **2026-12-08 空调状态回归**。原话「查询当前所有空调的状态」「帮我查询卧室空调状态」走只读查询，全屋逐台播报，单台区分设定模式与实际工作动作。通过隔离候选服务连接真实 HA 验证全屋、卧室、实际除湿和客厅开关四条查询。测试环境验证待确认的开关追问只回读目标实体，并保留全屋采样时间。副屏通过 800×480、1280×720 及桌面视口核对。
  - Grok 4.7 复审确认「在做什么／详情」的实际动作播报问题已关闭。随复审补齐带语气词的只读兜底和详情温度去重，加入模型写入拦截与同字段读数冲突回归。
  - 现网复查确认 17:21 启动的 `3a6584f` 尚未包含此修复。「空调状态」「家里三台空调的状态分别是什么」已补入回归；基于 `3a6584f` 的隔离候选通过全量测试，并用真实 HA 核对逐台播报。
  - 2026-12-05，功能候选 `4bf9695` 通过类型检查、构建和 213 项 Node 测试。Mac mini 的集成候选 `ea3dfb8` 通过 222 项 Node 测试。
  - 隔离进程只读连接真实 HA。样本包含 14 条整机记录和 236 个实体，分别有 9 条和 158 个提供可用数据。同一名称下两条不同登记通过型号澄清，选中后可读取墨粉余量。累计卡纸次数与当前卡纸状态分别报告。隔离验证覆盖服务端文字记录，麦克风转写和扬声器播报待现场核实。
  - Grok 4.7 首审提出四项 P1。修复主要功能不可用时的整机计数、打印机类别查询、疑似凭据别名过滤和墨粉字段识别。候选名单在副屏完整显示，支持用序号选择第四条及之后的记录。

- **V1.1-15 唤醒误提交、应答音色与收音恢复**。唤醒称呼、同音短片段和应答回声撤销过时的转写候选。单独唤醒只应答一次，无有效输入后静默待命。收音中断时提交已识别正文，或在原唤醒窗口内恢复收音。应答音频使用当前设置的缓存音色，缓存不可用或播放解码失败时回退到本机合成。契约见 SPEC §9.1、§9.4。
  - 从 `6453b07` 移植 Grok 审查通过的 `3005d13` 和 `e8c0433`。沿用现网播报控制和 H02-04 家居行为，H02-05 与 H02-06 留待各自审查。
  - 隔离候选通过类型检查、前后端构建、222 项 Node 测试、496 项 Swift 检查及 29 项部署测试。原生应用通过持久化代码签名验证及配置自检。两份 LaunchAgent 在临时目录渲染并通过 plist 校验，离线发布自检 9 项通过。
  - 待实机验证三种唤醒音色、冷缓存和断网、应答期间继续说话、USB 音频切换及解码中断。候选尚未部署。

---

### 局域网控制台 UI 升级（森屿纸墨 · 首页看板 + 2 级菜单 + 双界面风格切换 · 2026-12-11）

> 分支：`feat/ui-lan-console-workspace`（基于 `main` / `4eff4b5`）；方案：单皮肤「森屿纸墨」（与既有 12 个控制台子组件原生同色系）+ 双界面风格自由切换（`workspace` 新版首页看板 & 2 级菜单 ⇄ `classic` 原单页长流版）+ `/console#/...` Hash 子路由零放宽局域网安全白名单。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `LAN-UI-00` | Wave 0 | 锁定前端路由/布局模式/受控解耦契约（`apps/ui/src/lib/console-types.ts`）并建立任务跟踪 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅（`4f16311`） |
| `LAN-UI-01` | Wave 1 | 实现「森屿纸墨」新版框架 `WorkspaceShell`（可折叠 2 级侧栏、移动端抽屉、顶栏面包屑与双模式切换）及首页看板 `ConsoleDashboardView` | Antigravity · Gemini 4 Neon（Cloud） | 已完成 ✅（`a8edf75`） |
| `LAN-UI-02` | Wave 1 | 实现 `console-navigation.ts`（菜单树/Hash 路由/徽标/持久化）、无损抽出 `ClassicConsoleView`、为语音/视觉/家居 3 组件加受控 `sectionMode` / `showAllowlist` | OpenCode · Qwen4-35B-A3B Strata LAN（Local `max=1`） | 已完成 ✅（`5ce0eab` / `c722e25`） |
| `LAN-UI-03` | Wave 2 | 组装 5 大域 15 个二级功能页（+ 1 首页看板）、整合 `ConsolePage.tsx` 双模式共享实时流容器并补齐前端单测（`console-workspace.test.mjs`） | OpenCode · Qwen4-35B-A3B Strata LAN（Local 串行接续） | 已完成 ✅（`323e699`） |
| `LAN-UI-04` | Wave 2 | 核验 `lan-gateway.ts` / `ui-static.ts` 在 Hash 子路由下的安全边界无退化并补齐服务端回归测试 | Codex 6.2 Sol（Cloud） | 已完成 ✅（`f67f4eb`，Server 166/166 绿） |
| `LAN-UI-05` | Wave 3 | 异厂只读终审新版框架、首页看板与 `ConsolePage` 状态流/安全边界（Codex R1/R2/R3 累计 0 P0，全部 9 项 P1 与 10 项 P2 均已代码修复并补齐并发回归单测） | Codex 6.2 Sol（只读） | R1～R3 缺陷全量修复 ✅ |
| `LAN-UI-06` | Wave 3 | 异厂只读审查 Local Worker 产出（发现并闭环 4 项 P1 + 1 项 P2：本机令牌输入框/核心服务与 T3 进程卡、事件倒序切片、白名单安全文案、模型配额与时间线徽章、记忆页精简标题） | Antigravity · Gemini 4 Neon | 已完成 ✅ |
| `LAN-UI-07` | Wave 4 | 集成线上最新生产基线 `4924cef`（用户名/密码 30 天持久登录、凭据管理面板、视觉提醒档位与和风天气等），全仓 `typecheck` / `build` / 6 工作区全量测试（UI 78/78 + Server 208/208 + Deploy 29/29 + Adapters/Host-metrics 全绿），合入并部署至 Mac mini 生产服务 | 主控 + Qwen4-35B + Codex 6.2 Sol | 合入并上线 ✅（PR #8 · `2c0f7df`） |

---

### 麦克风选择与防抢占锁定（`VOICE-MIC` · `desk-shell` + `/console` · 已排期待启动 · 2026-12-11）

> 目标：解决外接摄像头（如 Brio 505）插拔、休眠唤醒或重启时抢占 macOS 系统默认输入麦的问题；通过 CoreAudio 应用级设备绑定（按稳定 `DeviceUID`）实现 AI Desk 独立锁麦、不干扰其他应用系统默认麦，支持在 `/console`（「语音与小桌 → 对话与音色」及经典版/视觉自检页）实时选择与切换，目标麦离线时诚实回退并显式标记，重新上线后自动恢复。预计并行总耗时：约 1.2～1.5 小时。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 预计耗时 | 状态 |
| --- | --- | --- | --- | --- | --- |
| `MIC-00` | Wave 0 | 锁定 `SPEC.md` 契约与 `@ai-desk/shared` 类型（`VoiceInputDeviceInfo`、`preferredInputDeviceUid`、`inputDeviceStatus`、脱敏白名单与离线回退状态机） | Antigravity · Gemini 4 Neon（主控） | ~10 min | 已排期（待启动） |
| `MIC-01` | Wave 1 | `apps/desk-shell`（Swift / CoreAudio）：枚举全部输入设备、通过 `kAudioOutputUnitProperty_CurrentDevice` 按稳定 UID 绑定目标麦、监听热插拔与唤醒防抢占自动恢复、离线诚实回退并补齐 Swift 单测 | Codex 6.2 Sol（Cloud，独立 worktree，与 `MIC-02` 并行） | ~25 min | 已排期（待启动） |
| `MIC-02` | Wave 1 | `apps/server`：扩展 `voice-engine.ts` / `store.ts` 持久化 `preferredInputDeviceUid`、校验设备列表与配置写入接口（同源/鉴权/限流/脱敏）、下发实时快照与配置同步，补齐 Node 单测 | OpenCode · Qwen4-35B-A3B Strata LAN（Local `max=1`，独立 worktree） | ~20 min | 已排期（待启动） |
| `MIC-03` | Wave 2 | `apps/ui`：扩展 `api.ts` 响应校验，在 `ConsoleVoiceSection.tsx`（及经典版与视觉自检页）落地麦克风下拉选择、锁定/离线回退状态徽标与错误反馈，补齐前端单测 | OpenCode · Qwen4-35B-A3B Strata LAN（Local 串行接续） | ~20 min | 已排期（待启动） |
| `MIC-04` | Wave 3 | 异厂交叉只读审查：Antigravity 审查 Swift CoreAudio 绑定/竞态与 Server/UI 产出及视口验收；Codex 6.2 Sol 复审 LAN 权限/脱敏/状态机安全边界 | Antigravity ⇄ Codex 6.2 Sol（只读并行双路） | ~15 min | 已排期（待启动） |
| `MIC-05` | Wave 4 | 修复 P0/P1、全仓 `typecheck` / `build` / Node & Swift 测试、保留持久化代码签名打包 `AI Desk.app`、合入上线并实机验证锁麦与防抢占恢复 | 主控 + Codex 6.2 Sol | ~15 min | 已排期（待启动） |

---

### 平板无线终端（`V1.3 · PAD` · iPad Safari/Chrome & Android Pad Chrome · 已完成并部署 · 2026-12-12）

> 详细设计：[docs/ai-desk-v1.3/pad-terminal-design.md](docs/ai-desk-v1.3/pad-terminal-design.md) · 契约：[SPEC.md §12](SPEC.md#12-v13平板无线终端-pad-satellite-terminal-契约)。目标：打通平板作为摄像头/麦克风/扬声器无线 I/O 终端，支持孩子书桌正视写作业护姿终端与全屋移动语音控家居两大场景，Mac mini M4 统一执行内存级 Apple Vision/Speech 推理与状态调度。
> 模型升级记录（按 `AGENTS.md` §4.2）：`PAD-03` 原派发 `OpenCode · Qwen4-35B-A3B (Strata LAN)` 触发 300s 引擎超时无响应，熔断释放本地槽位后升级由 `Antigravity · Gemini 4 Neon` 直接接管实现并补全前端回归测试。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `PAD-00` | Wave 0 | 锁定设计文档、`SPEC.md`、`TASKS.md` 与 `packages/shared` 终端契约类型 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅（`393b27f`） |
| `PAD-01` | Wave 1 | 本地两级 Root CA + 叶证书签发、`GET /api/v1/lan/ca.crt` 与 LAN 网关安全放行 | Codex 6.2 Sol（Cloud，独立 worktree） | 已完成 ✅（`f10f6f7`） |
| `PAD-02` | Wave 1 | 服务端 Pad 租约状态机（原子回滚 + 会话归属隔离 + `clientSeq` 防乱序）、`(source, mode)` 校准迁移、`/api/v1/pad/*` 路由与回环 `native-bridge` WS | Codex 6.2 Sol + 主控收口 | 已完成 ✅（Server 216/216 绿） |
| `PAD-03` | Wave 1 | `apps/ui` 跨浏览器 16kHz PCM16 WAV 录音器（Web Audio + VAD 自动断句 + 代次防竞态）、Pad 抽帧器（`video.play()` 前登记轨）、`PadSpeechPlayer`（iPadOS `interrupted` 恢复 + 播前复核）与回归单测 | OpenCode Qwen4-35B 超时 → 升级 Antigravity 接管 | 已完成 ✅（UI 15/15 Pad 单测绿） |
| `PAD-04` | Wave 2 | `apps/desk-shell`（Swift 6）：`PadNativeBridge`（内存 PCM `SFSpeechRecognizer` + 远程 JPEG `VisionFrameAnalyzer`）、`activeSensorSource` 互斥灭灯与 `pad_speech` 路由隔离 | Codex 6.2 Sol（Cloud，独立 worktree） | 已完成 ✅（`82c30aa`，Swift 1,300/1,300 绿） |
| `PAD-05` | Wave 2 | `apps/ui`：`/pad` 全屏终端页（一键激活音视频/WakeLock、写作业专注护姿与校准视图、全屋语音+90s 家居回执）及 `/console` Root CA 下载/信任指引与输入源切换 | Antigravity · Gemini 4 Neon（Cloud UI） | 已完成 ✅ |
| `PAD-06` | Wave 3 | 多分支集成、全仓 `typecheck` / `build` / Node + UI + Swift 6 全量测试 | 主控 | 已完成 ✅ |
| `PAD-07` | Wave 3 | 异厂交叉只读终审（Codex 6.2 Sol R1/R2/R3 ⇄ Antigravity）：闭环全部 P0/P1/P2（麦/摄像头异步代次守卫、租约原子回滚与会话归属隔离、单调 `clientSeq`、解码后过期校验、92s 回执总超时与单次请求超时、断线冻结与校准来源区分） | Codex 6.2 Sol ⇄ Antigravity | 已完成 ✅ |
| `PAD-08` | Wave 4 | 升级本机两级 Root CA + 叶证书、签名打包 `AI Desk.app`、合入主干、重启本机服务与健康自检，交付双平板真机验收（`P01～P06`） | 主控 | 已完成 ✅（待双平板真机走 `P01～P06`） |

---

### 多终端独立隔离架构（`V1.4 · MULTI-TERMINAL` · 主机 + 最多 N=3 台手机/Pad 并行 · 2026-12-12）

> 详细设计：[docs/ai-desk-v1.4/multi-terminal-isolation-design.md](docs/ai-desk-v1.4/multi-terminal-isolation-design.md) · 契约：[SPEC.md §13](SPEC.md#13-v14多终端独立并行与完全隔离架构契约)。目标：彻底废止单租约抢占主机摄像头机制，实现 Mac mini 主机与最多 `N = 3`（可配）台手机/Pad 浏览器终端完全独立并行（收音/摄像头/坐姿/校准/播报按 `terminalId` 严格隔离，满额 `409` 拒绝并提醒，断线挂起 `2 分钟` 自动回收，沿用 `/pad` 自适应手机与平板，记忆/备忘全端共享、闹钟主机兜底双端响铃）。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `MT-00` | Wave 0 | 落盘 V1.4 设计文档、锁定 `SPEC.md` §13、`TASKS.md` 与 `packages/shared` 多终端契约类型 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅ |
| `MT-01` | Wave 1 | `apps/server` 核心重构：`TerminalSessionRegistry`（`N=3` 配额/满额 409/`120s` 回收）、SQLite `terminal_id` 迁移、`VisionEnginePool`、`VoiceEngine` 按来源隔离与闹钟双端联动、定向 WS | Codex 6.2 Sol（Cloud，独立 worktree） | 已完成 ✅（219/219 单测，Antigravity 异厂审查 0 P0/0 P1） |
| `MT-02` | Wave 1 | `apps/ui/src/lib` & 单测：多终端 API 客户端、稳定 `terminalId`、仅语音模式与 409 满额解析 | OpenCode · Qwen4-35B-A3B Strata LAN → Antigravity 收口（Local 触达轮次上限后移交） | 已完成 ✅ |
| `MT-03` | Wave 2 | `apps/desk-shell`（Swift 6）：移除 `usesPadSensor` 停本机逻辑、拆分本机与 `RemoteTerminalVisionPool`、FIFO ASR 队列与 Swift 单测 | Codex 6.2 Sol（Cloud，独立 worktree） | 已完成 ✅（1,381/1,381 Swift 检查，Antigravity 异厂审查 0 P0/0 P1） |
| `MT-04` | Wave 2 | `apps/ui`：`/pad` 手机竖屏+平板自适应与纯语音/护姿独立模式、`/console` 多终端标签栏与强制断开、视口验收 | Antigravity · Gemini 4 Neon（Cloud UI，与 `MT-03` 并行） | 已完成 ✅（100/100 UI 单测） |
| `MT-05` | Wave 3 | 集成合并 + 异厂交叉只读终审（Antigravity ⇄ Codex 6.2 Sol）并闭环 P0/P1 | Antigravity ⇄ Codex 6.2 Sol | 已完成 ✅（三轮异厂复审 0 P0 收口，P1/P2 全数修复） |
| `MT-06` | Wave 4 | 全仓门禁、持久化代码签名打包 `AI Desk.app`、PR 合入、生产部署与自检 | 主控 | 已完成 ✅（PR #11 · `c5e3f25`） |

---

### Antigravity CLI 分组配额采集与副屏大字轮播（`QUOTA-AGY` · 2026-12-12）

> 契约：[SPEC.md §14](SPEC.md#14-antigravity-cli-分组配额采集与副屏大字轮播契约quota-agy)。目标：通过本机 Antigravity CLI 零 Token 定时采集 Gemini / Claude & GPT 分组额度并严格脱敏入流；在 `/console` 分组展示（与 Codex 一致），在 `/desk` 副屏右侧面板以大字轮播展示 `Codex` → `Antigravity · Gemini` → `Antigravity · Claude & GPT`。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `QUOTA-00` | Wave 0 | 锁定 `SPEC.md` §14、`TASKS.md` 与 `packages/shared` 分组窗口类型契约 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅（`3969d9f`） |
| `QUOTA-01` | Wave 1 | `apps/server`：新增 `antigravity-quota.ts` CLI 低频单飞探针与严格解析器，接入 `model-usage.ts` 异步合并与 `safe-data.ts` 白名单脱敏，补齐单测 | Codex 6.2 Sol 遇容量上限 → Antigravity · Gemini 4 Neon 接管（独立 worktree） | 已完成 ✅（`bcf2940`） |
| `QUOTA-02` | Wave 1 | `apps/ui/src/lib`：新增纯函数 `quota-groups.ts`（分组归类、副屏轮播切片）与 `format.ts` 未触发窗口文案及单测 `quota-groups.test.mjs` | OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K（Local `max=1`，独立 worktree） | 已完成 ✅（`ddd269c`） |
| `QUOTA-03` | Wave 2 | `apps/ui` 控制台三视图（`DevPages.tsx` / `ClassicConsoleView.tsx` / `ConsoleDashboardView.tsx`）接入分组展示 | OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K（Local 串行接续，独立 worktree） | 已完成 ✅（`3ca6822`） |
| `QUOTA-04` | Wave 2 | `apps/ui` 副屏 `RightPanelDeck.tsx` 改造大字轮播（`Codex` / `Antigravity · Gemini` / `Antigravity · Claude & GPT`）与单测回归 | Antigravity · Gemini 4 Neon（Cloud UI，独立 worktree） | 已完成 ✅（`5619381`） |
| `QUOTA-05` | Wave 3 | 独立只读审查（Codex 6.2 Sol 遇容量上限，由 Antigravity 审查 Local 产出 + Claude Opus 5.5 独立只读全量终审：0 P0、4 P1 与核心 P2 全量修复并补齐回归单测） | Antigravity · Claude Opus 5.5（只读） | 已完成 ✅（0 P0，4/4 P1 闭环） |
| `QUOTA-06` | Wave 4 | 全仓门禁（typecheck / build / test）、本机实测 `agy` 在线入流、PR 合入、服务热重启与 ROI 复盘 | 主控 | 已完成 ✅ |

---

### V1.5 · Gemini Live 全双工实时多模态网关（`LIVE` · 两阶段演进 · 2026-12-19 线协议已实测锁定）

> 详细设计：[docs/ai-desk-v1.5/gemini-live-design.md](docs/ai-desk-v1.5/gemini-live-design.md) · 契约：[SPEC.md §15](SPEC.md#15-v15--gemini-live-全双工实时多模态网关契约phase-1-线协议已锁定) · Step 0 探针证据：[docs/evidence/v1.5-live-probe.md](docs/evidence/v1.5-live-probe.md)。  
> 实施路线（利用 Google 每月赠送 Gemini API 额度）：**Step 0 模型枚举与 `BidiGenerateContent` WSS 线协议探针（已通过 ✅，锁定默认 `models/gemini-4-live`）→ Phase 1（统一 `GeminiLiveGateway` 服务端 WSS 代理 + `/pad` 移动全双工语音/看题伴学 + `/console` 桌面单窗看屏排障副驾驶，Swift 零改动）→ Phase 2（待 `P0-AEC` Apple `VoiceProcessingIO` 实测与 `VOICE-MIC` 就绪后，扩展 Mac mini 原生 Swift `URLSessionWebSocketTask` 零依赖桌面双轨语音）**。  
> 安全与额度铁律：Gemini API Key 仅存 macOS Keychain（`com.ai-desk.gemini-live`）经 `x-goog-api-key` 头出站；客户端 WS 断开即刻关闭上游 WSS 零假死漏耗；服务端原位拦截 `toolCall`/`toolCallCancellation` 复用 `VoiceEngine` L0～L2 白名单与脱敏防线；静默 60s / 单次 10min / 日 Token 与美元上限 / 并发上限 1 硬熔断；日常护姿保持 100% Apple `Vision` 本地零上传，云端视频帧严格显式 Opt-in。

#### Phase 1（`LIVE-00` ～ `LIVE-08` · 统一 WSS 代理底座 + `/pad` + `/console` 看屏，Swift 零改动）

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `LIVE-00` | Wave 0 | 完成 Gemini Live 设计文档 [gemini-live-design.md](docs/ai-desk-v1.5/gemini-live-design.md)、[SPEC.md §15](SPEC.md#15-v15--gemini-live-全双工实时多模态网关契约phase-1-线协议已锁定) 与本排期；补齐 `@ai-desk/shared` 共享类型 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅（`3d63e4e`、`8ff9bc0`） |
| `LIVE-01` | Step 0 探针 | 录入 Gemini API Key 至 `com.ai-desk.gemini-live` Keychain，实机执行 `P0-MODEL`（枚举账号可用 `bidiGenerateContent` 模型）、`P0-WIRE`（`setupComplete` / `toolCall` / `usageMetadata` / 24kHz PCM 音频与中文字幕）、`P0-PAD`（随 Phase 1 `/pad` 真机验收），落盘 [v1.5-live-probe.md](docs/evidence/v1.5-live-probe.md) 并锁定 `SPEC.md §15` | 主控 + 项目负责人（Key 与真机） | `P0-MODEL` + `P0-WIRE` 已通过 ✅（`b32f05f`，锁定 `models/gemini-4-live`，首音频 `538ms`） |
| `LIVE-02` | Wave 1 | `apps/server` 凭据与账本切片：`live-keychain.ts`、`live-keychain-cli.ts`（`security -i` stdin + 纯 Node raw-mode 无回显）与单测 | DeepSeek Flash（模式 B 首发）+ Qwen4-35B-A3B 128K（模式 A 校验对齐修复 `1f60623`） | 已完成 ✅（`653d5ab`、`1f60623`、`acc45e0`） |
| `LIVE-03` | Wave 1 | `apps/server` 核心网关：`gemini-live-gateway.ts`（`BidiGenerateContent` 出站 WSS 代理、原位 `toolCall`/`toolCallCancellation` 接 `VoiceEngine`、`contextWindowCompression`、`usageMetadata` 实时记账、并发/静默/时长/日额度熔断、`/api/v1/live/*` 与 `WS /api/v1/live/ws`、`lan-gateway.ts` `256 KiB` 帧放行）+ SQLite 3 表迁移 + Mock WSS 全套单测 | Codex 6.2 Sol（Cloud，独立 worktree） | 已完成 ✅（`3c831ff`、`e15c8b4` 实机 `models/gemini-4-live` 端到端冒烟通过） |
| `LIVE-04` | Wave 2 | `apps/ui/src/lib`：新增 `gemini-live-client.ts` 与 `AudioWorklet` PCM 处理器（16kHz 连续重采样 50ms 分帧 / 24kHz 播放 / `interrupted` 毫秒清缓冲 / `AbortSignal` 止损 / 1fps JPEG 抽帧与静止降频 / `visibilitychange` 止损断连）+ `live-api.ts` 客户端与单测 | DeepSeek Flash（首发）+ 主控收口 | 已完成 ✅（`d5d63bc`、`cf74979`、`acc45e0`） |
| `LIVE-05` | Wave 2 | `apps/ui` 核心视觉与交互：`/pad` 全双工语音与 `homework_tutor` 1fps 看题（含服务端原子 `ifNotPaused`/`expectedPauseVersion` 本地护姿暂停/恢复协同）、`/console` 单窗看屏排障副驾驶与 `displaySurface === "window"` 强校验、`/desk` 5 英寸副屏醒目红色「LIVE 中」状态胶囊 | Antigravity · Gemini 4 Neon（Cloud UI） | 已完成 ✅（`9258099`、`cf74979`、`41691d9`、`6d0515a`） |
| `LIVE-06` | Wave 2 | `apps/ui` 控制台管理页：`ConsoleLiveSection.tsx`（开关、模型/音色、日 Token/费用上限、活跃会话强制挂断与每日额度账本明细）+ 单一 `useDeskStream` 状态源与前端单测 | DeepSeek Flash（首发）+ 主控收口 | 已完成 ✅（`65f05fe`、`03521f6`、`e2e330c`、`671a6a9`） |
| `LIVE-07` | Wave 3 | 全分支集成 + 异厂交叉只读终审（Codex 6.2 Sol 审全量网关/前端/安全/并发竞态并完成多轮闭环复审，全仓 6 workspace 门禁通过） | Codex 6.2 Sol（只读复审）⇄ Antigravity / Qwen4 128K | **APPROVE 已签收 ✅**（最终签收提交 `671a6a9`，0 P0 / 0 P1 / 0 P2） |
| `LIVE-08` | Wave 4 | `self-check.sh` 扩展 Keychain/健康白名单/脱敏检查、PR 合入、Mac mini 热部署与实机 `L01～L07` 验收留证（`docs/evidence/v1.5-live-acceptance.md`） | 主控 + 项目负责人（真机） | 已完成生产热部署 ✅（`5e68e98`，`self-check` 13/13 PASS，已通过 `models/gemini-4-live` 真机通话） |

#### Phase 2（`LIVE-09` ～ `LIVE-12` · 原生 Swift 桌面双轨全双工语音 · 已签收待实机 `L08`）

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `LIVE-09` | Phase 2-W0 | 实测 `P0-AEC`（`UGREEN CM769` + `Mac mini 扬声器` 开启 Apple `VoiceProcessingIO` 初始化顺序与声道行为），锁定桌面双轨策略并修订 `SPEC.md §15.5` | 主控 | 已完成 ✅（`c1d8825`，锁定先连 `player->mixer` 再开 `VoiceProcessingIO` + `format: nil` 动态混音降采样与标准引擎回退） |
| `LIVE-10` | Phase 2-W1 | `apps/desk-shell`（Swift 6）：新增零第三方依赖 `GeminiLiveLogic.swift` + `GeminiLiveAudioClient.swift`（`URLSessionWebSocketTask` + `AVAudioEngine` VoiceProcessingIO 16kHz/24kHz PCM + 打断清缓冲）、口令/`⌘⇧L`/菜单栏与 `VoiceController` 麦权交接（退出 250ms 恢复）+ `VoiceEngine` 误路由防护 + `end_live_session` 确定性语音挂断工具 + Swift 单测 | Codex 6.2 Sol（Cloud，独立 worktree）+ 主控收口 | 已完成 ✅（`811649e`、`27e8204`，Swift 6 1,697 项检查通过） |
| `LIVE-11` | Phase 2-W1 | `apps/ui`：`/desk` 主机 Live 角色流式字幕、并发工具徽章（不透明 `callId`）、轮次号隔离（`turnSeq`）与今日赠送额度胶囊及单元测试 | Antigravity · Gemini 4 Neon（Cloud UI） | 已完成 ✅（`e9d02c9`、`89ce5ac`、`98fb8a0`，UI 148/148 通过） |
| `LIVE-12` | Phase 2-W2 | 异厂交叉只读终审（Codex 6.2 Sol R1～R9 闭环签收 `APPROVE`）、持久化代码签名打包发布与实机 `L08` 验收 | Codex 6.2 Sol（只读复审）⇄ Antigravity + 项目负责人 | **APPROVE 已签收 ✅**（最终签收提交 `356362f`，0 P0 / 0 P1 / 0 P2；已完成持久化签名打包与 Mac mini 热部署，待真机 `L08` 体验） |

---

### V1.5 增强 · 定时任务双分类：提醒类与智能设备定时执行（`SCHED-ACTION` · 2026-12-20）

> 契约：[SPEC.md §16](SPEC.md#16-定时任务扩展提醒类与智能设备执行类sched-action)。目标：将定时提醒扩展为「提醒/闹钟」与「智能设备定时执行（L1 灯光 / L2 空调与窗帘 / `work`·`sleep` 场景）」两类任务，打通离线小桌、Gemini Live 与 `/console#/voice/reminders`，严格禁止 L3/L4、创建与执行双重校验、仅回读 `confirmed` 写为 `executed`、5 分钟离线宽限不补执行、重启中断不重试。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `SCHED-00` | Wave 0 | 锁定 [SPEC.md §16](SPEC.md#16-定时任务扩展提醒类与智能设备执行类sched-action)、`@ai-desk/shared` `VoiceReminderAction` 类型与 Swift `VoiceReminderKind.action` 前向兼容 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅（`06473d8`） |
| `SCHED-01` | Wave 1 | `apps/server`：SQLite `action_json`/`execution_summary` 迁移与崩溃恢复、单飞到期执行器与双重白名单校验、离线中文确定性定时控制/查询/取消解析、Gemini Live 工具链与防立即下发守卫 | Codex 6.2 Sol（Cloud，独立 worktree）+ 主控收口 | 已完成 ✅（`379448b`、`9d3fe2f`，服务端 274/274 通过） |
| `SCHED-02` | Wave 1 | `apps/ui`：`/console#/voice/reminders` 三类任务创建器（白名单设备/能力联动 + 场景选择器 + 自动标题 + 显式取消/删除 409 冲突保护与 `executionSummary` 展示） | Antigravity · Gemini 4 Neon（Cloud UI） | 已完成 ✅（`2dc8538`、`7895615`，前端 149/149 通过） |
| `SCHED-03` | Wave 2 | 异厂交叉只读终审（Codex 6.2 Sol R1～R6 + R7 边界捕获 → Codex 配额上限后由 Anthropic Claude Sonnet 5.5 R8 接力终审 `APPROVE`）、全仓验证与 Mac mini 热部署 | Codex 6.2 Sol + Claude Sonnet 5.5（异厂只读） | **APPROVE 已签收 ✅**（最终签收提交 `9d3fe2f`，0 P0 / 0 P1 / 0 P2） |

---

### V1.5 治理与算力调度升级 · 双套餐动态额度路由与控制台面板（`QUOTA-ROUTE` · 2026-12-20）

> 规范：[AGENTS.md v1.3](AGENTS.md) · 契约：[SPEC.md §17](SPEC.md#17-双套餐动态额度路由建议算力与额度面板与-roi-审计契约quota-route)。目标：升级至双套餐动态均衡 + 本地优先 + 零额外付费（DeepSeek 默认关闭、日预算 ¥0）体系；落地可测试的纯函数路由建议引擎、开工前可读报告、升级版分列 ROI 脚本与 `/console#/dev/usage` 算力与额度面板。

| 编号 | 波次 | 任务 | 负责模型 / 并发约束 | 状态 |
| --- | --- | --- | --- | --- |
| `QR-00` | Wave 0 | 更新 `AGENTS.md` v1.3、`SPEC.md` §14.2/§17、`TASKS.md` 与 `@ai-desk/shared/quota-routing` 类型契约 | Antigravity · Gemini 4 Neon（主控） | 已完成 ✅（`6a1856a`、`14639e4`） |
| `QR-01` | Wave 1 | `packages/shared`：纯函数动态水位路由与成本分列引擎实现 + 边界单测（60/30/10%、刷新放宽 vs 周限优先、缺失/过期/共享池保守、付费禁用） | OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K（首轮实现 `ab2fa33`）→ R1 审查重构 `FX-01` 本地 2 轮熔断升级 Anthropic Claude Sonnet 5.5（`66bfa66`） | 已完成 ✅（33/33 单测） |
| `QR-02` | Wave 1 | `apps/server`：对齐原生只读配额采样（禁后台 `agy` + `statev2.sqlite`/v17 互补 + 安全 Strata `/health` 探针）、`safe-data.ts` 脱敏、`GET /api/v1/model-routing` 与服务端单测 | Codex 6.3 Astra（`high`，Cloud，worktree，`9cd4848`、`f5a2136`） | 已完成 ✅（`model-usage` + `server` 35/35，全量 289/289 单测） |
| `QR-03` | Wave 2 | `scripts/`：更新 `probe-local-llm.sh`（离线禁 DeepSeek + 禁重定向/清洗）、新增 `quota-routing-report.mjs` 开工前可读报告、升级 `ai-usage-roi.mjs` 分列实际额外支出/套餐 API 等值与真实水位 + 单测 | OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K（Local `max=1`，串行，`c466333`、`de6e3eb`、`1a2c3f7` + `FX-03b`） | 已完成 ✅（21/21 脚本单测，已纳入根 `pnpm test`） |
| `QR-04` | Wave 2 | `apps/ui/src/lib`：补齐 `model-brand.ts` 排序/本地分流/计费分类、`api.ts` 运行时校验与 `quota-groups.ts` 实时 `nowMs` 降级及单测 | OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K（首轮 `e000665`）+ Claude Sonnet 5.5（`FX-04` 补齐 `api.ts` 与时效降级 `2d4fe3a`） | 已完成 ✅（171/171 前端单测） |
| `QR-05` | Wave 3 | `apps/ui`：新增 `ConsoleComputeQuotaPanel.tsx` 并接入 `DevPages.tsx`（双套餐余量与刷新、本地可用性、推荐路由与理由、实际额外支出与 API 等值分列、仅建议标识） | OpenCode · Qwen4-35B-A3B UD-IQ4_XS 128K（Local `max=1`，串行，`b58dbc6`）+ Claude Sonnet 5.5（`2d4fe3a` 空值一致性） | 已完成 ✅（`800×480` / `1280×720` / `1440×900` 三视口零溢出通过） |
| `QR-06` | Wave 4 | 集成合并 + 全仓门禁 + 三视口验收 + 双路异厂只读审查（Claude Sonnet 5.5 R2 `APPROVE` 服务端；Codex 6.3 Astra R1→R3 闭环 10/12 项，R3 末两项细化边界 `ghr_`/任意 `.tld` 与重复窗口冲突顺序无关性已收口并补反例单测，按门禁 ③ 满 3 轮停止自动乒乓提交负责人确认）+ 推送分支与 ROI 审计单 | Antigravity · Gemini 4 Neon + Codex 6.3 Astra ⇄ Claude Sonnet 5.5（异厂只读） | 已完成待合入 `main` ✅ |

- **模型升级日志（`QUOTA-ROUTE`）**：`FX-01`（`packages/shared/src/quota-routing.ts` 978 行多点审查重构）在 Local Qwen4 128K 连续 2 轮提前结束未落盘，按 `AGENTS.md §4.2` 熔断释放本地槽位并升级交由 Anthropic Claude Sonnet 5.5 一次修透（33/33 绿，同时保持 Codex 6.3 Astra 异厂复审资格）；其余 `QR-01` / `QR-03a` / `QR-03b` / `QR-04` / `QR-05` / `FX-03a` / `FX-03b` 均由 Local Qwen4 128K 成功交付。



