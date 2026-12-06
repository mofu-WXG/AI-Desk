# 飞书自建应用任务查询

此模块对应 [SPEC §10.4](../../../../SPEC.md#104-飞书双向对话feishu-01) 的首批只读查询，默认关闭。自建应用使用飞书官方 Node.js SDK 长连接订阅 `im.message.receive_v1`，通过应用身份回复触发查询的原消息。

在飞书开放平台为自建应用启用机器人和长连接，按使用场景申请权限。

| 用途 | 权限 |
| --- | --- |
| 接收用户私聊 | `im:message.p2p_msg:readonly` |
| 接收用户在群中 @ 机器人 | `im:message.group_at_msg:readonly` |
| 回复查询 | `im:message:send_as_bot` |

权限和事件格式见 [接收消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive) 与 [回复消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/reply)。群聊回复对群成员可见，请将会话白名单限制在获准查看任务状态的群。配置发送者和机器人各自在该应用下的 `open_id`。

在构建服务后运行 `pnpm --filter @ai-desk/server feishu-query:keychain -- --set`，通过私密 stdin 提供包含 `appId` 和 `appSecret` 两个字符串字段的 JSON。凭据对保存在 `com.ai-desk.feishu-query` 的 `app-credentials` 项中。`--status` 只显示配置是否存在，`--delete` 删除该项。

| 服务启动变量 | 值 |
| --- | --- |
| `AI_DESK_FEISHU_QUERY_ENABLED` | 显式设为 `1` |
| `AI_DESK_FEISHU_QUERY_TENANT_KEY` | 一个允许的 `tenant_key` |
| `AI_DESK_FEISHU_QUERY_BOT_OPEN_ID` | 应用机器人的 `ou_…` |
| `AI_DESK_FEISHU_QUERY_CHAT_IDS` | 逗号分隔的允许会话 `oc_…` |
| `AI_DESK_FEISHU_QUERY_SENDER_OPEN_IDS` | 逗号分隔的允许发送者 `ou_…` |

私聊发送 `查任务` 或 `/tasks`。群聊在命令前或后明确 @ 该机器人。回复显示运行中数量及最多五条摘要，运行中任务优先。对外摘要使用脱敏的项目和运行号片段及任务状态。来源过期或无法核实时，回复提示稍后再查。

回调在本地 SQLite 持久入队后应答。有效待处理查询在相同配置下可跨重启恢复。服务以不同的授权配置启用时，会作废之前排队的查询。回复启动前先标记原消息为已处理，发送失败、结果未知或进程在发送阶段中断时，重放也按该标记去重。处理后只保留消息去重摘要及过期时间。收到错误或无回复时，可发一条新查询。

查询及其去重记录在消息创建满 7 天后过期。启动、入队或领取时清理过期记录。重放过期消息时依据飞书提供的原始创建时间直接忽略，断线太久后可发一条新查询。

升级前的队列没有消息创建时间。首次启动新版时，这些记录保留 7 天加 5 分钟。相同授权下，旧队列尚未领取的查询仍可回复一次；已领取的记录在保留期内继续去重。
