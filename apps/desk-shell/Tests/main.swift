import AVFoundation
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

let stageScripts: [(DeskPanelCommand, String, String)] = [
    (.setStageView(.normal), "setView", "control.setView(\"normal\");"),
    (.setStageView(.posture), "setView", "control.setView(\"posture\");"),
    (.toggleStageView, "toggle", "control.toggle();"),
]
for (command, method, action) in stageScripts {
    expect(command.javaScript == """
    (() => {
        const control = window.__aiDeskStageControl;
        if (!control || !(typeof control.\(method) === "function")) return false;
        \(action)
        return true;
    })()
    """, "generates guarded stage command: \(action)")
}

let displaySleepSuite = "com.ai-desk.tests.display-sleep.\(UUID().uuidString)"
let displaySleepDefaults = UserDefaults(suiteName: displaySleepSuite)!
displaySleepDefaults.removePersistentDomain(forName: displaySleepSuite)
expect(DisplaySleepPolicy.loadPreference(from: displaySleepDefaults) == true, "prevent display sleep defaults to enabled")
DisplaySleepPolicy.savePreference(false, to: displaySleepDefaults)
expect(DisplaySleepPolicy.loadPreference(from: displaySleepDefaults) == false, "persists disabled display sleep preference")
DisplaySleepPolicy.savePreference(true, to: displaySleepDefaults)
expect(DisplaySleepPolicy.loadPreference(from: displaySleepDefaults) == true, "persists re-enabled display sleep preference")
displaySleepDefaults.removePersistentDomain(forName: displaySleepSuite)

expect(DisplaySleepPolicy.shouldHoldAssertion(enabled: true, windowVisible: true, hasConnectedDisplay: true), "holds display sleep assertion when enabled and visible on a connected display")
expect(!DisplaySleepPolicy.shouldHoldAssertion(enabled: false, windowVisible: true, hasConnectedDisplay: true), "releases assertion when user disables prevent display sleep")
expect(!DisplaySleepPolicy.shouldHoldAssertion(enabled: true, windowVisible: false, hasConnectedDisplay: true), "releases assertion when desk window is hidden or minimized")
expect(!DisplaySleepPolicy.shouldHoldAssertion(enabled: true, windowVisible: true, hasConnectedDisplay: false), "releases assertion when no display is connected")
expect(DisplaySleepPolicy.menuTitle(enabled: true, eligible: true, active: true) == "防止显示器休眠", "normal title when assertion is active")
expect(DisplaySleepPolicy.menuTitle(enabled: true, eligible: true, active: false) == "防止显示器休眠（未生效）", "surfaces unavailable state when eligible assertion failed to create")
expect(DisplaySleepPolicy.menuTitle(enabled: true, eligible: false, active: false) == "防止显示器休眠", "normal title when hidden or no display")

var sleepState = DisplaySleepAssertionState()
var nextAssertionID: UInt32 = 100
var createdIDs: [UInt32] = []
var releasedIDs: [UInt32] = []
let makeAssertion: () -> UInt32? = {
    nextAssertionID += 1
    createdIDs.append(nextAssertionID)
    return nextAssertionID
}
sleepState.sync(shouldHold: true, refresh: false, create: makeAssertion, release: { _ in .released })
expect(sleepState.assertionID == 101 && createdIDs == [101], "initial sync acquires assertion 101")
// First wake refresh hits a transient IPC failure during release: must keep 101 and NOT create an orphan!
sleepState.sync(shouldHold: true, refresh: true, create: makeAssertion, release: { id in
    releasedIDs.append(id)
    return .transientFailure
})
expect(sleepState.assertionID == 101 && createdIDs == [101] && releasedIDs == [101], "transient release error retains original assertion without creating orphan")
// Second wake refresh succeeds in releasing 101 and creates replacement 102
sleepState.sync(shouldHold: true, refresh: true, create: makeAssertion, release: { id in
    releasedIDs.append(id)
    return .released
})
expect(sleepState.assertionID == 102 && createdIDs == [101, 102] && releasedIDs == [101, 101], "subsequent wake releases retained assertion and creates replacement")
// Confirmed absence (.notFound) also allows replacement without leaking
sleepState.sync(shouldHold: true, refresh: true, create: makeAssertion, release: { id in
    releasedIDs.append(id)
    return .notFound
})
expect(sleepState.assertionID == 103 && createdIDs == [101, 102, 103], "confirmed absence allows creating replacement assertion")
// Disabling releases the active assertion cleanly
sleepState.sync(shouldHold: false, refresh: false, create: makeAssertion, release: { id in
    releasedIDs.append(id)
    return .released
})
expect(sleepState.assertionID == nil && !sleepState.isActive, "disabling releases active assertion")

print("ShellLogic: \(checks) checks passed")

// MARK: - VoiceLogic Tests

let voiceChecksStart = checks

// 1. Default wake words & AI_DESK_WAKE_WORDS parsing
expect(
    VoiceWakeMatcher.defaultWakeWords == [
        "你好小桌", "小桌小桌", "嘿小桌",
        "你好小卓", "小卓小卓", "嘿小卓",
        "你好小周", "小周小周", "嘿小周",
        "你好小酌", "小酌小酌",
        "你好小洲", "小洲小洲",
        "你好小猪", "小猪小猪", "嘿小猪",
        "你好小左", "小左小左",
        "你好小作", "小作小作",
        "AI Desk", "嘿 AI Desk",
    ],
    "default wake words match SPEC"
)
expect(VoiceWakeMatcher.resolveWakeWords(environment: [:]) == VoiceWakeMatcher.defaultWakeWords, "falls back to defaults when unset")
expect(VoiceWakeMatcher.resolveWakeWords(environment: ["AI_DESK_WAKE_WORDS": " , , ， "]) == VoiceWakeMatcher.defaultWakeWords, "falls back to defaults when blank")
let customWakeWords = VoiceWakeMatcher.resolveWakeWords(environment: [
    "AI_DESK_WAKE_WORDS": " 小桌同学 , Hey Desk ，小桌同学,  HEY DESK , 小助手 "
])
expect(customWakeWords == ["小桌同学", "Hey Desk", "小助手"], "parses, trims, and deduplicates AI_DESK_WAKE_WORDS")

// 2. Wake word matching: primary, variants, punctuation/case, one-shot stripping, false-positive guard
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: ""),
    "matches pure primary wake word"
)
expect(
    VoiceWakeMatcher.match(transcript: "  你好，小桌！？ ") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: ""),
    "ignores whitespace and Chinese punctuation around wake word"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌，现在有什么任务？") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: "现在有什么任务？"),
    "strips wake word and leading punctuation for one-shot command"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小卓, 看看主机状态") == VoiceWakeMatch(matchedWord: "你好小卓", remainder: "看看主机状态"),
    "matches homophone variant 你好小卓"
)
expect(
    VoiceWakeMatcher.match(transcript: "小桌小桌！切换到智能家居") == VoiceWakeMatch(matchedWord: "小桌小桌", remainder: "切换到智能家居"),
    "matches 小桌小桌 variant"
)
expect(
    VoiceWakeMatcher.match(transcript: "嘿小桌：今天用了多少费用") == VoiceWakeMatch(matchedWord: "嘿小桌", remainder: "今天用了多少费用"),
    "matches 嘿小桌 variant"
)
expect(
    VoiceWakeMatcher.match(transcript: "小左小左，模型用量") == VoiceWakeMatch(matchedWord: "小左小左", remainder: "模型用量"),
    "matches homophone variant 小左小左"
)
expect(
    VoiceWakeMatcher.match(transcript: "  ai desk, check active runs  ") == VoiceWakeMatch(matchedWord: "AI Desk", remainder: "check active runs"),
    "matches English wake word case-insensitively"
)
expect(
    VoiceWakeMatcher.match(transcript: "嘿，AI Desk！现在几点了？") == VoiceWakeMatch(matchedWord: "嘿 AI Desk", remainder: "现在几点了？"),
    "prefers full 嘿 AI Desk wake word over inner AI Desk"
)
expect(
    VoiceWakeMatcher.match(transcript: "嗯刚才说，你好小桌，现在有什么任务") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: "现在有什么任务"),
    "finds wake word mid-buffer during continuous standby recognition"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌，。！？") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: ""),
    "treats punctuation-only tail as pure wake"
)
expect(VoiceWakeMatcher.match(transcript: "") == nil, "does not match empty transcript")
expect(VoiceWakeMatcher.match(transcript: "今天天气不错，准备写代码") == nil, "does not falsely trigger on normal speech")
expect(VoiceWakeMatcher.match(transcript: "我想买一张小桌子") == nil, "does not falsely trigger on partial word 小桌")
expect(VoiceWakeMatcher.match(transcript: "AI desktop app is running") == nil, "enforces trailing ASCII word boundary on AI Desk")
expect(VoiceWakeMatcher.match(transcript: "myAI Desk test") == nil, "enforces leading ASCII word boundary on AI Desk")
expect(
    VoiceWakeMatcher.match(transcript: "小桌同学，查一下状态", wakeWords: customWakeWords)
        == VoiceWakeMatch(matchedWord: "小桌同学", remainder: "查一下状态"),
    "matches custom wake words"
)

// 3. Protocol payload JSON encode/decode & panelCommand mapping
let statePayloadWithNulls = VoiceStateUpdateRequest(
    state: .idle,
    wakeWordEnabled: true,
    wakeWord: "你好小桌",
    micPermission: .granted,
    speechPermission: .granted,
    inputDeviceName: nil,
    liveTranscript: nil,
    reason: nil
)
let stateData = try JSONEncoder().encode(statePayloadWithNulls)
let stateJSON = try JSONSerialization.jsonObject(with: stateData) as? [String: Any]
expect(stateJSON?["state"] as? String == "idle", "encodes VoiceStateUpdateRequest.state")
expect(stateJSON?["wakeWordEnabled"] as? Bool == true, "encodes wakeWordEnabled")
expect(stateJSON?["wakeWord"] as? String == "你好小桌", "encodes wakeWord")
expect(stateJSON?["micPermission"] as? String == "granted", "encodes micPermission")
expect(stateJSON?["speechPermission"] as? String == "granted", "encodes speechPermission")
expect(stateJSON?["inputDeviceName"] is NSNull, "encodes explicit null for nil inputDeviceName")
expect(stateJSON?["liveTranscript"] is NSNull, "encodes explicit null for nil liveTranscript")
expect(stateJSON?["reason"] == nil, "omits optional reason when nil")

let statePayloadActive = VoiceStateUpdateRequest(
    state: .listening,
    wakeWordEnabled: true,
    wakeWord: "你好小桌",
    micPermission: .granted,
    speechPermission: .granted,
    inputDeviceName: "UGREEN USB MIC-CM769",
    liveTranscript: "现在有什么任务",
    reason: "测试原因"
)
let activeStateData = try JSONEncoder().encode(statePayloadActive)
let decodedActiveState = try JSONDecoder().decode(VoiceStateUpdateRequest.self, from: activeStateData)
expect(decodedActiveState == statePayloadActive, "round-trips VoiceStateUpdateRequest with all fields")

let turnReq = VoiceTurnRequest(text: "现在有什么任务", source: .wakeWord)
let turnReqData = try JSONEncoder().encode(turnReq)
let turnReqJSON = try JSONSerialization.jsonObject(with: turnReqData) as? [String: Any]
expect(turnReqJSON?["text"] as? String == "现在有什么任务", "encodes VoiceTurnRequest.text")
expect(turnReqJSON?["source"] as? String == "wake_word", "encodes VoiceTurnRequest.source wake_word")

let hotkeyTurnData = try JSONEncoder().encode(VoiceTurnRequest(text: "切面板", source: .hotkey))
let hotkeyTurnJSON = try JSONSerialization.jsonObject(with: hotkeyTurnData) as? [String: Any]
expect(hotkeyTurnJSON?["source"] as? String == "hotkey", "encodes VoiceTurnRequest.source hotkey")

