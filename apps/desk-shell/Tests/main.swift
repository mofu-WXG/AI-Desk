import Foundation

var checks = 0

@MainActor
func expect(_ condition: @autoclosure () -> Bool, _ message: String) {
    checks += 1
    guard condition() else {
        FileHandle.standardError.write(Data("FAIL: \(message)\n".utf8))
        exit(1)
    }
}

let allowed = [
    "http://127.0.0.1:4170/desk",
    "http://localhost:8080/custom?x=1#spot",
    "HTTP://LOCALHOST:80/",
    "http://127.0.0.1:65535/",
]
for url in allowed {
    expect(LoopbackOrigin.target(from: url) != nil, "accepts \(url)")
}

let rejected = [
    "https://127.0.0.1:4170/desk",
    "file:///desk",
    "//127.0.0.1:4170/desk",
    "http://example.com:4170/desk",
    "http://localhost.example.com:4170/desk",
    "http://127.0.0.10:4170/desk",
    "http://127.1:4170/desk",
    "http://[::1]:4170/desk",
    "http://%6Cocalhost:4170/desk",
    "http://localhost.:4170/desk",
    "http://user:password@localhost:4170/desk",
    "http://localhost:4170@example.com/desk",
    "http://example.com@127.0.0.1:4170/desk",
    "http://localhost/desk",
    "http://localhost:/desk",
    "http://localhost:0/desk",
    "http://localhost:65536/desk",
    "http://localhost:99999999999999999999/desk",
]
for url in rejected {
    expect(LoopbackOrigin.target(from: url) == nil, "rejects \(url)")
}

let defaults = try ShellConfiguration(arguments: [], environment: [:])
expect(defaults.targetURL.absoluteString == ShellConfiguration.defaultURL, "uses default desk URL")
expect(defaults.displayName == "Wokyis", "uses default display")
expect(!defaults.kiosk && !defaults.checkOnly, "normal launch defaults")

let environment = ["AI_DESK_URL": "http://localhost:4171/desk", "AI_DESK_DISPLAY_NAME": "Side Display"]
let envConfig = try ShellConfiguration(arguments: ["--check-config", "--fullscreen"], environment: environment)
expect(envConfig.targetURL.port == 4171 && envConfig.displayName == "Side Display", "reads environment")
expect(envConfig.kiosk && envConfig.checkOnly, "reads fullscreen alias and headless check flag")

let override = try ShellConfiguration(
    arguments: ["--url", "http://127.0.0.1:4172/custom/path?test=yes#spot", "--display", "M5", "--kiosk"],
    environment: environment
)
expect(override.targetURL.port == 4172 && override.displayName == "M5" && override.kiosk, "CLI overrides environment")
expect(override.consoleURL.absoluteString == "http://127.0.0.1:4172/console", "console uses same origin and root path")
expect(override.origin.allowsNavigation(to: override.consoleURL), "navigation allows same origin")
expect(!override.origin.allowsNavigation(to: envConfig.targetURL), "navigation rejects another localhost origin")
expect(!override.origin.allowsNavigation(to: URL(string: "http://127.0.0.1:4173/desk")), "navigation rejects another port")
expect(!override.origin.allowsNavigation(to: URL(string: "https://127.0.0.1:4172/desk")), "navigation rejects HTTPS")
let defaultPortOrigin = LoopbackOrigin.target(from: "http://localhost:80/desk")!.origin
expect(defaultPortOrigin.allowsNavigation(to: URL(string: "http://localhost/desk")), "WebKit can normalize port 80")

