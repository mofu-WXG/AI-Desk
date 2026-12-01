# W1-02 真实任务轨迹与 WAL 可见时延取证（脱敏记录）

- **取证日期**：2026-12-01
- **仓库提交**：`ac44113`（已通过 Grok 4.7 / Grok 4.7 Fast 独立审查 `APPROVE`，27/27 测试通过）
- **主机与系统**：Mac mini M4 (`Mac16,10`) · 16 GB RAM · macOS 26.2 (`25C56`)
- **唯一真源**：`T3 Code (Beta) 0.1.13`（`~/.t3/userdata/statev2.sqlite` · `mode=ro` + `PRAGMA query_only = ON`）
- **基线水位**：`highSequence = 14905`，`projectionSequence = 14905`，`prunedThrough = 3051`，实时监听 `pollMs = 100`

---

## 样本 1：真实成功任务（含可预期失败子步骤，实时捕获）

- **项目（脱敏）**：`178eb137e76d`（AI Desk）
- **运行标识（脱敏）**：`#ff17f39ed995` · `attempt = 1`
- **执行轨迹**：任务内先运行预期退出码 1 的命令（源库记录 `seq 14953/14954/14968/14969` `node.updated(tool_call, failed)` / `turn-item.updated(failed)`），随后运行退出码 0 的成功命令并正常结束。

| 阶段 | 来源 `sequence` | 归一化事件 `type` | `state` | `shouldNotify` | `sourceTime (UTC)` | `observedAt (UTC)` | 实测 WAL 可见延迟 | 脱敏摘要 |
| --- | ---: | --- | --- | --- | --- | --- | ---: | --- |
| 开始 | `14945` | `task.started` | `running` | `false` | `2026-12-01T14:24:00.392Z` | `2026-12-01T14:24:00.396Z` | **4 ms** | `项目 178eb137e76d · #ff17f39ed995 · 任务运行中` |
| 子步骤失败 | `14953–14969` | （未外发） | — | — | `14:24:02.023Z` | — | — | 未误判为任务级失败 |
| 首次终态 | `14977` | `task.completed` | `completed` | `true` | `2026-12-01T14:24:06.607Z` | `2026-12-01T14:24:06.610Z` | **3 ms** | `项目 178eb137e76d · #ff17f39ed995 · 任务已完成` |
| 同尝试重复终态 | `14992` | `task.completed` | `completed` | `false` | `2026-12-01T14:24:06.607Z` | `2026-12-01T14:24:06.713Z` | 106 ms（去重抑制） | `项目 178eb137e76d · #ff17f39ed995 · 任务已完成` |

**验证结论**：
1. 文件变更唤醒下，从平台终态 `completedAt (T0)` 到探针读取到 WAL 的真实延迟仅 **3～4 ms**（远低于 `T0 → T1 ≤ 1.0 s` 预算）；
2. 单步工具失败不会触发任务级 `failed`；
3. T3 Code 真实对同一尝试产生了带新 `event_id` 的二次 `run.updated(completed)`（`seq 14992`），探针准确抑制二次通知并保留首次 `sourceTime`。

---

## 样本 2：真实平台级失败任务（同日实机运行轨迹）

- **项目（脱敏）**：`178eb137e76d`（AI Desk）
- **运行标识（脱敏）**：`#26b45c19c8a7` · `attempt = 1`
- **失败来源**：供应商运行期额度拒绝触发平台级 `run.updated(status = "failed")`，经 `T3CodeWatcher` 只读从锚点 `seq 9821` 回放验证。

| 阶段 | 来源 `sequence` | 归一化事件 `type` | `state` | `shouldNotify` | `sourceTime (UTC)` | 脱敏摘要 |
| --- | ---: | --- | --- | --- | --- | --- |
| 创建 | `9822` | （`pending` 跳过） | `starting` | — | `2026-12-01T12:25:11.679Z` | — |
| 开始 | `9836` | `task.started` | `running` | `false` | `2026-12-01T12:25:12.246Z` | `项目 178eb137e76d · #26b45c19c8a7 · 任务运行中` |
| 终态失败 | `9848` | `task.failed` | `failed` | `true` | `2026-12-01T12:25:18.974Z` | `项目 178eb137e76d · #26b45c19c8a7 · 任务失败` |

**补充观察**：
- 实测 T3 Code 0.1.13 失败运行的 `payload_json` 无 `failure` 字段、attempt `reason` 为固定记号 `initial`，因此脱敏输出保持固定安全短句“任务失败”，无任何原始路径或报错正文泄漏。
- 真实端到端手机锁屏 `T4 - T0 ≤ 5.0s`（5 成功 + 5 失败）仍留待 W4 `N01` 实机联调验收。