let lockResponseJSON = """
{
  "ok": true,
  "replyText": "已切换到智能家居面板。",
  "speechText": "已切换到智能家居面板",
  "panelCommand": {
    "id": "cmd-1",
    "mode": "lock",
    "panelId": "smart_home",
    "issuedAt": "2026-12-03T08:00:00.000Z"
  }
}
""".data(using: .utf8)!
let lockResponse = try JSONDecoder().decode(VoiceTurnResponse.self, from: lockResponseJSON)
expect(lockResponse.ok && lockResponse.speechText == "已切换到智能家居面板", "decodes VoiceTurnResponse")
expect(lockResponse.panelCommand?.deskPanelCommand == .setMode(.locked(.smartHome)), "maps lock smart_home panelCommand")

expect(VoicePanelCommand(mode: "auto").deskPanelCommand == .setMode(.automatic), "maps auto panelCommand")
expect(VoicePanelCommand(mode: "next").deskPanelCommand == .next, "maps next panelCommand")
expect(VoicePanelCommand(mode: "lock", panelId: "host_metrics").deskPanelCommand == .setMode(.locked(.hostMetrics)), "maps lock host_metrics")
expect(VoicePanelCommand(mode: "lock", panelId: "model_usage").deskPanelCommand == .setMode(.locked(.modelUsage)), "maps lock model_usage")
expect(VoicePanelCommand(mode: "lock", panelId: "evil_panel").deskPanelCommand == nil, "rejects unknown panelId in panelCommand")
expect(VoicePanelCommand(mode: "lock", panelId: nil).deskPanelCommand == nil, "rejects lock panelCommand without panelId")
expect(VoicePanelCommand(mode: "reboot").deskPanelCommand == nil, "rejects unknown panelCommand mode")
let stageResponses: [(String, DeskPanelCommand?)] = [
    ("\"normal\"", .setStageView(.normal)),
    ("\"posture\"", .setStageView(.posture)),
    ("\"unknown\"", nil),
    ("null", nil),
]
for (rawView, expected) in stageResponses {
    let data = Data("""
    {"id":"stage-command","mode":"stage","stageView":\(rawView),"issuedAt":"2026-12-17T00:00:00.000Z"}
    """.utf8)
    let decoded = try JSONDecoder().decode(VoicePanelCommand.self, from: data)
    expect(decoded.deskPanelCommand == expected, "validates decoded stage view \(rawView)")
}
expect(VoicePanelCommand(mode: "stage").deskPanelCommand == nil, "requires stageView for stage mode")

// 4. Bridge token validation & secure file loading (0600 regular file, no symlinks)
let validHexToken = "0123456789abcdefABCDEF01234567890123456789abcdef0123456789abcdef"
expect(VoiceBridgeToken.validate(validHexToken) == validHexToken, "accepts valid 64-char hex token")
expect(VoiceBridgeToken.validate("  \(validHexToken)\n") == validHexToken, "trims whitespace around valid token")
expect(VoiceBridgeToken.validate("") == nil, "rejects empty token")
expect(VoiceBridgeToken.validate(String(validHexToken.dropLast())) == nil, "rejects 63-char token")
expect(VoiceBridgeToken.validate(validHexToken + "a") == nil, "rejects 65-char token")
expect(VoiceBridgeToken.validate(String(repeating: "g", count: 64)) == nil, "rejects non-hex token")

let tmpTokenDir = FileManager.default.temporaryDirectory
    .appendingPathComponent("ai-desk-voice-token-test-\(UUID().uuidString)", isDirectory: true)
try FileManager.default.createDirectory(at: tmpTokenDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: tmpTokenDir) }

let goodTokenFile = tmpTokenDir.appendingPathComponent("good.token")
try Data("\(validHexToken)\n".utf8).write(to: goodTokenFile)
try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: goodTokenFile.path)
expect(VoiceBridgeToken.load(from: goodTokenFile) == validHexToken, "loads valid 0600 regular token file")

let loosePermFile = tmpTokenDir.appendingPathComponent("loose.token")
try Data(validHexToken.utf8).write(to: loosePermFile)
try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: loosePermFile.path)
expect(VoiceBridgeToken.load(from: loosePermFile) == nil, "rejects token file with 0644 permissions")

let symlinkTokenFile = tmpTokenDir.appendingPathComponent("link.token")
try FileManager.default.createSymbolicLink(at: symlinkTokenFile, withDestinationURL: goodTokenFile)
expect(VoiceBridgeToken.load(from: symlinkTokenFile) == nil, "rejects symlink token file")

let badContentFile = tmpTokenDir.appendingPathComponent("bad.token")
try Data("not-a-valid-hex-token\n".utf8).write(to: badContentFile)
try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: badContentFile.path)
expect(VoiceBridgeToken.load(from: badContentFile) == nil, "rejects 0600 file with non-hex content")

expect(VoiceBridgeToken.load(from: tmpTokenDir) == nil, "rejects directory as token file")
expect(VoiceBridgeToken.load(from: tmpTokenDir.appendingPathComponent("missing.token")) == nil, "rejects missing token file")

