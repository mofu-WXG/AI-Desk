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
| W1-01 | 盘点本机已安装 T3 Code / Codex / Orca 版本、运行账户与只读数据/日志/接口位置 | Codex 6.2（只读调研） | 候选对比表（含拒绝理由）回写本文件 | 进行中 |
| W1-02 | 在首选平台跑 2 个真实小型任务（1 成功 + 1 可预期失败），验证稳定 `runId`、`attempt`、终态字段与 `T0` 精度 | Codex 6.2 + 项目负责人 | 两条真实脱敏轨迹样例 + `SPEC.md` 字段映射定稿 | 待启动 |
| W1-03 | 实现最小只读探针（`exp/w1-source-probe`），验证重复读取、采集器重启与临时失联恢复 | Codex 6.2（worktree）+ Grok 4.7 审查 | 可稳定区分 running/completed/failed/unknown，无伪终态 | 待启动 |
| W1-04 | 实机验机（`H01`）：WOKYIS M5 扩展显示、原生分辨率/缩放、全屏网页、休眠唤醒 + 外接麦克风拾音 | 主控探测 + 项目负责人（实机） | 实测分辨率/缩放/恢复边界回写 `SPEC.md` | 进行中 |
| W1-05 | 选定并确认唯一手机推送通道：**飞书群自定义机器人 Webhook + 签名校验**，确认手机锁屏通知权限 | 项目负责人 | 已锁定接入方式（凭据 W4 通过 `request_secret` 存 macOS Keychain；无外部幂等键，`uncertain` 不自动重发） | 已完成 |

---

## 4. V0.5 实机验收证据索引（`docs/evidence/`）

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

## 5. 决策记录、阻塞项与模型升级日志

### 当前阻塞 / 待确认
- **B-02（W1-01 等待 Codex 额度恢复）**：Codex 6.2 在 20:25 触发使用额度上限，将于 **2026-12-01 21:00** 重置；已按负责人指示暂不切换模型，预约 21:02 自动重新派发 Codex 6.2 执行 `W1-01` 只读勘验。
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
