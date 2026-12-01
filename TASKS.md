# AI Desk · 第一阶段任务与验收跟踪（TASKS.md）

> 当前阶段：**W1～W4 · V0.5 研发感知副屏**
> 阶段状态：**W1 进行中（已确认启动，手机推送通道已锁定：飞书）**
> 协作规范见 [AGENTS.md](AGENTS.md)，工程契约见 [SPEC.md](SPEC.md)。

---

## 1. 阶段总览（W1～W4）

| 周次 | 重点目标 | 状态 | 负责人 / 主力角色 |
| --- | --- | --- | --- |
| W0 | 方案导入、T3 Code 多模型与 Worktree 配置、`AGENTS.md` / `SPEC.md` / `TASKS.md` 与 GitHub 建仓同步 | 已完成 | 主控（Gemini 4 Neon）+ 项目负责人 |
| W1（当前） | 真源勘验（T3 Code / Codex / Orca 三选一）、最小只读探针、WOKYIS M5 与外接麦克风验机、飞书通道确认 | 进行中 | Codex 6.2 + 项目负责人（实机） |
| W2 | 工程骨架、Fastify 单进程、SQLite 4 表事务与游标续读、归一化状态机、主机指标与健康检查 | 待启动 | Codex 6.2 + DeepSeek Flash + Grok 4.7 审查 |
| W3 | `/desk`（800×480 副屏、三态像素形象、断线/过期态）与 `/console`（历史/健康/诊断）联调与视觉验收 | 待启动 | Gemini 4 Neon + Grok 4.7 审查 |
| W4 | 接入唯一手机推送通道、`outbox` 重试/幂等、launchd 自启部署、T0～T4 实机时延验收与签收 | 待启动 | Codex 6.2 + Grok 4.7 + 项目负责人（真机） |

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
| W1-02 | 在首选平台（T3 Code 0.1.13）跑 2 个真实小型任务（1 成功含失败子步骤 + 1 平台级可预期失败），验证稳定 `runId`、`attempt`、终态字段与 `T0`/WAL 延迟 | Codex 6.2 + 项目负责人 | 两条真实脱敏轨迹样例 + `SPEC.md` 字段映射定稿 | 待确认启动 |
| W1-03 | 在独立 worktree 实现最小只读探针（`exp/w1-t3-source-probe`），验证 `probe/snapshot/watch`、重复读取、重启、WAL 裁剪与断源恢复 | Codex 6.2（worktree）+ Grok 4.7 审查 | 可稳定区分 running/completed/failed/interrupted/unknown，无伪终态 | 待确认启动 |
| W1-04 | 实机验机（`H01`）：WOKYIS M5 扩展显示、原生分辨率/缩放、全屏网页、休眠唤醒 + 外接麦克风拾音 | 主控探测 + 项目负责人（实机） | 实测分辨率/缩放/恢复边界回写 `SPEC.md` | 进行中 |
| W1-05 | 选定并确认唯一手机推送通道：**飞书群自定义机器人 Webhook + 签名校验**，确认手机锁屏通知权限 | 项目负责人 | 已锁定接入方式（凭据 W4 通过 `request_secret` 存 macOS Keychain；无外部幂等键，`uncertain` 不自动重发） | 已完成 |

---

## 4. W1-01 本机研发真源勘验结论（2026-12-01 · Codex 6.2 只读）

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
| H01 | 硬件与阅读（M5 分辨率/休眠 + 麦克风） | 待测 | — | — |
| R01 | 真源成功与失败识别 | 待测 | — | — |
| R02 | 多任务与断源未知保护 | 待测 | — | — |
| R03 | 去重、日志轮转与崩溃恢复 | 待测 | — | — |
| N01 | 手机端到端时延（5 成功 + 5 失败，≤ 5.0s） | 待测 | — | — |
| N02 | 通道故障、凭据失效与 `uncertain` 保护 | 待测 | — | — |
| S01 | 回环监听、脱敏抽检与重启自拉起 | 待测 | — | — |

---

## 6. 决策记录、阻塞项与模型升级日志

### 当前阻塞 / 待确认
- **W1-01 已完成，待负责人确认进入 W1-02 / W1-03**：Codex 6.2 于 21:02 自动重启并完成只读勘验，推荐锁定 **T3 Code (Beta) 0.1.13**；待确认后立即在隔离测试项目跑 2 个真实样本（`W1-02`）并在独立 worktree 实现最小只读探针 + Grok 4.7 审查（`W1-03`）。
- **W1-04（H01）已探明实机基线（2026-12-01）**：
  - 主机：`Mac mini (Mac16,10 / MU9D3CH/A)`，Apple M4，16 GB RAM，macOS 26.2 (`25C56`)，APFS 数据卷容量 228 GiB（当前已用 91 GiB / 可用 103 GiB）。
  - 副屏：`Wokyis` 已在线，**实测分辨率 `1280 × 720 @ 60Hz`（16:9，非原型假设的 `800 × 480` 5:3）**，当前作为 Main Display（`Mirror: Off`）。已回写 `SPEC.md`，W3 副屏 UI 以 `1280 × 720` 为主验收视口。
  - 外接麦克风：当前 `SPAudioDataType` 仅检测到内置 `Mac mini扬声器`，未检测到外接麦克风（待接入后补测一次输入与拾音，不阻塞 V0.5 核心链路）。
  - 电源策略：`sleep 0`、`displaysleep 10`、`womp 1`（当前存在 `caffeinate` / `UURemote` / `T3 Code (Beta)` 防休眠）。
- **W1-05（飞书通道）已锁定**：飞书群自定义机器人 Webhook + HMAC-SHA256 签名校验（凭据留待 W4 通过 `request_secret` 安全写入 Keychain）。

### 模型升级日志（按 `AGENTS.md` 4.2 登记）
| 日期 | 任务编号 | 原模型 → 目标模型 | 失败次数 | 根因与结果 |
| --- | --- | --- | --- | --- |
| — | — | — | — | 暂无升级记录 |