// 5. Loopback request builder (Authorization Bearer, no Origin header)
let stateReq = try VoiceAPIRequestBuilder.stateRequest(
    origin: defaults.origin,
    token: validHexToken,
    payload: statePayloadActive
)
expect(stateReq.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice/state", "builds loopback voice state URL")
expect(stateReq.httpMethod == "POST", "uses POST for voice state")
expect(stateReq.value(forHTTPHeaderField: "Authorization") == "Bearer \(validHexToken)", "sets Bearer bridge token")
expect(stateReq.value(forHTTPHeaderField: "Origin") == nil, "omits Origin header for native bridge request")

let publishedState = try JSONSerialization.jsonObject(with: stateReq.httpBody!) as? [String: Any]
expect(publishedState?["liveTranscript"] as? String == "现在有什么任务", "publishes a normal native subtitle")
expect(VoiceEndpointTimings.transcriptThrottleMilliseconds == 250, "keeps the normal incremental subtitle interval")

func subtitlePayload(_ transcript: String?, privacy: VoiceCapturePrivacy) throws -> [String: Any]? {
    let payload = VoiceStateUpdateRequest(
        state: .listening, wakeWordEnabled: true, wakeWord: "你好小桌",
        micPermission: .granted, speechPermission: .granted, inputDeviceName: nil,
        liveTranscript: privacy.publicTranscript(transcript), reason: nil
    )
    let request = try VoiceAPIRequestBuilder.stateRequest(origin: defaults.origin, token: validHexToken, payload: payload)
    return try JSONSerialization.jsonObject(with: request.httpBody!) as? [String: Any]
}

var capturePrivacy = VoiceCapturePrivacy()
capturePrivacy.begin(memo: false)
for subtitle in ["帮我看", "帮我看现在的任务"] {
    capturePrivacy.observe(subtitle)
    let payload = try subtitlePayload(subtitle, privacy: capturePrivacy)
    expect(payload?["liveTranscript"] as? String == subtitle, "retains ordinary recognition revisions")
}
for revision in ["  记一条备忘：私密内容", "去掉口令后的私密内容"] {
    capturePrivacy.observe(revision)
    let payload = try subtitlePayload(revision, privacy: capturePrivacy)
    expect(payload?["liveTranscript"] is NSNull, "hides the command and its later recognition revisions")
    expect(capturePrivacy.heardMemoCommand, "blocks a memo revision from the ordinary turn")
}
capturePrivacy.stateChanged(to: .listening)
expect(capturePrivacy.heardMemoCommand, "retains the memo latch through listening restarts")
capturePrivacy.stateChanged(to: .idle)
capturePrivacy.begin(memo: false)
let nextSubtitle = try subtitlePayload("下一轮普通字幕", privacy: capturePrivacy)
expect(nextSubtitle?["liveTranscript"] as? String == "下一轮普通字幕", "restores subtitles after leaving listening")
capturePrivacy.stateChanged(to: .speaking)
capturePrivacy.begin(memo: true)
let privateSubtitle = try subtitlePayload("尚未识别出口令的私密内容", privacy: capturePrivacy)
expect(privateSubtitle?["liveTranscript"] is NSNull, "hides all dedicated memo recognition")

expect(VoiceMemoCapture.matches("  记一条备忘：私密内容"), "recognizes the explicit memo prefix")
let spokenMemo = try VoiceMemoCapture.body("记一条备忘：私密内容。")
expect(spokenMemo == "私密内容。", "removes the command and retains final punctuation")
expect((try? VoiceMemoCapture.body("记录一条备忘")) == nil, "private capture requires the exact command")
expect((try? VoiceMemoCapture.body("记一条备忘：")) == nil, "requires a body after the command")
let maxSpokenBody = String(repeating: "字", count: VoiceMemoCapture.maxTranscriptCharacters - "记一条备忘：".count)
let maxSpokenMemo = try VoiceMemoCapture.body("记一条备忘：" + maxSpokenBody)
expect(maxSpokenMemo == maxSpokenBody, "accepts the entire body at the spoken transcript limit")
do {
    _ = try VoiceMemoCapture.body("记一条备忘：" + maxSpokenBody + " 字")
    expect(false, "rejects an overlong spoken memo without truncating it")
} catch VoiceAPIError.textTooLong {
    expect(true, "rejects an overlong spoken memo without truncating it")
}
expect(VoiceMemoCapture.status("memo_submitting") == "正在录入备忘草稿…", "displays a generic draft submission status")
expect(VoiceMemoCapture.status("memo_capture_too_long") == "口述备忘太长，请分段录入", "shows the native transcript limit failure")

let memoRequest = try VoiceAPIRequestBuilder.memoDraftRequest(origin: defaults.origin, token: validHexToken, body: "私密内容")
expect(memoRequest.url?.absoluteString == "http://127.0.0.1:4170/api/v1/memos/voice", "memo uses the private loopback draft route")
expect(memoRequest.value(forHTTPHeaderField: "Origin") == nil, "uses native authentication only")
expect(memoRequest.value(forHTTPHeaderField: "Authorization") == "Bearer \(validHexToken)", "authenticates draft submission")
let memoPayload = try JSONDecoder().decode([String: String].self, from: memoRequest.httpBody!)
expect(memoPayload == ["body": "私密内容"], "memo request carries only the private draft body")
let maxMemoBody = String(repeating: "😀", count: VoiceMemoCapture.maxBodyBytes / 4)
_ = try VoiceAPIRequestBuilder.memoDraftRequest(origin: defaults.origin, token: validHexToken, body: maxMemoBody)
do {
    _ = try VoiceAPIRequestBuilder.memoDraftRequest(origin: defaults.origin, token: validHexToken, body: maxMemoBody + "字")
    expect(false, "rejects a draft body beyond the server UTF-8 byte limit")
} catch VoiceAPIError.textTooLong {
    expect(true, "rejects a draft body beyond the server UTF-8 byte limit")
}

let turnURLReq = try VoiceAPIRequestBuilder.turnRequest(
    origin: defaults.origin,
    token: validHexToken,
    payload: VoiceTurnRequest(text: "  你好\n世界  ", source: .hotkey, homeReceipts: true)
)
expect(turnURLReq.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice/turn", "builds loopback voice turn URL")
expect(turnURLReq.value(forHTTPHeaderField: "Origin") == nil, "omits Origin header for voice turn")
let encodedTurn = try JSONDecoder().decode(VoiceTurnRequest.self, from: turnURLReq.httpBody!)
expect(encodedTurn.homeReceipts == true, "voice turn keeps the separate home receipt capability")
let homeReceiptID = UUID()
let homeReceiptRequest = try VoiceAPIRequestBuilder.buildHomeReceiptRequest(
    origin: defaults.origin, id: homeReceiptID, token: validHexToken
)
expect(homeReceiptRequest.url?.path == "/api/v1/voice/home-receipts/\(homeReceiptID.uuidString.lowercased())",
       "home receipt lookup stays on the native loopback route")
expect(homeReceiptRequest.value(forHTTPHeaderField: "Authorization") == "Bearer \(validHexToken)",
       "home receipt lookup uses the local bridge token")
var rejectedBadToken = false
do {
    _ = try VoiceAPIRequestBuilder.turnRequest(
        origin: defaults.origin,
        token: "bad",
        payload: VoiceTurnRequest(text: "你好", source: .hotkey)
    )
} catch VoiceAPIError.invalidToken {
    rejectedBadToken = true
}
expect(rejectedBadToken, "rejects invalid token in VoiceAPIRequestBuilder")

// 6. Text cleaning and honest standby status resolution
expect(VoiceTextCleaner.clean("  你好\u{0000}\t世界 \n ") == "你好 世界", "cleans control characters and collapses whitespace")

let notDeterminedStatus = VoiceStatusResolver.resolveStandby(
    wakeWordEnabled: true,
    micPermission: .notDetermined,
    speechPermission: .notDetermined,
    recognizerAvailable: true
)
expect(notDeterminedStatus.state == .unavailable, "does not pretend idle when permission is not_determined")
expect(
    VoiceStatusResolver.menuStatusTitle(
        state: notDeterminedStatus.state,
        wakeWord: "你好小桌",
        micPermission: .notDetermined,
        speechPermission: .notDetermined,
        reason: notDeterminedStatus.reason
    ) == "状态：等待麦克风授权",
    "shows honest waiting-for-permission status title"
)

let deniedStatus = VoiceStatusResolver.resolveStandby(
    wakeWordEnabled: true,
    micPermission: .denied,
    speechPermission: .granted,
    recognizerAvailable: true
)
expect(deniedStatus.state == .unavailable && deniedStatus.reason == "麦克风权限被拒绝", "reports denied mic permission honestly")

let mutedStatus = VoiceStatusResolver.resolveStandby(
    wakeWordEnabled: false,
    micPermission: .granted,
    speechPermission: .granted,
    recognizerAvailable: true
)
expect(mutedStatus.state == .muted, "resolves muted when wakeWordEnabled is false")

let readyStatus = VoiceStatusResolver.resolveStandby(
    wakeWordEnabled: true,
    micPermission: .granted,
    speechPermission: .granted,
    recognizerAvailable: true,
    hasInputDevice: true
)
expect(readyStatus.state == .idle && readyStatus.reason == nil, "resolves idle when permissions, recognizer, and input device are ready")

// Homophone wake words & repeated address stripping
if let m = VoiceWakeMatcher.match(transcript: "你好小桌，小猪，今天天气怎么样") {
    expect(m.matchedWord == "你好小桌", "matched primary wake word")
    expect(m.remainder == "今天天气怎么样", "strips repeated homophone address prefix")
} else {
    expect(false, "expected repeated homophone wake match")
}

if let m = VoiceWakeMatcher.match(transcript: "你好小猪查一下上海天气") {
    expect(m.matchedWord == "你好小猪", "matches zh-CN ASR homophone 小猪")
    expect(m.remainder == "查一下上海天气", "extracts remainder after homophone wake word")
} else {
    expect(false, "expected homophone 小猪 wake match")
}

expect(VoiceTextCleaner.isNoiseFragment("小"), "single char 小 is treated as noise fragment")
expect(VoiceTextCleaner.isNoiseFragment("嗯。"), "single filler 嗯 is treated as noise fragment")
expect(!VoiceTextCleaner.isNoiseFragment("你好"), "two-char greeting is not noise")
expect(!VoiceTextCleaner.isNoiseFragment("开灯"), "two-char command is not noise")
expect(VoiceTextCleaner.isDismissalPhrase("再见"), "dismissal phrase ends follow-up window")
expect(VoiceTextCleaner.isDismissalPhrase("好了没事了"), "没事了 ends follow-up window")
expect(!VoiceTextCleaner.isDismissalPhrase("今天上海天气怎么样"), "normal question keeps follow-up window")
for text in [
    "再见", "拜拜", "退下", "小周，先退下啦", "小桌，请你结束对话吧！", "结束聊天", "停止对话",
    "关闭对话", "退出对话", "取消对话", "不用听了", "别听了", "不要听了", "停止聆听", "关闭聆听",
    "没事了", "没别的事", "没什么事", "不用了", "不需要了", "闭嘴", "先这样", "谢谢没事",
    "好的没你啥事儿了你", "没你啥事", "没啥事了", "没你什么事",
    "好的，小卓，你可以去休息吧", "休息吧", "先休息", "关闭", "关掉", "退出", "结束", "算了", "小桌，好了吧", "没事",
] {
    expect(VoiceTextCleaner.isDismissalPhrase(text), "dismisses completed utterance \(text)")
}
for text in [
    "今天没啥事帮我打开灯", "没啥事的话提醒我散步", "他说没你什么事吗", "没你啥事是什么意思",
    "关闭灯光", "关闭视觉感知", "关闭客厅灯", "关掉空调", "关闭姿态仪", "退出写作业模式",
    "关闭坐姿监测", "关闭监控", "开始休息", "开始休息吧", "我要休息一下", "结束休息",
    "帮我查一下关闭的PR", "请你先帮我关闭然后重新打开卧室的灯",
] {
    expect(!VoiceTextCleaner.isDismissalPhrase(text), "leaves completed command intact \(text)")
    expect(!VoiceTextCleaner.isImmediateDismissalPhrase(text), "leaves partial command intact \(text)")
}
for text in [
    "退下", "先退下", "小桌，好了，请结束对话吧。", "结束聊天", "停止对话", "关闭对话",
    "退出对话", "取消对话", "不用听了", "别听了", "不要听了", "停止聆听", "关闭聆听",
    "再见", "拜拜", "闭嘴", "没事了", "没别的事", "不用了",
] {
    expect(VoiceTextCleaner.isImmediateDismissalPhrase(text), "dismisses decisive partial utterance \(text)")
}
for text in ["关闭", "关掉", "退出", "结束", "算了", "好了", "没事", "请你关闭", "不用", "结束对", "退下是什么意思"] {
    expect(!VoiceTextCleaner.isImmediateDismissalPhrase(text), "waits for endpoint on ambiguous partial \(text)")
}

// 7. V1.1-06 homophone wake words (小周/小酌/小洲), VoiceTtsVoice, and Edge TTS/wake-audio request builders
expect(
    VoiceWakeMatcher.match(transcript: "你好小周") == VoiceWakeMatch(matchedWord: "你好小周", remainder: ""),
    "matches homophone wake word 你好小周"
)
expect(
    VoiceWakeMatcher.match(transcript: "小周小周，今天天气怎么样") == VoiceWakeMatch(matchedWord: "小周小周", remainder: "今天天气怎么样"),
    "matches homophone wake word 小周小周 with remainder"
)
expect(
    VoiceWakeMatcher.match(transcript: "嘿小周，帮我看下状态") == VoiceWakeMatch(matchedWord: "嘿小周", remainder: "帮我看下状态"),
    "matches homophone wake word 嘿小周 with remainder"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小酌，查一下任务") == VoiceWakeMatch(matchedWord: "你好小酌", remainder: "查一下任务"),
    "matches homophone wake word 你好小酌"
)
expect(
    VoiceWakeMatcher.match(transcript: "小酌小酌") == VoiceWakeMatch(matchedWord: "小酌小酌", remainder: ""),
    "matches homophone wake word 小酌小酌"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小洲，现在几点了") == VoiceWakeMatch(matchedWord: "你好小洲", remainder: "现在几点了"),
    "matches homophone wake word 你好小洲"
)
expect(
    VoiceWakeMatcher.match(transcript: "小洲小洲") == VoiceWakeMatch(matchedWord: "小洲小洲", remainder: ""),
    "matches homophone wake word 小洲小洲"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌，小周，今天天气") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: "今天天气"),
    "strips repeated homophone prefix 小周 from remainder"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌，小周小周，今天天气") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: "今天天气"),
    "strips repeated homophone prefix 小周小周 from remainder"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌，小酌，今天天气") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: "今天天气"),
    "strips repeated homophone prefix 小酌 from remainder"
)
expect(
    VoiceWakeMatcher.match(transcript: "你好小桌，小洲，今天天气") == VoiceWakeMatch(matchedWord: "你好小桌", remainder: "今天天气"),
    "strips repeated homophone prefix 小洲 from remainder"
)
expect(VoiceTextCleaner.isNoiseFragment("周"), "single char 周 is treated as noise fragment")
expect(VoiceTextCleaner.isNoiseFragment("酌"), "single char 酌 is treated as noise fragment")
expect(VoiceTextCleaner.isNoiseFragment("洲"), "single char 洲 is treated as noise fragment")

expect(VoiceTtsVoice.allCases == [.xiaoxiao, .yunxi], "VoiceTtsVoice lists xiaoxiao then yunxi")
expect(VoiceTtsVoice.xiaoxiao.rawValue == "zh-CN-XiaoxiaoNeural", "xiaoxiao rawValue matches Edge Neural voice ID")
expect(VoiceTtsVoice.xiaoxiao.displayName == "晓晓（自然女声）", "xiaoxiao displayName matches spec")
expect(VoiceTtsVoice.yunxi.rawValue == "zh-CN-YunxiNeural", "yunxi rawValue matches Edge Neural voice ID")
expect(VoiceTtsVoice.yunxi.displayName == "云希（温暖男声）", "yunxi displayName matches spec")

let snapshotWithYunxi = try JSONDecoder().decode(
    VoiceSnapshotSummary.self,
    from: Data(#"{"state":"idle","ttsVoice":"zh-CN-YunxiNeural","memoryCount":3}"#.utf8)
)
expect(snapshotWithYunxi.ttsVoice == .yunxi, "decodes ttsVoice from VoiceSnapshot JSON")
let snapshotWithUnknownVoice = try JSONDecoder().decode(
    VoiceSnapshotSummary.self,
    from: Data(#"{"state":"idle","ttsVoice":"zh-CN-UnknownNeural"}"#.utf8)
)
expect(snapshotWithUnknownVoice.ttsVoice == nil, "ignores unknown ttsVoice without failing decode")
expect(snapshotWithYunxi.wakePlaybackVoice == .edge(.yunxi), "older snapshots use the configured neural voice")
for (json, expected) in [
    (#"{"ttsVoice":"zh-CN-XiaoxiaoNeural","wakeTtsVoice":"zh-CN-YunxiNeural"}"#, VoiceTurnPlaybackVoice.edge(.yunxi)),
    (#"{"ttsVoice":"zh-CN-XiaoxiaoNeural","wakeTtsVoice":"macos"}"#, .local),
    (#"{"ttsVoice":"zh-CN-YunxiNeural","deskPreferences":{"roles":{"other":{"voice":"macos"}}}}"#, .local),
    (#"{"ttsVoice":"zh-CN-YunxiNeural","deskPreferences":{"roles":{"other":{"voice":"zh-CN-XiaoxiaoNeural"}}}}"#, .edge(.yunxi)),
    (#"{"wakeTtsVoice":"unknown"}"#, .local),
] {
    let snapshot = try JSONDecoder().decode(VoiceSnapshotSummary.self, from: Data(json.utf8))
    expect(snapshot.wakePlaybackVoice == expected, "resolves the configured wake voice from the snapshot")
}
let wakeAudioRequest = try VoiceAPIRequestBuilder.buildWakeAudioRequest(origin: defaults.origin, voice: .yunxi)
expect(wakeAudioRequest.url?.absoluteString
       == "http://127.0.0.1:4170/api/v1/voice/wake-audio?index=1&voice=zh-CN-YunxiNeural",
       "downloads the fixed phrase for the selected voice")
expect(wakeAudioRequest.httpMethod == "GET" && wakeAudioRequest.httpBody == nil
       && wakeAudioRequest.value(forHTTPHeaderField: "Authorization") == nil,
       "wake prefetch has no transcript, request body or token")


for (payloadRoleVoice, expectedVoice) in [
    ("macos", VoiceTurnPlaybackVoice.local),
    ("zh-CN-XiaoxiaoNeural", .edge(.xiaoxiao)),
    ("zh-CN-YunxiNeural", .edge(.yunxi)),
    ("future-voice", .edge(nil)),
    (nil, .edge(nil))
] {
    var payload: [String: Any] = ["ok": true, "replyText": "回复", "speechText": "播报"]
    if let payloadRoleVoice { payload["roleVoice"] = payloadRoleVoice }
    let response = try JSONDecoder().decode(VoiceTurnResponse.self, from: JSONSerialization.data(withJSONObject: payload))
    expect(response.playbackVoice == expectedVoice, "uses the same turn's supported voice or the legacy server default")
}

let ttsReq = try VoiceAPIRequestBuilder.buildTtsRequest(
    origin: defaults.origin,
    text: "  你好，今天天气晴朗\n  ",
    voice: .yunxi,
    token: validHexToken
)
expect(ttsReq.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice/tts", "builds loopback TTS URL")
expect(ttsReq.httpMethod == "POST", "uses POST for TTS request")
expect(ttsReq.timeoutInterval == 7.5, "sets 7.5s timeout for TTS request")
expect(ttsReq.value(forHTTPHeaderField: "Authorization") == "Bearer \(validHexToken)", "sets Bearer token on TTS request")
expect(ttsReq.value(forHTTPHeaderField: "Origin") == nil, "omits Origin header on TTS request")
expect(ttsReq.value(forHTTPHeaderField: "Accept") == "audio/mpeg", "sets audio/mpeg Accept on TTS request")
let ttsBody = try JSONSerialization.jsonObject(with: ttsReq.httpBody ?? Data()) as? [String: Any]
expect(ttsBody?["text"] as? String == "你好，今天天气晴朗", "cleans TTS text payload")
expect(ttsBody?["voice"] as? String == "zh-CN-YunxiNeural", "encodes explicit voice in TTS payload")

let ttsDefaultVoiceReq = try VoiceAPIRequestBuilder.buildTtsRequest(
    origin: envConfig.origin,
    text: "测试默认音色",
    voice: nil,
    token: validHexToken
)
expect(ttsDefaultVoiceReq.url?.absoluteString == "http://localhost:4171/api/v1/voice/tts", "uses configured loopback origin for TTS")
let ttsDefaultBody = try JSONSerialization.jsonObject(with: ttsDefaultVoiceReq.httpBody ?? Data()) as? [String: Any]
expect(ttsDefaultBody?["voice"] == nil, "omits voice field when nil in TTS payload")

var rejectedEmptyTts = false
do {
    _ = try VoiceAPIRequestBuilder.buildTtsRequest(
        origin: defaults.origin,
        text: "   \n\t ",
        voice: .xiaoxiao,
        token: validHexToken
    )
} catch VoiceAPIError.emptyText {
    rejectedEmptyTts = true
}
expect(rejectedEmptyTts, "rejects empty text in buildTtsRequest")

var rejectedBadTtsToken = false
do {
    _ = try VoiceAPIRequestBuilder.buildTtsRequest(
        origin: defaults.origin,
        text: "你好",
        voice: .xiaoxiao,
        token: "invalid-token"
    )
} catch VoiceAPIError.invalidToken {
    rejectedBadTtsToken = true
}
expect(rejectedBadTtsToken, "rejects invalid token in buildTtsRequest")

let settingsReq = try VoiceAPIRequestBuilder.buildVoiceSettingsRequest(
    origin: defaults.origin,
    voice: .yunxi,
    token: validHexToken
)
expect(settingsReq.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice/settings", "builds loopback voice settings URL")
expect(settingsReq.httpMethod == "POST", "uses POST for voice settings request")
expect(settingsReq.value(forHTTPHeaderField: "Authorization") == "Bearer \(validHexToken)", "sets Bearer token on voice settings request")
expect(settingsReq.value(forHTTPHeaderField: "Origin") == nil, "omits Origin header on voice settings request")
let settingsBody = try JSONSerialization.jsonObject(with: settingsReq.httpBody ?? Data()) as? [String: Any]
expect(settingsBody?["ttsVoice"] as? String == "zh-CN-YunxiNeural", "encodes ttsVoice in settings payload")

var rejectedBadSettingsToken = false
do {
    _ = try VoiceAPIRequestBuilder.buildVoiceSettingsRequest(
        origin: defaults.origin,
        voice: .xiaoxiao,
        token: "short"
    )
} catch VoiceAPIError.invalidToken {
    rejectedBadSettingsToken = true
}
expect(rejectedBadSettingsToken, "rejects invalid token in buildVoiceSettingsRequest")

let snapshotReq = try VoiceAPIRequestBuilder.buildVoiceSnapshotRequest(origin: defaults.origin)
expect(snapshotReq.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice", "builds loopback voice snapshot URL")
expect(snapshotReq.httpMethod == "GET", "uses GET for voice snapshot request")
expect(snapshotReq.value(forHTTPHeaderField: "Origin") == nil, "omits Origin header on voice snapshot request")
expect(snapshotReq.value(forHTTPHeaderField: "Authorization") == nil, "omits Authorization on GET voice snapshot request")
expect(VoiceEndpointTimings.wakeCommandGraceMilliseconds == 280 && VoiceEndpointTimings.noSpeechTimeoutSeconds == 8,
       "provides a short wake-word grace period and one bounded listening window")

let reminderList = try JSONDecoder().decode(VoiceReminderListResponse.self, from: Data("""
    {
      "reminders": [{"id":"reminder-1","kind":"reminder","label":"喝水",
        "fireAt":"2026-12-03T09:30:00.000Z","status":"scheduled","ringCount":0,"maxRepeats":10,
        "repeatIntervalSec":15,"nextRingAt":null,"createdAt":"2026-12-03T09:00:00.000Z"}],
      "ringing": [{"id":"alarm-1","kind":"alarm","label":"起床",
        "fireAt":"2026-12-03T09:00:00.000Z","status":"ringing","ringCount":2,"maxRepeats":10,
        "repeatIntervalSec":15,"nextRingAt":"2026-12-03T09:00:30.000Z","ackReason":null},
        {"id":"reminder-2","kind":"reminder","label":"开会","fireAt":"2026-12-03T09:00:15.000Z",
        "status":"ringing","ringCount":1,"maxRepeats":1,"repeatIntervalSec":5,
        "nextRingAt":"2026-12-03T09:00:20.000Z"}],
      "scheduledCount": 1
    }
    """.utf8))
expect(reminderList.scheduledCount == 1, "decodes the server scheduled count")
expect(reminderList.reminders.count == 1 && reminderList.reminders.first?.nextRingAt == nil, "decodes null next ring time and ignores full-record metadata")
expect(reminderList.ringing.map(\.id) == ["alarm-1", "reminder-2"], "preserves the server ringing order")
let alarmRoundTwo = VoiceReminderItem(
    id: "alarm-1", kind: .alarm, label: "起床", fireAt: "2026-12-03T09:00:00.000Z", status: "ringing",
    ringCount: 2, maxRepeats: 10, repeatIntervalSec: 15, nextRingAt: "2026-12-03T09:00:30.000Z"
)
expect(reminderList.ringing.first == alarmRoundTwo, "decodes all reminder item fields")
let encodedAlarm = try JSONEncoder().encode(alarmRoundTwo)
let decodedAlarm = try JSONDecoder().decode(VoiceReminderItem.self, from: encodedAlarm)
expect(decodedAlarm == alarmRoundTwo, "round trips reminder items")
let emptyReminders = try JSONDecoder().decode(
    VoiceReminderListResponse.self,
    from: Data(#"{"reminders":[],"ringing":[],"scheduledCount":0}"#.utf8)
)
expect(emptyReminders.ringing.isEmpty && emptyReminders.scheduledCount == 0, "decodes an explicitly empty reminder snapshot")

let alarmRoundOne = VoiceReminderItem(
    id: "alarm-1", kind: .alarm, label: "起床", fireAt: alarmRoundTwo.fireAt, status: "ringing",
    ringCount: 1, maxRepeats: 10, repeatIntervalSec: 15, nextRingAt: "2026-12-03T09:00:15.000Z"
)
let reminderRoundTwo = VoiceReminderItem(
    id: "reminder-2", kind: .reminder, label: "开会", fireAt: "2026-12-03T09:00:15.000Z", status: "ringing",
    ringCount: 2, maxRepeats: 10, repeatIntervalSec: 15, nextRingAt: "2026-12-03T09:00:45.000Z"
)
expect(VoiceReminderSpeech.speechText(for: alarmRoundOne) == "闹钟时间到了，起床。", "announces an alarm's first round")
expect(VoiceReminderSpeech.speechText(for: alarmRoundTwo) == "第2次提醒，闹钟时间到了，起床。", "announces a repeated alarm")
expect(reminderList.ringing.last.map(VoiceReminderSpeech.speechText(for:)) == "时间到了，提醒你：开会。", "announces a reminder's first round")
expect(VoiceReminderSpeech.speechText(for: reminderRoundTwo) == "第2次提醒，开会。", "announces a repeated reminder")

for transcript in [
    "知道了", "我知道了，马上来", "好 的！", "好吧", "好滴", "我收、到啦", "停下", "停止", "别响了", "别叫了",
    "不要响了", "关掉", "关闭", "取消", "闭嘴", "我醒了", "醒了", "起来了", "行了", "嗯嗯",
    "Okay, I'm up.", "please STOP now", "Dismiss this", "GOT IT!", "Got，it", "请 stop 一下",
] {
    expect(VoiceReminderAckMatcher.match(transcript: transcript) == .strong, "strong-acknowledges \(transcript)")
    expect(VoiceReminderAckMatcher.isAcknowledge(transcript: transcript), "acknowledges \(transcript)")
}
for transcript in ["嗯。", "停一下", "好呀！", "行", "停", "好", "… OK! "] {
    expect(VoiceReminderAckMatcher.match(transcript: transcript) == .short, "short-acknowledges \(transcript)")
    expect(VoiceReminderAckMatcher.isAcknowledge(transcript: transcript), "acknowledges \(transcript)")
}
for transcript in [
    "", " ？！ ", "你好", "你好小", "你好呀", "不好", "不行", "停车", "银行",
    "今天天气真好", "停在门口等我", "你最近还行吗", "嗯今天早上还下雨", "OK sure", "ok2", "_ok",
    "book", "smoke", "okapi", "stopped", "unstoppable", "nonstop", "stop2", "_stop", "dismissing", "okayish", "forgot it", "got item",
] {
    expect(VoiceReminderAckMatcher.match(transcript: transcript) == .none, "ignores background or wake prefix \(transcript)")
    expect(!VoiceReminderAckMatcher.isAcknowledge(transcript: transcript), "ignores background speech \(transcript)")
}

var reminderDeduplicator = VoiceReminderDeduplicator()
expect(reminderDeduplicator.shouldPlay(id: "alarm-1", ringCount: 1), "allows an alarm's first round")
expect(reminderDeduplicator.lastPlayedKey == "alarm-1:1", "records the reminder id and round")
expect(!reminderDeduplicator.shouldPlay(id: "alarm-1", ringCount: 1), "blocks the same reminder round")
expect(reminderDeduplicator.shouldPlay(id: "alarm-1", ringCount: 2), "allows the next round immediately")
expect(reminderDeduplicator.shouldPlay(id: "reminder-2", ringCount: 1), "allows another reminder's first round")
expect(!reminderDeduplicator.shouldPlay(id: "alarm-1", ringCount: 2), "blocks a played round after switching reminders")
expect(!reminderDeduplicator.shouldPlay(id: "alarm-1", ringCount: 1), "blocks a replayed older round")
expect(reminderDeduplicator.lastPlayedKey == "reminder-2:1", "duplicates do not change the last played key")
reminderDeduplicator.reset()
expect(reminderDeduplicator.lastPlayedKey == nil, "clears the last played key on reset")
expect(reminderDeduplicator.shouldPlay(id: "alarm-1", ringCount: 1), "allows the first round again after reset")
expect(VoiceEndpointTimings.postReminderEchoGuardMilliseconds == 200, "uses a 200ms echo guard after a reminder")
expect(VoiceEndpointTimings.postSpeechEchoGuardMilliseconds == 180, "uses a 180ms echo guard with warm audio engine")
expect(VoiceEndpointTimings.normalRestartDelayMilliseconds == 20, "restarts clean idle recognition without a 250ms deaf gap")

let reminderPoll = try VoiceAPIRequestBuilder.buildReminderListRequest(origin: envConfig.origin)
expect(reminderPoll.url?.absoluteString == "http://localhost:4171/api/v1/voice/reminders", "polls reminders at the configured loopback origin")
expect(reminderPoll.httpMethod == "GET" && reminderPoll.timeoutInterval == 1, "uses bounded GET requests to poll reminders")
expect(reminderPoll.value(forHTTPHeaderField: "Authorization") == nil && reminderPoll.value(forHTTPHeaderField: "Origin") == nil, "omits write headers from reminder polling")
for reason in ["wake_word", "voice_ack", "menu"] {
    let ack = try VoiceAPIRequestBuilder.buildReminderAckRequest(origin: defaults.origin, reason: reason, token: validHexToken)
    expect(ack.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice/reminders/ack-all", "acknowledges all current reminders over loopback")
    expect(ack.httpMethod == "POST" && ack.value(forHTTPHeaderField: "Authorization") == "Bearer \(validHexToken)", "authenticates native reminder acknowledgement")
    expect(ack.value(forHTTPHeaderField: "Origin") == nil, "omits Origin for native reminder acknowledgement")
    let body = try JSONDecoder().decode([String: String].self, from: ack.httpBody ?? Data())
    expect(body == ["reason": reason], "sends the reminder acknowledgement reason \(reason)")
}
var rejectedBadReminderToken = false
do {
    _ = try VoiceAPIRequestBuilder.buildReminderAckRequest(origin: defaults.origin, reason: "menu", token: "short")
} catch VoiceAPIError.invalidToken {
    rejectedBadReminderToken = true
}
expect(rejectedBadReminderToken, "rejects an invalid reminder bridge token")

expect(VoiceEndpointTimings.silenceSubmitSeconds == 1.55 && VoiceEndpointTimings.shortFragmentSubmitSeconds == 2.0
       && VoiceEndpointTimings.maxListeningSeconds == 25, "uses separate endpoint deadlines for complete phrases and fragments")
expect(VoiceEndpointTimings.submissionDelay(for: "客厅现在多少度") == 0.95, "ends a complete short question sooner")
expect(VoiceEndpointTimings.submissionDelay(for: "把客厅的空调") == 1.55, "gives incomplete requests time to continue")
expect(VoiceEndpointTimings.submissionDelay(for: "空调") == 2.0, "preserves the short fragment window")
let splitReply = VoiceReplyParts.split("客厅空调已开启。现在可以查看设备的实时温度和设定温度。")
expect(splitReply.first == "客厅空调已开启。" && splitReply.remainder == "现在可以查看设备的实时温度和设定温度。",
       "splits a reply at the first complete sentence without losing any text")
expect(VoiceReplyParts.split("当前温度 26.5 度。运行中。").remainder == nil,
       "preserves decimals and does not split off a very short tail")
expect(VoiceEndpointTimings.playbackPauseLimitSeconds == 60, "bounds unattended playback pause")
let playbackCommands: [(String, VoicePlaybackCommand)] = [
    ("小桌闭嘴", .stop), ("小桌，立即闭嘴", .stop), ("小桌，停止说话！", .stop), ("小桌，请别说了", .stop),
    ("小桌别说", .stop), ("小桌暂停", .pause), ("小桌暂停回复说话", .pause), ("小桌继续", .resume),
    ("小桌，你闭嘴", .stop), ("小桌别说了吧", .stop), ("小桌停", .stop),
]
expect(VoiceEndpointTimings.followUpListeningSeconds >= 8, "default visible reply has a full follow-up listening window")
expect(VoicePlaybackCommand.match("小桌，听我说") == .takeTurn, "explicit playback interruption opens a listening turn")
expect(VoicePlaybackCommand.match("你好小桌，我来说") == .takeTurn, "greeted explicit playback interruption works")
expect(VoicePlaybackCommand.match("小桌听我说现在几点") == nil, "an utterance mixed with a request does not trigger as a playback control")
expect(VoicePlaybackCommand.match("小桌听我说", replyText: "播报期间可以说小桌，听我说。") == nil, "the assistant cannot interrupt itself with its instructions")
expect(VoicePlaybackCommand.match("你好小桌听我说", replyText: "播报期间可以说小桌，听我说。") == nil, "greeting insertion cannot bypass reply echo protection")
expect(VoicePlaybackCommand.match("小桌听我说", replyText: "第二段：小桌，请听我说。") == nil,
       "a polite interruption in any reply segment is filtered")
expect(VoicePlaybackCommand.match("小桌听我说", audibleText: "接下来是重点", replyText: "小桌你来听。小桌请你让我说。") == nil,
       "a delayed callback after the current segment changes still checks the whole reply")
let automaticFollowUpStart = ContinuousClock.now
let automaticFollowUpDeadline = automaticFollowUpStart.advanced(by: .seconds(VoiceEndpointTimings.followUpListeningSeconds))
expect(VoiceListeningInterruption.resolve(command: nil, wakeDeadline: automaticFollowUpDeadline,
       now: automaticFollowUpDeadline.advanced(by: .milliseconds(-1))) == .resumeWakeCapture,
       "empty recognition inside the follow-up window can recover")
expect(VoiceListeningInterruption.resolve(command: nil, wakeDeadline: automaticFollowUpDeadline,
       now: automaticFollowUpDeadline) == .finishWithoutCommand,
       "empty recognition at the original follow-up deadline does not reopen capture")
for (text, command) in playbackCommands {
    expect(VoicePlaybackCommand.match(text) == command, "handles playback command \(text)")
}
for text in ["退下", "先退下", "结束对话", "结束聊天", "停止对话", "关闭对话", "退出对话", "取消对话"] {
    expect(VoicePlaybackCommand.match("小桌，\(text)吧！") == .stop, "stops playback for \(text)")
}
for text in [
    "闭嘴", "暂停", "继续", "别说了", "你好小桌闭嘴", "AI Desk恢复播报", "小桌不要闭嘴", "小桌暂停滚动",
    "小桌暂停音乐", "小桌停止说话是什么意思", "请继续", "客厅灯关掉", "小桌",
] {
    expect(VoicePlaybackCommand.match(text) == nil, "ignores non-playback command \(text)")
}

let configuredWake = VoiceWakeMatcher.defaultWakeWords
expect(VoiceWakeMatcher.matchAddress(transcript: "小桌", wakeWords: configuredWake)?.remainder == "", "recognizes the name alone")
expect(VoiceWakeMatcher.matchAddress(transcript: "小桌，客厅几度", wakeWords: configuredWake)?.remainder == "客厅几度",
       "keeps a question spoken after the short form of the wake word")
expect(VoiceWakeMatcher.matchAddress(transcript: "擦一下小桌", wakeWords: configuredWake) == nil,
       "ignores a short name occurring inside ordinary speech")
expect(VoiceWakeMatcher.matchAddress(transcript: "你好小桌客厅几度", wakeWords: configuredWake)?.remainder == "客厅几度",
       "keeps a question spoken in the first recognition result")
expect(VoiceWakeMatcher.matchAddress(transcript: "呃，刚才说，你好小桌，现在几点", wakeWords: configuredWake)?.remainder == "现在几点",
       "recognizes a full wake phrase after earlier text in the rolling buffer")
for text in ["小桌子的价格", "小桌面怎么设置", "小桌游推荐", "小桌子，怎么做"] {
    expect(VoiceWakeMatcher.matchAddress(transcript: text, wakeWords: configuredWake) == nil,
           "does not treat the start of a noun as the short wake address")
}
var wakeOnly = VoiceWakeExchange()
func reviseWake(_ transcript: String, exchange: inout VoiceWakeExchange) {
    let match = VoiceWakeMatcher.matchAddress(transcript: transcript, wakeWords: configuredWake, allowNonLeading: false)
    exchange.revise(transcript: transcript, wakeMatch: match)
}

reviseWake("小桌小桌", exchange: &wakeOnly)
expect(wakeOnly.takeAcknowledgement(), "acknowledges a pure wake as the listening session begins")
for transcript in ["小猪小", "小酌", "小猪你好", "你好小", "小桌小卓小", "小猪小猪你好", "小猪小，嗯",
                   "我在，请说", "我在请说，我在请说", "", "嗯"] {
    // A superseded partial might have looked like a real question before the final result.
    reviseWake("小桌小桌，客厅几度", exchange: &wakeOnly)
    expect(wakeOnly.command == "客厅几度", "keeps a legitimate intermediate candidate")
    reviseWake(transcript, exchange: &wakeOnly)
    expect(wakeOnly.command == nil, "latest wake-only or echo revision clears the earlier candidate: \(transcript)")
    expect(!wakeOnly.takeAcknowledgement(), "does not replay acknowledgement after a wake revision")
}
for transcript in ["小酌", "小猪小", "小猪你好"] {
    expect(VoiceWakeMatcher.matchAddress(transcript: transcript, wakeWords: configuredWake)?.remainder == "",
           "accepts a standalone recognizer variant as an address: \(transcript)")
}
expect(VoiceWakeMatcher.matchAddress(transcript: "你好小", wakeWords: configuredWake) == nil,
       "a truncated greeting alone does not start wake capture")
expect(VoiceWakeMatcher.matchAddress(transcript: "小酌", wakeWords: ["早上好"]) == nil,
       "disabled homophone aliases do not wake a customized configuration")
for transcript in ["小猪小，客厅几度", "你好小，客厅几度", "小猪你好，客厅几度"] {
    wakeOnly.revise(transcript: transcript, wakeMatch: nil, includesAcceptedWake: true)
    expect(wakeOnly.command == "客厅几度", "strips a revised wake prefix from the current rolling buffer: \(transcript)")
}
wakeOnly.revise(transcript: "小猪，能吃什么", wakeMatch: nil)
expect(wakeOnly.command == "小猪，能吃什么", "keeps an ordinary noun when a new recognition session starts")
for transcript in ["客厅几度", "我在，请说，客厅几度", "你好小猪，客厅几度", "小桌小桌客厅几度"] {
    reviseWake(transcript, exchange: &wakeOnly)
    expect(wakeOnly.command == "客厅几度", "keeps a question from a separate phrase or continued recognition: \(transcript)")
}
var oneShotWake = VoiceWakeExchange()
reviseWake("你好小桌，查一下状态", exchange: &oneShotWake)
expect(oneShotWake.command == "查一下状态" && !oneShotWake.takeAcknowledgement(),
       "a complete request can proceed without a separate acknowledgement")
reviseWake("查状态", exchange: &oneShotWake)
expect(oneShotWake.command == "查状态", "a revision can omit the accepted address")
reviseWake("小猪小", exchange: &oneShotWake)
expect(oneShotWake.command == nil && oneShotWake.takeAcknowledgement(),
       "a first revision back to wake-only retracts the request and still permits one acknowledgement")

let wakeStartedAt = ContinuousClock.now
var refreshedWake = VoiceWakeExchange(startedAt: wakeStartedAt)
let feedbackEnd = wakeStartedAt.advanced(by: .milliseconds(1_300))
refreshedWake.extendQuietDeadline(from: feedbackEnd)
expect(refreshedWake.quietDeadline == wakeStartedAt.advanced(by: .seconds(8)), "only actual feedback extends the deadline")
expect(refreshedWake.takeAcknowledgement(now: wakeStartedAt), "starts feedback before resetting the quiet window")
refreshedWake.extendQuietDeadline(from: feedbackEnd)
expect(refreshedWake.quietDeadline == feedbackEnd.advanced(by: .seconds(8)), "allows eight full seconds after wake audio")
expect(!refreshedWake.shouldAcknowledge, "refresh never replays the prompt")
refreshedWake.revise(transcript: "查下天气", wakeMatch: nil)
refreshedWake.extendQuietDeadline(from: feedbackEnd.advanced(by: .seconds(1)))
expect(refreshedWake.quietDeadline == feedbackEnd.advanced(by: .seconds(8)), "barge-in keeps the existing deadline")
var interruptedWake = VoiceWakeExchange(startedAt: wakeStartedAt)
let nearWakeDeadline = wakeStartedAt.advanced(by: .milliseconds(7_999))
let wakeDeadline = wakeStartedAt.advanced(by: .seconds(8))
expect(interruptedWake.quietDeadline == wakeDeadline, "anchors the wake timeout to first acceptance")
expect(!interruptedWake.canFallbackToLocal(now: wakeStartedAt), "fallback requires an acknowledgement already started")
expect(interruptedWake.takeAcknowledgement(now: wakeStartedAt), "starts the wake acknowledgement once")
expect(interruptedWake.canFallbackToLocal(now: nearWakeDeadline), "permits local fallback during the active wake window")
expect(!interruptedWake.canFallbackToLocal(now: wakeDeadline), "does not start local fallback at the wake deadline")

reviseWake("你好小桌，客厅几度", exchange: &interruptedWake)
interruptedWake.revise(transcript: nil, wakeMatch: nil)
expect(interruptedWake.command == "客厅几度", "an ASR error without a result preserves the last real revision")
expect(!interruptedWake.canFallbackToLocal(now: wakeStartedAt), "a valid request supersedes wake acknowledgement playback")
expect(VoiceListeningInterruption.resolve(command: interruptedWake.command, wakeDeadline: interruptedWake.quietDeadline,
                                           now: nearWakeDeadline) == .submit,
       "an interruption submits the valid candidate even if ASR supplied no final result")
expect(VoiceListeningInterruption.resolve(command: interruptedWake.command, wakeDeadline: interruptedWake.quietDeadline,
                                           now: wakeDeadline) == .submit,
       "the no-speech deadline never discards a captured request")
reviseWake("书房几度", exchange: &interruptedWake)
expect(interruptedWake.command == "书房几度", "an ASR error carrying a real command still supplies a revision")

for revision in ["", "小猪小", "我在，请说"] {
    reviseWake("客厅几度", exchange: &interruptedWake)
    reviseWake(revision, exchange: &interruptedWake)
    expect(interruptedWake.command == nil, "a real empty, wake-only or echo revision retracts the old command: \(revision)")
    expect(VoiceListeningInterruption.resolve(command: interruptedWake.command, wakeDeadline: interruptedWake.quietDeadline,
                                               now: nearWakeDeadline) == .resumeWakeCapture,
           "a terminal callback without a command recovers capture only during the original wake window")
    expect(!interruptedWake.takeAcknowledgement(now: nearWakeDeadline), "recovering capture never replays the wake acknowledgement")
    expect(interruptedWake.quietDeadline == wakeDeadline, "repeated recovery uses one fixed deadline")
}
expect(VoiceListeningInterruption.resolve(command: nil, wakeDeadline: interruptedWake.quietDeadline,
                                           now: wakeDeadline) == .finishWithoutCommand,
       "capture recovery stops at the original wake deadline")
var expiredWake = VoiceWakeExchange(startedAt: wakeStartedAt)
expect(!expiredWake.takeAcknowledgement(now: wakeDeadline), "does not start a pending acknowledgement after the window expires")
expect(VoiceListeningInterruption.resolve(command: "客厅几度", wakeDeadline: nil, now: wakeStartedAt) == .submit,
       "interrupted hotkey or follow-up capture still submits its command")
expect(VoiceListeningInterruption.resolve(command: "嗯", wakeDeadline: nil, now: wakeStartedAt) == .finishWithoutCommand,
       "an interruption with no usable hotkey or follow-up input ends without a turn")

for (transcript, expected) in [
    ("你好小桌，小猪怎么养", "小猪怎么养"),
    ("小酌一杯怎么样", "小酌一杯怎么样"),
    ("唤醒词你好小桌是什么意思", "唤醒词你好小桌是什么意思"),
    ("小桌子的价格", "小桌子的价格"),
] {
    reviseWake(transcript, exchange: &wakeOnly)
    expect(wakeOnly.command == expected, "preserves a homophone or an embedded address in the question: \(transcript)")
}
expect(VoiceWakeFeedback.ready.rawValue == "我在，请说", "matches the fixed cached audio phrase")
expect(VoiceWakeFeedback.ready.commandText(from: "我在，请说，客厅几度") == "客厅几度", "keeps speech immediately after the ready prompt")
expect(VoiceWakeFeedback.ready.commandText(from: "我在，请说，校准坐姿") == "校准坐姿", "keeps speech immediately after ready prompt for posture calibration")
expect(VoiceWakeFeedback.ready.commandText(from: "我在，请说").isEmpty, "never submits its own ready prompt")
expect(VoiceWakeFeedback.ready.commandText(from: "我在请").isEmpty, "suppresses partial ready prompt prefix")
expect(VoiceWakeFeedback.ready.commandText(from: "在，请").isEmpty, "suppresses truncated inner echo 在，请")
expect(VoiceWakeFeedback.ready.commandText(from: "我在，请说，在请").isEmpty, "suppresses repeated truncated echo 在请 after ready prompt")
expect(VoiceWakeFeedback.ready.commandText(from: "在，请说").isEmpty, "suppresses trailing echo missing leading char")
expect(VoiceWakeFeedback.ready.commandText(from: "请说").isEmpty, "suppresses trailing ready prompt echo")
expect(VoiceWakeFeedback.ready.commandText(from: "请") == "请", "does not erase opening character 请")
expect(VoiceWakeFeedback.ready.commandText(from: "请问客厅几度") == "请问客厅几度", "keeps user question starting with 请问")
expect(VoiceWakeFeedback.ready.commandText(from: "在吗") == "在吗", "keeps user utterance starting with 在")
expect(VoiceWakeFeedback.ready.commandText(from: "说明一下") == "说明一下", "keeps user utterance starting with 说")
expect(VoiceWakeFeedback.ready.commandText(from: "我在，请说明原因") == "我在，请说明原因",
       "keeps compound word 说明 intact without slicing into 明原因")
expect(VoiceWakeFeedback.ready.commandText(from: "我在请说明天早上八点提醒我起床") == "明天早上八点提醒我起床",
       "strips unpunctuated ready prompt before standalone 明天 command")
expect(VoiceWakeFeedback.ready.commandText(from: "我在请说明早7点闹钟叫我") == "明早7点闹钟叫我",
       "strips unpunctuated ready prompt before standalone 明早 command")
expect(VoiceWakeFeedback.ready.commandText(from: "我在请说客厅几度") == "客厅几度",
       "strips prompt prefix without separator when followed by an unrelated command")
expect(VoiceWakeFeedback.ready.commandText(from: "我在家里，客厅几度") == "我在家里，客厅几度",
       "keeps a real command that begins like the ready prompt")

// Pre-roll audio ring queue tests
do {
    // 200 ms lead, two 100 ms bursts separated by a pause, 600 ms quiet tail.
    let lead = [Int16](repeating: 0, count: 3_200)
    let speech = [Int16](repeating: -8_192, count: 1_600) + [Int16](repeating: 0, count: 800)
        + [Int16](repeating: 4_096, count: 1_600)
    let tail = [Int16](repeating: 48, count: 9_600)
    let samples = lead + speech + tail
    func trim(_ input: [Int16], rate: Int = 16_000, channels: Int = 1, pad: Int = 15) -> Data? {
        VoiceAudioSilenceTrimmer.trimmedWAV(samples: input, sampleRate: rate, channelCount: channels,
                                            leadPaddingMs: pad, trailPaddingMs: 40)
    }
    let wav = trim(samples)!
    expect(wav.prefix(4) == Data("RIFF".utf8) && wav[8..<12] == Data("WAVE".utf8), "produces RIFF/WAVE")
    let decoded = PadWavDecoder.decodePcm16Mono16k(wav)!
    expect(decoded.count == 240 + speech.count + 640, "retains 15 ms lead and 40 ms trail")
    expect(Array(decoded[240..<(240 + speech.count)]) == speech.map { Float($0) / 32_768 },
           "preserves signed samples and internal pauses")
    expect(decoded.last == 0 && decoded[decoded.count - 120] > 0
           && decoded[decoded.count - 120] < decoded[decoded.count - 241], "fades the last 15 ms to zero")
    let player = try? AVAudioPlayer(data: wav)
    expect(player?.numberOfChannels == 1 && abs((player?.duration ?? 0) - 0.305) < 0.001,
           "AVAudioPlayer accepts trimmed PCM and reports the shortened duration")

    let longWAV = VoiceAudioSilenceTrimmer.trimmedWAV(
        samples: samples, sampleRate: 16_000, channelCount: 1, leadPaddingMs: 160, trailPaddingMs: 300
    )!
    expect(VoiceAudioSilenceTrimmer.trimmedWAV(encoded: longWAV, leadPaddingMs: 15, trailPaddingMs: 40) == wav,
           "decodes and retrims both ends of an in-memory WAV through AudioToolbox")
    let reply = VoiceAudioSilenceTrimmer.trimmedWAV(encoded: longWAV, leadPaddingMs: 20, trailPaddingMs: 50)
    expect(PadWavDecoder.decodePcm16Mono16k(reply ?? Data())?.count == 320 + speech.count + 800,
           "reply retains 20 ms lead and 50 ms trail")
    expect(VoiceAudioSilenceTrimmer.trimmedWAV(encoded: wav, leadPaddingMs: 15, trailPaddingMs: 40) == nil,
           "does not transcode when less than 40 ms can be saved")
    let stereo = samples.flatMap { [Int16(0), $0] }
    let stereoWAV = trim(stereo, channels: 2)!
    let stereoPlayer = try? AVAudioPlayer(data: stereoWAV)
    expect(stereoPlayer?.numberOfChannels == 2 && stereoWAV.count == 44 + decoded.count * 4,
           "uses both channels for energy and preserves stereo frame boundaries")
    expect(VoiceAudioSilenceTrimmer.trimmedWAV(encoded: Data([1, 2, 3]), leadPaddingMs: 20, trailPaddingMs: 50) == nil,
           "unrecognised encoded input falls back to the original bytes")
    expect(VoiceAudioSilenceTrimmer.trimmedWAV(encoded: Data(longWAV.prefix(44)), leadPaddingMs: 15, trailPaddingMs: 40) == nil,
           "header-only WAV falls back cleanly without crashing")
    var corruptSizeWAV = longWAV
    corruptSizeWAV.replaceSubrange(40..<44, with: [0xFF, 0xFF, 0xFF, 0xFF])
    let corruptTrimmed = VoiceAudioSilenceTrimmer.trimmedWAV(encoded: corruptSizeWAV, leadPaddingMs: 15, trailPaddingMs: 40)
    expect(corruptTrimmed == nil || corruptTrimmed?.prefix(4) == Data("RIFF".utf8),
           "malformed WAV data size returns nil or valid WAV without crashing")
    expect(trim([]) == nil && trim([1, 2]) == nil && trim(lead) == nil && trim(tail) == nil,
           "rejects empty, tiny, silent and sub-threshold PCM")
    expect(trim(samples, rate: 0) == nil && trim(samples, channels: 0) == nil && trim(samples, pad: -1) == nil
           && trim([1, 2, 3], channels: 2) == nil, "rejects invalid format, padding and partial frames")
    expect(trim(speech) == nil && trim([Int16](repeating: 0, count: 480) + speech) == nil,
           "preserves speech with no or insignificant outer silence")
    expect(trim([Int16](repeating: 0, count: 720_001) + speech) == nil, "rejects more than 45 seconds")
    expect(trim([Int16](repeating: 0, count: 4_194_305) + speech, rate: 96_000) == nil,
           "rejects more than 8 MiB of PCM independently of duration")
}

let preRollBase = ContinuousClock.now
var preRoll = VoicePreRollQueue<String>(maxDuration: 0.6)
preRoll.append("f1", duration: 0.25, capturedAt: preRollBase)
preRoll.append("f2", duration: 0.25, capturedAt: preRollBase.advanced(by: .milliseconds(250)))
preRoll.append("f3", duration: 0.25, capturedAt: preRollBase.advanced(by: .milliseconds(500)))
expect(
    preRoll.drain(maxAge: .milliseconds(650), now: preRollBase.advanced(by: .milliseconds(600))) == ["f2", "f3"],
    "evicts oldest pre-roll frames beyond maxDuration in FIFO order"
)
expect(preRoll.drain().isEmpty, "draining pre-roll clears buffered frames so they never replay twice")
preRoll.append("stale", duration: 0.2, capturedAt: preRollBase)
preRoll.append("fresh", duration: 0.2, capturedAt: preRollBase.advanced(by: .milliseconds(900)))
expect(
    preRoll.drain(maxAge: .milliseconds(350), now: preRollBase.advanced(by: .milliseconds(1000))) == ["fresh"],
    "drops stale pre-roll frames older than maxAge"
)
preRoll.append("echo-before", duration: 0.2, capturedAt: preRollBase)
preRoll.setEnabled(false)
preRoll.append("echo-during-tts", duration: 0.2, capturedAt: preRollBase)
expect(preRoll.drain().isEmpty, "disabling pre-roll during TTS clears and drops speaker echo frames")
preRoll.setEnabled(true)
preRoll.append("speech-onset", duration: 0.2, capturedAt: preRollBase)
expect(preRoll.drain() == ["speech-onset"], "re-enabling pre-roll captures fresh user speech onset")

let followUpOverlap = VoiceFollowUpAudio.skippedFrames(gapNanoseconds: 5_000_000, sampleRate: 48_000, frameCount: 1_024)
expect(followUpOverlap == 240, "cuts only the pre-boundary portion of a 48 kHz microphone buffer")
expect(VoiceFollowUpAudio.skippedFrames(gapNanoseconds: 180_000_000, sampleRate: 48_000, frameCount: 1_024) == 1_024,
       "does not retain a buffer entirely before the capture boundary")
expect(VoiceFollowUpAudio.skippedFrames(gapNanoseconds: 1, sampleRate: 48_000, frameCount: 1_024) == 1,
       "rounds a fractional sample toward the post-playback window")
expect(VoiceFollowUpAudio.skippedFrames(gapNanoseconds: 0, sampleRate: 0, frameCount: 1_024) == 1_024,
       "discards a buffer with an invalid sample format")

for interleaved in [false, true] {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000,
                               channels: 2, interleaved: interleaved)!
    let input = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 12)!
    input.frameLength = 8
    let inputs = UnsafeMutableAudioBufferListPointer(input.mutableAudioBufferList)
    for index in inputs.indices {
        let samples = inputs[index].mData!.assumingMemoryBound(to: Float.self)
        for sample in 0..<(Int(inputs[index].mDataByteSize) / MemoryLayout<Float>.stride) {
            samples[sample] = Float(index * 100 + sample)
        }
    }
    let clipped = VoiceFollowUpAudio.copyPCMBuffer(input, dropping: 3)!
    expect(clipped.frameLength == 5, "keeps exactly five post-boundary PCM frames")
    let outputs = UnsafeMutableAudioBufferListPointer(clipped.mutableAudioBufferList)
    let samplesPerFrame = interleaved ? 2 : 1
    for index in outputs.indices {
        let samples = outputs[index].mData!.assumingMemoryBound(to: Float.self)
        let sampleCount = Int(outputs[index].mDataByteSize) / MemoryLayout<Float>.stride
        let first = index * 100 + 3 * samplesPerFrame
        expect(Array(UnsafeBufferPointer(start: samples, count: sampleCount)) ==
            (first..<(first + 5 * samplesPerFrame)).map(Float.init),
            "copies only post-boundary samples in the original channel layout")
    }
    expect(VoiceFollowUpAudio.copyPCMBuffer(input, dropping: 8) == nil, "does not copy an entirely pre-boundary buffer")
}

let playbackTail = "卧室空调已关闭，下一步还想查哪个？"
let visionOffTranscript = "关闭视觉感知"
do {
    let guardSeconds = Double(VoiceEndpointTimings.postWakeFeedbackEchoGuardMilliseconds) / 1_000
    expect(guardSeconds == 0.12, "wake feedback uses a shorter guard than reply playback")
    let echoSegment = ("请说", NSRange(location: 0, length: 2), 0.0, 0.11)
    for opening in ["", "上海有没有一点点可能下雪", "有一点点可能下雪"] {
        let filtered = VoiceFollowUpAudio.filterPostPlaybackTranscript(
            "请说" + opening, tail: VoiceWakeFeedback.ready.rawValue, guardState: .voiceDetected,
            segments: [echoSegment], guardSeconds: guardSeconds
        )
        expect(filtered.transcript == (opening.isEmpty ? nil : opening) && filtered.blockedByPlayback == opening.isEmpty,
               "strips only the timed wake echo, preserving the opening \(opening)")
        if !opening.isEmpty {
            let clean = VoiceFollowUpAudio.filterPostPlaybackTranscript(
                opening, tail: VoiceWakeFeedback.ready.rawValue, guardState: .voiceDetected,
                segments: [(opening, NSRange(location: 0, length: opening.utf16.count), 0.5, 1.0)], guardSeconds: guardSeconds
            )
            expect(clean.transcript == opening && !clean.blockedByPlayback, "keeps speech beginning 500 ms after wake")
        }
    }
    let waitingWake = VoiceFollowUpAudio.filterPostPlaybackTranscript(
        "请说", tail: VoiceWakeFeedback.ready.rawValue, guardState: .waitingForVoice,
        segments: [echoSegment], guardSeconds: guardSeconds
    )
    expect(waitingWake.transcript == nil && waitingWake.blockedByPlayback && waitingWake.postPlaybackVoice == false,
           "wake 120 ms guard blocks echo while waiting for voice")
    let late = VoiceFollowUpAudio.filterPostPlaybackTranscript(
        "请说天气", tail: VoiceWakeFeedback.ready.rawValue, guardState: .voiceDetected,
        segments: [("请说", NSRange(location: 0, length: 2), 0.0, 0.15)], guardSeconds: guardSeconds
    )
    expect(late.transcript == "请说天气", "does not apply the 180 ms follow-up guard to a wake response")
}

let waitingForFollowUp = VoiceFollowUpAudio.guardState(guardHostTime: 100, heardAfterGuard: false)
expect(waitingForFollowUp == .waitingForVoice, "an armed follow-up guard waits for voice")
let guardedVisionCommand = VoiceFollowUpAudio.filterPostPlaybackTranscript(
    visionOffTranscript, tail: playbackTail, guardState: waitingForFollowUp, segments: []
)
expect(guardedVisionCommand.transcript == nil && guardedVisionCommand.blockedByPlayback
       && guardedVisionCommand.postPlaybackVoice == false, "an armed guard blocks transcripts before detecting voice")

let followUpVoice = VoiceFollowUpAudio.guardState(guardHostTime: 100, heardAfterGuard: true)
expect(followUpVoice == .voiceDetected, "the armed guard records detected voice")
let heldEcho = VoiceFollowUpAudio.filterPostPlaybackTranscript(
    "哪个", tail: playbackTail, guardState: followUpVoice, segments: []
)
expect(heldEcho.transcript == nil && heldEcho.blockedByPlayback && heldEcho.postPlaybackVoice == true,
       "an active guard still filters echo after detecting voice")
let detectedVisionCommand = VoiceFollowUpAudio.filterPostPlaybackTranscript(
    visionOffTranscript, tail: playbackTail, guardState: followUpVoice, segments: []
)
expect(detectedVisionCommand.transcript == visionOffTranscript && !detectedVisionCommand.blockedByPlayback
       && detectedVisionCommand.postPlaybackVoice == true, "an active guard passes distinct user speech")

// Waking during follow-up clears the audio guard while the reused callback still holds its tail.
for heardAfterGuard in [false, true] {
    let clearedGuard = VoiceFollowUpAudio.guardState(guardHostTime: 0, heardAfterGuard: heardAfterGuard)
    expect(clearedGuard == .inactive, "a cleared guard is inactive regardless of the voice flag")
    let commandAfterWake = VoiceFollowUpAudio.filterPostPlaybackTranscript(
        visionOffTranscript, tail: playbackTail, guardState: clearedGuard, segments: []
    )
    expect(commandAfterWake.transcript == visionOffTranscript && !commandAfterWake.blockedByPlayback
           && commandAfterWake.postPlaybackVoice == nil, "the reused recognizer accepts the vision command after wake")
}
for (transcript, tail) in [(visionOffTranscript, nil), (nil, playbackTail), ("", playbackTail)] as [(String?, String?)] {
    let unfiltered = VoiceFollowUpAudio.filterPostPlaybackTranscript(
        transcript, tail: tail, guardState: waitingForFollowUp, segments: []
    )
    expect(unfiltered.transcript == transcript && !unfiltered.blockedByPlayback && unfiltered.postPlaybackVoice == nil,
           "missing text or tail leaves the recognition update untouched")
}

let echoAndFollowUp = "哪个，帮我查客厅温度"
expect(VoiceFollowUpAudio.removePlaybackEcho(from: echoAndFollowUp, tail: playbackTail, segments: [
    ("哪个", NSRange(location: 0, length: 2), 0.02, 0.13),
    ("帮我查客厅温度", NSRange(location: 3, length: 7), 0.15, 1.0),
], guardSeconds: 0.18) == "帮我查客厅温度", "removes the timed speaker tail without dropping early user words")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "哪个", tail: playbackTail, segments: [
    ("哪个", NSRange(location: 0, length: 2), 0.02, 0.13),
], guardSeconds: 0.18) == nil, "does not submit an echo-only revision")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "哪个", tail: playbackTail, segments: [],
                                           guardSeconds: 0.18) == nil, "holds an exact echo when ASR has no segment timing")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "哪个", tail: playbackTail, segments: [
    ("哪个", NSRange(location: 0, length: 2), 0.25, 0.16),
], guardSeconds: 0.18) == "哪个", "accepts a user repeating words after the acoustic guard")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "可以再说一遍吗", tail: "如果可以", segments: [
    ("可以", NSRange(location: 0, length: 2), 0.07, 0.24),
], guardSeconds: 0.18) == "可以再说一遍吗", "retains a user word that crosses the acoustic guard")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "帮我查客厅温度", tail: playbackTail, segments: [],
                                           guardSeconds: 0.18) == "帮我查客厅温度", "keeps distinct early words on untimed ASR revisions")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "关闭客厅的灯", tail: playbackTail, segments: [
    ("关闭", NSRange(location: 0, length: 2), 0.05, 0.12),
    ("客厅的灯", NSRange(location: 2, length: 4), 0.20, 0.55),
], guardSeconds: 0.18) == "关闭客厅的灯", "retains user words that repeat earlier playback content")
expect(VoiceFollowUpAudio.removePlaybackEcho(from: "关闭", tail: playbackTail, segments: [],
                                           guardSeconds: 0.18) == "关闭", "does not treat untimed interior playback words as the tail")