let main = DeskDisplay(id: 1, name: "Primary", isPrimary: true)
let secondary = DeskDisplay(id: 2, name: "Secondary", isPrimary: false)
let wokyis = DeskDisplay(id: 3, name: "WOKYIS M5", isPrimary: false)
let all = [main, secondary, wokyis]
expect(DeskPlacement.select(from: all, matching: "wokyis")?.id == wokyis.id, "prefers matching Wokyis")
expect(DeskPlacement.select(from: all, matching: "Primary")?.id == main.id, "honors custom screen name")
expect(DeskPlacement.select(from: [main, secondary], matching: "Wokyis")?.id == secondary.id, "falls back to secondary")
expect(DeskPlacement.select(from: all, matching: "Wokyis", preferredID: 2)?.id == secondary.id, "honors menu selection")
expect(DeskPlacement.select(from: all, matching: "Wokyis", preferredID: 4)?.id == wokyis.id, "falls back after unplug")
expect(DeskPlacement.select(from: [main], matching: "Wokyis")?.id == main.id, "single screen placement")
expect(DeskPlacement.select(from: [], matching: "Wokyis") == nil, "handles no connected screen")
expect(!DeskPlacement.defaultsToFullScreen(on: main, screenCount: 1, kiosk: defaults.kiosk), "single screen is windowed")
expect(!DeskPlacement.defaultsToFullScreen(on: wokyis, screenCount: 1, kiosk: defaults.kiosk), "single Wokyis is windowed")
expect(!DeskPlacement.defaultsToFullScreen(on: main, screenCount: 3, kiosk: defaults.kiosk), "primary screen is windowed")
expect(DeskPlacement.defaultsToFullScreen(on: wokyis, screenCount: 3, kiosk: defaults.kiosk), "secondary is borderless")
expect(DeskPlacement.defaultsToFullScreen(on: main, screenCount: 1, kiosk: override.kiosk), "--kiosk opts into fullscreen")

var backoff = ReconnectBackoff()
let delays = (0..<8).map { _ in backoff.nextDelay() }
expect(delays == [2, 4, 8, 16, 30, 30, 30, 30], "retry starts at 2 seconds and caps at 30")
backoff.reset()
expect(backoff.nextDelay() == 2, "success can reset retry delay")

let launchServices = try ShellConfiguration(
    arguments: ["-psn_0_12345", "-NSDocumentRevisionsDebugMode", "YES", "-AppleLanguages", "(zh-Hans)", "--kiosk"],
    environment: [:]
)
expect(launchServices.kiosk && launchServices.targetURL.absoluteString == ShellConfiguration.defaultURL, "ignores macOS LaunchServices flags")

expect(DeskRightPanel.allCases.map(\.rawValue) == ["host_metrics", "model_usage", "smart_home"], "allows only the three registered panels in order")
expect(DeskRightPanel(rawValue: "smart_home") == .smartHome, "parses the smart home panel ID")
expect(DeskRightPanel(rawValue: "unknown_panel") == nil, "rejects unlisted panel IDs")
expect(DeskRightPanel(rawValue: "host_metrics\"); control.next(); //") == nil, "rejects script fragments as panel IDs")

expect(DeskRightPanel.hostMetrics.next == .modelUsage, "steps from host metrics to model usage")
expect(DeskRightPanel.modelUsage.next == .smartHome, "steps from model usage to smart home")
expect(DeskRightPanel.smartHome.next == .hostMetrics, "wraps from smart home back to host metrics")
expect(DeskPanelMode.automatic.afterSteppingNext() == .automatic, "automatic mode remains automatic on next")
expect(DeskPanelMode.locked(.hostMetrics).afterSteppingNext() == .locked(.modelUsage), "locked mode updates locked panel on next")
expect(DeskPanelMode.locked(.modelUsage).afterSteppingNext() == .locked(.smartHome), "steps from locked model usage to locked smart home")
expect(DeskPanelMode.locked(.smartHome).afterSteppingNext() == .locked(.hostMetrics), "wraps from locked smart home to locked host metrics")

let panelScripts: [(DeskPanelCommand, String, String)] = [
    (.setMode(.automatic), "typeof control.setAutoRotate === \"function\"", "control.setAutoRotate(true);"),
    (.setMode(.locked(.hostMetrics)), "typeof control.setPanel === \"function\" && typeof control.setAutoRotate === \"function\"", "control.setPanel(\"host_metrics\"); control.setAutoRotate(false);"),
    (.setMode(.locked(.modelUsage)), "typeof control.setPanel === \"function\" && typeof control.setAutoRotate === \"function\"", "control.setPanel(\"model_usage\"); control.setAutoRotate(false);"),
    (.setMode(.locked(.smartHome)), "typeof control.setPanel === \"function\" && typeof control.setAutoRotate === \"function\"", "control.setPanel(\"smart_home\"); control.setAutoRotate(false);"),
    (.next, "typeof control.next === \"function\"", "control.next();"),
]
for (command, guardExpr, action) in panelScripts {
    expect(command.javaScript == """
    (() => {
        const control = window.__aiDeskPanelControl;
        if (!control || !(\(guardExpr))) return false;
        \(action)
        return true;
    })()
    """, "generates guarded panel command: \(action)")
}

print("ShellLogic: \(checks) checks passed")
