# `@ai-desk/ha-client` · Home Assistant 接入指引（V1.0 Phase A）

本适配器为 AI Desk 提供 **全屋只读目录、L1/L2 受控动作、三阶段回读审计和 L4 硬红线防护**。未配置凭据时，适配器处于 `unconfigured`，核心研发副屏与通知链路可继续运行。

## 1. 安全边界（不可绕过）

- **私网/回环地址限定**：Home Assistant `base-url` 仅允许 `http(s)://127.0.0.1`、`localhost`、`[::1]`、RFC1918 局域网（`10.x`、`172.16-31.x`、`192.168.x`）或 `*.local`，拒绝公网 IP/域名、`169.254.*`、userinfo 与重定向（`redirect: "error"`），并在 DNS 解析阶段二次过滤私网地址。
- **凭据仅存 macOS Keychain**：service `com.ai-desk.ha`，accounts `base-url` 与 `access-token`，严禁写入仓库、SQLite 或日志。
- **L4 硬红线**：`lock.*`、`alarm_control_panel.*`、`valve.*`、`siren.*` 以及命中门锁/安防/燃气/阀门/电热关键词的实体即使误配进白名单也会被服务端直接拒绝（`403 forbidden_l4_device`）。

## 2. 配置 Home Assistant Keychain 凭据

管理员可在控制台维护 Home Assistant 服务地址。保存后地址写入 macOS Keychain，适配器立即重新采样。控制台只显示访问令牌是否已配置，令牌通过下方命令维护。

在仓库根目录执行（均通过 stdin 写入 macOS Keychain，命令行不留明文）：

```bash
# 查看配置状态
pnpm --filter @ai-desk/server ha:keychain -- --status

# 写入局域网 Home Assistant 地址（示例）
printf 'http://192.168.1.50:8123' | pnpm --filter @ai-desk/server ha:keychain -- --set-base-url

# 写入 Home Assistant Long-Lived Access Token
printf '%s' "$HA_LONG_LIVED_TOKEN" | pnpm --filter @ai-desk/server ha:keychain -- --set-token

# 清除全部 HA 凭据
pnpm --filter @ai-desk/server ha:keychain -- --delete
```

## 3. 全屋只读目录（H02-01）

配置有效凭据后，适配器通过 `/api/states` 自动发现 §8.2 允许的实体。缺少控制白名单或白名单无效时，目录仍可读取。`devices`、`configuredCount` 和 `onlineCount` 继续只统计经过控制白名单及 L4 策略筛选的设备。

区域归属来自 HA 内设置的区域和成员关系。适配器通过固定的 `/api/template` 请求读入最多 256 KiB，按地址和凭据缓存成功映射 30 秒，失败后最早 5 秒重试。无法读取、名称无法安全展示或成员归属有歧义时，实体以 `area: null` 发布。HA 状态读取失败时保留当前连接的上次观测，并将实体标为不可用。地址或凭据变更会清除上次观测和区域缓存。

目录仅展示清洗后的设备名、区域、枚举状态及允许的数值。HA 未提供单位的有限数值按无单位显示，提供单位时只展示白名单单位的读数。温控温度沿用 `/api/config` 报告的单位。设备名无法安全展示时采用设备类型名称。

小桌可以用设备登记中的区域、原名、用户命名、品牌或型号查找整机。可在 HA 的「设置 → 设备与服务 → 设备」中把设备命名为容易说出的名称，并设置所在区域。需要多组简称时，可通过 [HA 实体自定义](https://www.home-assistant.io/docs/configuration/customizing-entities/#customizing-an-entity-in-yaml) 给同一设备的一个可见实体添加 `ai_desk_aliases`。已有 `homeassistant` 或 `customize` 段时合并到原段。该属性仅用作 AI Desk 搜索词。HA Assist 的「语音助手 → 别名」使用独立配置。

```yaml
homeassistant:
  customize:
    sensor.printer_black_level:
      ai_desk_aliases:
        - 办公打印机
        - 惠普一号
```

## 4. 配置本机设备白名单（`~/.ai-desk/home-entities.json`）

新建非符号链接文件 `~/.ai-desk/home-entities.json`（权限建议 `0600`，上限 128 KiB），仅声明允许的 `light`（L1）、`climate`（L2）、`cover`（L2）实体：

```json
[
  {
    "entityId": "light.study_main",
    "alias": "书房主灯",
    "room": "书房",
    "category": "light",
    "readback": "confirmed"
  },
  {
    "entityId": "climate.study_ac",
    "alias": "书房空调",
    "room": "书房",
    "category": "climate",
    "readback": "unconfirmed_ir"
  },
  {
    "entityId": "cover.study_curtain",
    "alias": "书房窗帘",
    "room": "书房",
    "category": "cover",
    "readback": "confirmed"
  }
]
```

> 说明：对单向红外发射器等无真实状态回传的设备请显式标记 `"readback": "unconfirmed_ir"`，控制后系统将诚实返回 `accepted_unconfirmed`（「已发送，设备状态未确认」），不伪装为已确认。