expect(
    ["感知", "校准坐姿", "除湿", "闹钟"].allSatisfy { VoiceSpeechHints.domainContextualStrings.contains($0) },
    "includes core Chinese domain vocabulary in ASR contextual hints"
)
let sampleReply = "小桌停止说话。" + String(repeating: "这是一句普通播报。", count: 18) + "小桌暂停回复说话。"
let headEcho = VoicePlaybackCommand.echoWindow(sampleReply, elapsed: 1, duration: 30)
let tailEcho = VoicePlaybackCommand.echoWindow(sampleReply, elapsed: 29, duration: 30)
expect(VoicePlaybackCommand.match("小桌停止说话", audibleText: headEcho) == nil,
       "ignores commands being spoken by the assistant")
expect(VoicePlaybackCommand.match("小桌暂停回复说话", audibleText: headEcho) == .pause,
       "accepts commands mentioned later in the reply")
expect(VoicePlaybackCommand.match("小桌停止说话", audibleText: tailEcho) == .stop,
       "accepts commands mentioned earlier in the reply")
expect(VoicePlaybackCommand.match("小桌，请暂停回复说话", audibleText: tailEcho) == .pause,
       "distinguishes a named command from a spoken quote")
expect(VoicePlaybackCommand.match("小桌，暂停回复说话", audibleText: "请说小桌，暂停回复说话") == nil,
       "filters spoken quotes that include the same name and command")
