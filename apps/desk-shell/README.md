# AI Desk 原生副屏壳

在 macOS 14 或更新版本上，从仓库根目录运行以下命令。构建需要 Xcode 提供的 Swift 编译器和 macOS SDK。

```sh
bash apps/desk-shell/build.sh
open "apps/desk-shell/dist/AI Desk.app"
```

默认连接 `http://127.0.0.1:4170/desk`。可通过 `AI_DESK_URL` 和 `AI_DESK_DISPLAY_NAME` 设置地址与屏幕匹配名称。启动参数 `--url` 和 `--display` 优先于环境变量。以下示例应在应用尚未运行时执行。

```sh
open "apps/desk-shell/dist/AI Desk.app" --args --url http://localhost:4170/desk --display Wokyis
```

启动后可从菜单栏的显示器图标操作窗口、选择目标屏幕、打开控制台和切换防止显示器休眠。只连接一块屏幕时默认使用普通窗口，`--kiosk` 或 `--fullscreen` 可显式启用无边框全屏。窗口获得焦点后，Esc 返回窗口模式，⌘R 重新加载，⌘Q 退出。

服务未就绪时，副屏先显示本地提示。重试从 2 秒开始，最长间隔 30 秒。服务恢复后自动显示页面。

```sh
bash apps/desk-shell/test.sh
"apps/desk-shell/dist/AI Desk.app/Contents/MacOS/AI Desk" --check-config
```