let systemRange = (sampleReply as NSString).range(of: "暂停回复说话")
let systemEcho = VoicePlaybackCommand.echoWindow(sampleReply, spokenRange: systemRange)
expect(VoicePlaybackCommand.match("小桌暂停回复说话", audibleText: systemEcho) == nil,
       "matches the synthesizer's current UTF-16 range")
expect(VoicePlaybackCommand.match("小桌停止说话", audibleText: systemEcho) == .stop,
       "a system-voice command mentioned outside the current sentence still works")
let interruptedPhrase = VoicePlaybackCommand.latestPhrase("房间温度小桌停止说话", segments: [
    ("房间", 0.1, 0.35), ("温度", 0.5, 0.25), ("小桌", 1.3, 0.3), ("停止说话", 1.7, 0.45),
])
expect(VoicePlaybackCommand.match(interruptedPhrase) == .stop,
       "isolates an interruption after a pause from previous recognition")
let uninterruptedPhrase = VoicePlaybackCommand.latestPhrase("怎样小桌停止说话", segments: [
    ("怎样", 0.1, 0.25), ("小桌停止说话", 0.42, 0.45),
])
expect(VoicePlaybackCommand.match(uninterruptedPhrase) == nil,
       "keeps a command inside an uninterrupted question from triggering stop")

let configuredWords = VoiceWakeMatcher.combinedWakeWords(
    defaults: ["你好小桌", "AI Desk"], custom: ["ai desk", "你好小管家"]
)
expect(configuredWords == ["你好小桌", "AI Desk", "你好小管家"], "appends custom wake words without duplicates")
expect(VoiceWakeMatcher.matchAddress(transcript: "你好小管家，几点了", wakeWords: configuredWords)?.remainder == "几点了",
       "a saved alias reaches the normal recognizer matcher")
expect(VoicePlaybackCommand.match("你好小管家闭嘴") == nil, "custom wake words do not change playback command matching")
let consoleWakeRequest = try VoiceAPIRequestBuilder.buildConsoleWakeWordsRequest(origin: defaults.origin)
expect(consoleWakeRequest.url?.absoluteString == "http://127.0.0.1:4170/api/v1/voice/wake-words", "syncs wake settings from loopback")

// Voice diagnostic logging tests (zero-text telemetry, 0600 regular file, full-path & relative symlink refusal, rotation fail-closed)
let resolvedTmpBase: String = {
    let raw = FileManager.default.temporaryDirectory.path
    if let resolved = realpath(raw, nil) {
        defer { free(resolved) }
        return String(cString: resolved)
    }
    return raw
}()
let diagDir = URL(fileURLWithPath: resolvedTmpBase, isDirectory: true).appendingPathComponent("voice-diag-test-\(UUID().uuidString)", isDirectory: true)
try FileManager.default.createDirectory(at: diagDir, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: diagDir) }
let diagLogger = VoiceDiagnosticLogger(baseDirectory: diagDir, relativeDirectories: ["sub", "logs"], fileName: "voice-diag.jsonl", maxBytes: 4_096)
diagLogger.log(event: "asr_cb", fields: ["state": "listening", "rawChars": 5, "isFinal": false])
diagLogger.flushForTesting()
let diagFile = diagDir.appendingPathComponent("sub/logs/voice-diag.jsonl")
var diagStat = stat()
expect(lstat(diagFile.path, &diagStat) == 0 && (diagStat.st_mode & 0o777) == 0o600, "writes voice-diag.jsonl with 0600 permissions")
let diagContent = try String(contentsOf: diagFile, encoding: .utf8)
expect(diagContent.contains("\"event\":\"asr_cb\"") && diagContent.contains("\"rawChars\":5"), "writes valid zero-text JSONL entry")

// Refuse file symlink at target path
let symlinkTarget = diagDir.appendingPathComponent("target.txt")
try "untouched".write(to: symlinkTarget, atomically: true, encoding: .utf8)
let symlinkFile = diagDir.appendingPathComponent("sub/logs/link.jsonl")
try FileManager.default.createSymbolicLink(at: symlinkFile, withDestinationURL: symlinkTarget)
let fileSymlinkLogger = VoiceDiagnosticLogger(baseDirectory: diagDir, relativeDirectories: ["sub", "logs"], fileName: "link.jsonl", maxBytes: 4_096)
fileSymlinkLogger.log(event: "asr_cb", fields: ["state": "idle"])
fileSymlinkLogger.flushForTesting()
let symlinkTargetContent = try String(contentsOf: symlinkTarget, encoding: .utf8)
expect(symlinkTargetContent == "untouched", "refuses to follow file symlinks for voice-diag.jsonl")

// Refuse same-owner hardlink at target path without modifying target content or permissions
let hardlinkTarget = diagDir.appendingPathComponent("hardlink-target.txt")
try "hardlink-untouched".write(to: hardlinkTarget, atomically: true, encoding: .utf8)
expect(chmod(hardlinkTarget.path, 0o644) == 0, "sets 0644 on hardlink target")
let hardlinkFile = diagDir.appendingPathComponent("sub/logs/hardlink.jsonl")
expect(link(hardlinkTarget.path, hardlinkFile.path) == 0, "creates hardlink fixture")
let hardlinkLogger = VoiceDiagnosticLogger(baseDirectory: diagDir, relativeDirectories: ["sub", "logs"], fileName: "hardlink.jsonl", maxBytes: 4_096)
hardlinkLogger.log(event: "asr_cb", fields: ["state": "idle"])
hardlinkLogger.flushForTesting()
let hardlinkContent = try String(contentsOf: hardlinkTarget, encoding: .utf8)
var hardlinkStat = stat()
expect(
    hardlinkContent == "hardlink-untouched"
        && lstat(hardlinkTarget.path, &hardlinkStat) == 0
        && (hardlinkStat.st_mode & 0o777) == 0o644,
    "refuses to write or chmod same-owner hardlink targets"
)

// Refuse directory symlink in intermediate path
let externalDir = diagDir.appendingPathComponent("external", isDirectory: true)
try FileManager.default.createDirectory(at: externalDir, withIntermediateDirectories: true)
let linkedDir = diagDir.appendingPathComponent("linked-logs", isDirectory: true)
try FileManager.default.createSymbolicLink(at: linkedDir, withDestinationURL: externalDir)
let dirSymlinkLogger = VoiceDiagnosticLogger(baseDirectory: diagDir, relativeDirectories: ["linked-logs"], fileName: "voice-diag.jsonl", maxBytes: 4_096)
dirSymlinkLogger.log(event: "asr_cb", fields: ["state": "idle"])
dirSymlinkLogger.flushForTesting()
expect(!FileManager.default.fileExists(atPath: externalDir.appendingPathComponent("voice-diag.jsonl").path),
       "refuses to traverse directory symlinks when logging diagnostics")

// Refuse symlink ancestor inside baseDirectory itself
let baseAncestorTarget = diagDir.appendingPathComponent("real-base/child", isDirectory: true)
try FileManager.default.createDirectory(at: baseAncestorTarget, withIntermediateDirectories: true)
let baseAncestorLink = diagDir.appendingPathComponent("link-base", isDirectory: true)
try FileManager.default.createSymbolicLink(at: baseAncestorLink, withDestinationURL: diagDir.appendingPathComponent("real-base", isDirectory: true))
let baseSymlinkLogger = VoiceDiagnosticLogger(baseDirectory: baseAncestorLink.appendingPathComponent("child", isDirectory: true), relativeDirectories: ["logs"], fileName: "voice-diag.jsonl", maxBytes: 4_096)
baseSymlinkLogger.log(event: "asr_cb", fields: ["state": "idle"])
baseSymlinkLogger.flushForTesting()
expect(!FileManager.default.fileExists(atPath: baseAncestorTarget.appendingPathComponent("logs/voice-diag.jsonl").path),
       "refuses symlinked ancestor directories inside baseDirectory")

// Rotation tightens a loose 0644 active log to 0600 before renaming to .1
let rotPermDir = diagDir.appendingPathComponent("rot-perm", isDirectory: true)
try FileManager.default.createDirectory(at: rotPermDir, withIntermediateDirectories: true)
let rotPermFile = rotPermDir.appendingPathComponent("diag.jsonl")
try String(repeating: "y", count: 4_100).write(to: rotPermFile, atomically: true, encoding: .utf8)
expect(chmod(rotPermFile.path, 0o644) == 0, "sets 0644 on active log prior to rotation")
let rotPermLogger = VoiceDiagnosticLogger(baseDirectory: diagDir, relativeDirectories: ["rot-perm"], fileName: "diag.jsonl", maxBytes: 4_096)
rotPermLogger.log(event: "asr_cb", fields: ["state": "idle"])
rotPermLogger.flushForTesting()
var rotActiveStat = stat()
var rotBackupStat = stat()
let rotBackupFile = rotPermDir.appendingPathComponent("diag.jsonl.1")
expect(
    lstat(rotPermFile.path, &rotActiveStat) == 0
        && (rotActiveStat.st_mode & 0o777) == 0o600
        && lstat(rotBackupFile.path, &rotBackupStat) == 0
        && (rotBackupStat.st_mode & 0o777) == 0o600,
    "tightens pre-existing 0644 active log to 0600 on rotation to .1"
)

// Rotation failure stops appending so file stays bounded
let rotDir = diagDir.appendingPathComponent("rot", isDirectory: true)
try FileManager.default.createDirectory(at: rotDir, withIntermediateDirectories: true)
let rotFile = rotDir.appendingPathComponent("diag.jsonl")
try String(repeating: "x", count: 4_100).write(to: rotFile, atomically: true, encoding: .utf8)
let backupBlocker = rotDir.appendingPathComponent("diag.jsonl.1", isDirectory: true)
try FileManager.default.createDirectory(at: backupBlocker, withIntermediateDirectories: true)
let blockedRotLogger = VoiceDiagnosticLogger(baseDirectory: diagDir, relativeDirectories: ["rot"], fileName: "diag.jsonl", maxBytes: 4_096)
blockedRotLogger.log(event: "asr_cb", fields: ["state": "idle"])
blockedRotLogger.flushForTesting()
let afterBlockedSize = (try FileManager.default.attributesOfItem(atPath: rotFile.path)[.size] as? NSNumber)?.intValue ?? -1
expect(afterBlockedSize == 4_100, "stops appending when log rotation fails")

print("VoiceLogic: \(checks - voiceChecksStart) checks passed (total \(checks))")
try runGeminiLiveTests()
runVisionLogicTests()
runVisionReminderTests()
try await runPadBridgeLogicTests()
