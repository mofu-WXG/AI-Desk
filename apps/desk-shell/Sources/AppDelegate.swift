import AppKit
import IOKit.pwr_mgt

private final class DeskWindow: NSWindow {
    var allowUnconstrainedFrame = false

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        allowUnconstrainedFrame ? frameRect : super.constrainFrameRect(frameRect, to: screen)
    }
}

private struct ConnectedDisplay {
    let screen: NSScreen
    let description: DeskDisplay

    static var all: [Self] {
        // AppKit lists the primary display first.
        NSScreen.screens.enumerated().compactMap { index, screen in
            let screenNumber = NSDeviceDescriptionKey("NSScreenNumber")
            guard let id = screen.deviceDescription[screenNumber] as? NSNumber else { return nil }
            return Self(
                screen: screen,
                description: DeskDisplay(id: id.uint32Value, name: screen.localizedName, isPrimary: index == 0)
            )
        }
    }

    var menuTitle: String {
        let pixels = screen.convertRectToBacking(screen.frame).size
        return "\(description.name) (\(Int(pixels.width.rounded()))×\(Int(pixels.height.rounded())))"
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    private static let windowStyle: NSWindow.StyleMask = [.titled, .closable, .resizable, .miniaturizable]

    private enum WindowPreference {
        case automatic
        case windowed
        case fullScreen(on: UInt32)
    }

    private let configuration: ShellConfiguration
    private let page: DeskPage
    private let voice: VoiceController
    private let vision: VisionController
    private let padBridge: PadNativeBridge
    private let window: DeskWindow
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let statusMenu = NSMenu()
    private let displayMenu = NSMenu()
    private let panelMenu = NSMenu()
    private let voiceMenu = NSMenu()
    private let visionMenu = NSMenu()
    private let visibilityItem = NSMenuItem()
    private let fullScreenItem = NSMenuItem()
    private let preventSleepItem = NSMenuItem()
    private let voiceDismissReminderItem = NSMenuItem()
    private let voiceStatusItem = NSMenuItem()
    private let voiceTalkItem = NSMenuItem()
    private let voiceMemoItem = NSMenuItem()
    private let voiceLiveItem = NSMenuItem()
    private let voiceStopSpeakingItem = NSMenuItem()
    private let voicePauseSpeakingItem = NSMenuItem()
    private let voiceWakeToggleItem = NSMenuItem()
    private var voiceTtsItems: [(voice: VoiceTtsVoice, item: NSMenuItem)] = []
    private let voicePermissionSeparator = NSMenuItem.separator()
    private let voiceRequestPermissionItem = NSMenuItem()
    private let voiceOpenPrivacyItem = NSMenuItem()
    private let visionStatusItem = NSMenuItem()
    private let visionOffItem = NSMenuItem()
    private let visionComputerItem = NSMenuItem()
    private let visionHomeworkItem = NSMenuItem()
    private let visionCalibrateItem = NSMenuItem()
    private let visionPauseItem = NSMenuItem()
    private let visionGesturesItem = NSMenuItem()
    private let toggleStageViewItem = NSMenuItem()
    private let postureStageViewItem = NSMenuItem()
    private let normalStageViewItem = NSMenuItem()
    private var keyMonitor: Any?

    private var preferredDisplayID: UInt32?
    private var selectedDisplayID: UInt32?
    private var windowPreference = WindowPreference.automatic
    private var isFullScreen = false
    private var wantsWindowVisible = true
    private var preventDisplaySleepEnabled = DisplaySleepPolicy.loadPreference()
    private var displaySleepAssertion = DisplaySleepAssertionState()

    init(configuration: ShellConfiguration) {
        self.configuration = configuration
        page = DeskPage(configuration: configuration)
        voice = VoiceController(origin: configuration.origin)
        vision = VisionController(origin: configuration.origin)
        padBridge = PadNativeBridge(origin: configuration.origin)
        window = DeskWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 720),
            styleMask: Self.windowStyle,
            backing: .buffered,
            defer: true
        )
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        window.title = "AI Desk 副屏"
        window.backgroundColor = DeskPage.background
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = page.view
        window.delegate = self
        window.isReleasedWhenClosed = false
        configureZoomButton()

        installMenu()
        voice.onStateChanged = { [weak self] in
            self?.refreshVoiceMenu()
        }
        voice.onPanelCommand = { [weak self] command in
            guard let self else { return }
            self.page.applyPanelCommand(command)
            self.refreshPanelMenu()
        }
        voice.onVisionCommand = { [weak self] command in
            self?.vision.apply(command)
            self?.refreshVisionMenu()
        }
        voice.offlineVisionReply = { [weak self] action in
            self?.vision.applyOffline(action) ?? ""
        }
        voice.offlineVisionHandler = { [weak self] action in
            guard let self else { return ("", nil) }
            if case .calibrate(let target) = action {
                let prepared = self.vision.prepareOfflineCalibration(target: target)
                guard let resolved = prepared.resolvedTarget else {
                    return (prepared.speech, nil)
                }
                let preparedEpoch = prepared.gateEpoch
                return (prepared.speech, { [weak self] in
                    guard let self else { return }
                    self.vision.beginDeferredCalibration(target: resolved, preparedEpoch: preparedEpoch, source: "voice")
                    self.refreshVisionMenu()
                })
            }
            return (self.vision.applyOffline(action), nil)
        }
        voice.onSpeechFinished = { [weak self] in
            self?.vision.notifyVoiceSpeechFinished()
        }
        vision.shouldHoldVoiceCalibration = { [weak self] in
            guard let state = self?.voice.state else { return false }
            return state == .thinking || state == .speaking
        }
        vision.onStateChanged = { [weak self] in
            self?.refreshVisionMenu()
        }
        vision.onVoicePrompt = { [weak self] text in
            self?.voice.speakVisionPrompt(text)
        }
        vision.onReminder = { [weak self] text, completion in
            self?.voice.trySpeakVisionReminder(text, completion: completion) ?? false
        }
        vision.onWorkVoiceMuteChanged = { [weak self] muted in
            self?.voice.setHomeworkWorkVoiceMuted(muted)
        }
        vision.onGestureEffect = { [weak self] effect in
            guard let self else { return }
            switch effect {
            case .stopAlarmAndSpeech:
                self.voice.stopAlarmAndSpeechForGesture()
            case .toggleVoiceMute:
                self.voice.toggleGestureAnnouncementMute()
            case .speak(let text):
                self.voice.speakGesturePhrase(text)
            case .syncPause:
                break
            }
        }
        page.onPageReady = { [weak self] in
            self?.voice.reportCurrentStateNow()
            self?.refreshVisionMenu()
        }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            let modifiers = event.modifierFlags.intersection([.command, .shift, .option, .control])
            if event.keyCode == 53, modifiers.isEmpty, self.isFullScreen {
                self.windowPreference = .windowed
                self.placeWindow()
                return nil
            }
            if modifiers == [.command, .shift] {
                if event.charactersIgnoringModifiers?.lowercased() == "l" {
                    if !event.isARepeat { self.toggleVoiceLive() }
                    return nil
                }
                if event.keyCode == 49 {
                    self.triggerVoiceTalk()
                    return nil
                }
                if event.charactersIgnoringModifiers?.lowercased() == "m" {
                    self.toggleVoiceWakeWord()
                    return nil
                }
                if event.charactersIgnoringModifiers?.lowercased() == "x", self.voice.hasRingingReminder {
                    self.dismissVoiceReminder()
                    return nil
                }
            }
            if modifiers == .command {
                switch event.charactersIgnoringModifiers?.lowercased() {
                case "f":
                    self.toggleFullScreen()
                    return nil
                case "r":
                    self.reloadPage()
                    return nil
                case "q":
                    self.quit()
                    return nil
                default:
                    break
                }
            }
            return event
        }
        NotificationCenter.default.addObserver(
            self, selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification, object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(willSleep),
            name: NSWorkspace.willSleepNotification, object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(woke),
            name: NSWorkspace.didWakeNotification, object: nil
        )
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(screensDidWake),
            name: NSWorkspace.screensDidWakeNotification, object: nil
        )
        placeWindow()
        syncDisplaySleepAssertion(refresh: false)
        page.reload()
        voice.start()
        vision.start()
        padBridge.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        voice.shutdown()
        vision.shutdownAndWait()
        padBridge.shutdown()
        releaseDisplaySleepAssertion()
        if let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
        }
        NotificationCenter.default.removeObserver(self)
        NSWorkspace.shared.notificationCenter.removeObserver(self)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            wantsWindowVisible = true
            window.deminiaturize(nil)
            placeWindow()
            syncDisplaySleepAssertion(refresh: false)
        }
        return true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        wantsWindowVisible = false
        window.orderOut(nil)
        syncDisplaySleepAssertion(refresh: false)
        return false
    }

    func windowDidMiniaturize(_ notification: Notification) {
        syncDisplaySleepAssertion(refresh: false)
    }

    func windowDidDeminiaturize(_ notification: Notification) {
        syncDisplaySleepAssertion(refresh: false)
    }

    private func placeWindow() {
        let displays = ConnectedDisplay.all
        guard let selected = DeskPlacement.select(
            from: displays.map(\.description),
            matching: configuration.displayName,
            preferredID: preferredDisplayID
        ), let display = displays.first(where: { $0.description.id == selected.id }) else {
            selectedDisplayID = nil
            window.orderOut(nil)
            return
        }

        let fullScreen: Bool
        switch windowPreference {
        case .windowed:
            fullScreen = false
        case .fullScreen(let id) where id == selected.id:
            fullScreen = true
        default:
            fullScreen = DeskPlacement.defaultsToFullScreen(
                on: selected, screenCount: displays.count, kiosk: configuration.kiosk
            )
        }

        let movedToNewDisplay = selectedDisplayID != selected.id
        let modeChanged = isFullScreen != fullScreen
        selectedDisplayID = selected.id
        isFullScreen = fullScreen

        if fullScreen {
            window.allowUnconstrainedFrame = true
            window.styleMask = .borderless
            window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.mainMenuWindow)) + 1)
            window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
            window.setFrame(display.screen.frame, display: true)
        } else {
            window.allowUnconstrainedFrame = false
            window.styleMask = Self.windowStyle
            configureZoomButton()
            window.level = .normal
            window.collectionBehavior = [.fullScreenNone]
            let available = display.screen.visibleFrame
            if movedToNewDisplay || modeChanged || !available.contains(window.frame) {
                window.setFrame(windowedFrame(in: available), display: true)
            }
        }
        if wantsWindowVisible, !window.isMiniaturized {
            if fullScreen && modeChanged {
                NSApp.activate()
                window.makeKeyAndOrderFront(nil)
            } else if !window.isVisible {
                window.orderFrontRegardless()
            }
        }
    }

    private func configureZoomButton() {
        guard let button = window.standardWindowButton(.zoomButton) else { return }
        button.isHidden = false
        button.isEnabled = true
        button.target = self
        button.action = #selector(toggleFullScreen)
    }

    private func windowedFrame(in available: NSRect) -> NSRect {
        let aspectRatio = 16.0 / 9.0
        let titleBarHeight = window.frameRect(forContentRect: .zero).height
        let width = min(1280, available.width, max(1, available.height - titleBarHeight) * aspectRatio)
        let height = width / aspectRatio + titleBarHeight
        return NSRect(x: available.midX - width / 2, y: available.midY - height / 2, width: width, height: height)
    }

    private func installMenu() {
        statusItem.button?.image = NSImage(systemSymbolName: "display", accessibilityDescription: "AI Desk 副屏")
        statusItem.button?.toolTip = "AI Desk 副屏"
        statusMenu.delegate = self
        displayMenu.delegate = self
        panelMenu.delegate = self
        voiceMenu.delegate = self
        visionMenu.delegate = self
        statusMenu.autoenablesItems = false
        displayMenu.autoenablesItems = false
        panelMenu.autoenablesItems = false
        voiceMenu.autoenablesItems = false
        visionMenu.autoenablesItems = false

        configure(visibilityItem, title: "显示 / 隐藏副屏", action: #selector(toggleVisibility))
        configure(fullScreenItem, title: "切换无边框全屏", action: #selector(toggleFullScreen))
        configure(preventSleepItem, title: "防止显示器休眠", action: #selector(togglePreventSleep))
        let displayItem = NSMenuItem(title: "切换目标屏幕", action: nil, keyEquivalent: "")
        displayItem.submenu = displayMenu
        let panelItem = NSMenuItem(title: "右侧面板", action: nil, keyEquivalent: "")
        panelItem.submenu = panelMenu
        let voiceItem = NSMenuItem(title: "语音助手", action: nil, keyEquivalent: "")
        voiceItem.submenu = voiceMenu
        let visionItem = NSMenuItem(title: "视觉感知", action: nil, keyEquivalent: "")
        visionItem.submenu = visionMenu
        addPanelModeItem("自动轮播（默认）", mode: .automatic)
        addPanelModeItem("锁定：主机资源", mode: .locked(.hostMetrics))
        addPanelModeItem("锁定：模型用量与期限", mode: .locked(.modelUsage))
        addPanelModeItem("锁定：智能家居", mode: .locked(.smartHome))
        panelMenu.addItem(.separator())
        panelMenu.addItem(menuItem("切换下一个面板", action: #selector(switchToNextPanel)))
        refreshPanelMenu()

        configure(voiceDismissReminderItem, title: "停止响铃", action: #selector(dismissVoiceReminder))
        voiceDismissReminderItem.keyEquivalent = "x"
        voiceDismissReminderItem.keyEquivalentModifierMask = [.command, .shift]
        voiceStatusItem.isEnabled = false
        configure(voiceTalkItem, title: "立即说话", action: #selector(triggerVoiceTalk))
        voiceTalkItem.keyEquivalent = " "
        voiceTalkItem.keyEquivalentModifierMask = [.command, .shift]
        configure(voiceLiveItem, title: "开启实时对话（Live）", action: #selector(toggleVoiceLive))
        voiceLiveItem.keyEquivalent = "l"
        voiceLiveItem.keyEquivalentModifierMask = [.command, .shift]
        configure(voiceMemoItem, title: "口述备忘", action: #selector(triggerVoiceMemo))
        configure(voiceStopSpeakingItem, title: "停止播报", action: #selector(stopVoiceSpeaking))
        configure(voicePauseSpeakingItem, title: "暂停播报", action: #selector(toggleVoiceSpeechPause))
        configure(
            voiceWakeToggleItem,
            title: "免手语音唤醒（\(voice.primaryWakeWord)）",
            action: #selector(toggleVoiceWakeWord)
        )
        voiceWakeToggleItem.keyEquivalent = "m"
        voiceWakeToggleItem.keyEquivalentModifierMask = [.command, .shift]
        configure(
            voiceRequestPermissionItem,
            title: "开启语音监听（授权麦克风）",
            action: #selector(requestVoicePermissions)
        )
        configure(
            voiceOpenPrivacyItem,
            title: "打开系统隐私设置",
            action: #selector(openVoicePrivacySettings)
        )
        voiceMenu.addItem(voiceDismissReminderItem)
        voiceMenu.addItem(voiceStatusItem)
        voiceMenu.addItem(.separator())
        voiceMenu.addItem(voiceTalkItem)
        voiceMenu.addItem(voiceLiveItem)
        voiceMenu.addItem(voiceMemoItem)
        voiceMenu.addItem(voiceStopSpeakingItem)
        voiceMenu.addItem(voicePauseSpeakingItem)
        voiceMenu.addItem(voiceWakeToggleItem)
        voiceMenu.addItem(.separator())
        for ttsVoice in VoiceTtsVoice.allCases {
            let item = menuItem("音色：\(ttsVoice.displayName)", action: #selector(selectVoiceTts(_:)))
            item.representedObject = ttsVoice
            voiceTtsItems.append((ttsVoice, item))
            voiceMenu.addItem(item)
        }
        voiceMenu.addItem(voicePermissionSeparator)
        voiceMenu.addItem(voiceRequestPermissionItem)
        voiceMenu.addItem(voiceOpenPrivacyItem)
        refreshVoiceMenu()

        visionStatusItem.isEnabled = false
        configure(visionOffItem, title: "关闭监控", action: #selector(selectVisionOff))
        configure(visionComputerItem, title: "💻 电脑模式", action: #selector(selectVisionComputer))
        configure(visionHomeworkItem, title: "✏️ 写作业模式", action: #selector(selectVisionHomework))
        configure(visionCalibrateItem, title: "3 秒校准坐姿", action: #selector(calibrateVisionPosture))
        configure(visionPauseItem, title: "暂停 10 分钟", action: #selector(toggleVisionPause))
        configure(visionGesturesItem, title: "本地手势控制", action: #selector(toggleVisionGestures))
        visionMenu.addItem(visionStatusItem)
        visionMenu.addItem(.separator())
        visionMenu.addItem(visionOffItem)
        visionMenu.addItem(visionComputerItem)
        visionMenu.addItem(visionHomeworkItem)
        visionMenu.addItem(visionCalibrateItem)
        visionMenu.addItem(visionPauseItem)
        visionMenu.addItem(visionGesturesItem)
        visionMenu.addItem(.separator())
        configure(toggleStageViewItem, title: "切换副屏视图（姿态仪 / 正常面板）", action: #selector(toggleStageView))
        toggleStageViewItem.keyEquivalent = "p"
        toggleStageViewItem.keyEquivalentModifierMask = [.command, .shift]
        configure(postureStageViewItem, title: "副屏显示：实时姿态图形仪", action: #selector(showPostureStageView))
        configure(normalStageViewItem, title: "副屏显示：正常主面板", action: #selector(showNormalStageView))
        visionMenu.addItem(toggleStageViewItem)
        visionMenu.addItem(postureStageViewItem)
        visionMenu.addItem(normalStageViewItem)
        refreshVisionMenu()

        statusMenu.addItem(visibilityItem)
        statusMenu.addItem(fullScreenItem)
        statusMenu.addItem(displayItem)
        statusMenu.addItem(panelItem)
        statusMenu.addItem(voiceItem)
        statusMenu.addItem(visionItem)
        statusMenu.addItem(.separator())
        statusMenu.addItem(menuItem("重新加载 (/desk)", action: #selector(reloadPage), key: "r"))
        statusMenu.addItem(menuItem("在浏览器打开控制台 (/console)", action: #selector(openConsole)))
        statusMenu.addItem(preventSleepItem)
        statusMenu.addItem(.separator())
        statusMenu.addItem(menuItem("退出 AI Desk 副屏", action: #selector(quit), key: "q"))
        statusItem.menu = statusMenu
    }

    private func configure(_ item: NSMenuItem, title: String, action: Selector) {
        item.title = title
        item.action = action
        item.target = self
    }

    private func menuItem(_ title: String, action: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = self
        return item
    }

    func menuWillOpen(_ menu: NSMenu) {
        guard menu === statusMenu else { return }
        syncDisplaySleepAssertion(refresh: false)
        let eligibleForSleepGuard = wantsWindowVisible && !window.isMiniaturized && selectedDisplayID != nil
        visibilityItem.state = window.isVisible && !window.isMiniaturized ? .on : .off
        fullScreenItem.state = isFullScreen ? .on : .off
        fullScreenItem.isEnabled = selectedDisplayID != nil
        preventSleepItem.title = DisplaySleepPolicy.menuTitle(
            enabled: preventDisplaySleepEnabled,
            eligible: eligibleForSleepGuard,
            active: displaySleepAssertion.isActive
        )
        preventSleepItem.state = preventDisplaySleepEnabled ? .on : .off
        refreshDisplayMenu()
        refreshVoiceMenu()
        refreshVisionMenu()
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        if menu === displayMenu {
            refreshDisplayMenu()
        } else if menu === panelMenu {
            refreshPanelMenu()
        } else if menu === voiceMenu {
            refreshVoiceMenu()
        } else if menu === visionMenu {
            refreshVisionMenu()
        }
    }

    private func addPanelModeItem(_ title: String, mode: DeskPanelMode) {
        let item = menuItem(title, action: #selector(selectPanelMode(_:)))
        item.representedObject = mode
        panelMenu.addItem(item)
    }

    private func refreshPanelMenu() {
        for item in panelMenu.items {
            if let mode = item.representedObject as? DeskPanelMode {
                item.state = mode == page.panelMode ? .on : .off
            } else if item.action == #selector(switchToNextPanel) {
                item.isEnabled = page.canSwitchPanel
            }
        }
    }

    private func refreshDisplayMenu() {
        displayMenu.removeAllItems()
        for display in ConnectedDisplay.all {
            let item = menuItem(display.menuTitle, action: #selector(selectDisplay(_:)))
            item.representedObject = NSNumber(value: display.description.id)
            item.state = display.description.id == selectedDisplayID ? .on : .off
            displayMenu.addItem(item)
        }
    }

    private func refreshVoiceMenu() {
        let reminder = voice.primaryRingingReminder
        voiceDismissReminderItem.isHidden = reminder == nil
        voiceDismissReminderItem.isEnabled = reminder != nil
        if let reminder {
            let safeLabel = VoiceTextCleaner.clean(reminder.label, maxLength: 40)
            voiceDismissReminderItem.title = "⏰ 停止响铃：\(safeLabel) (第 \(reminder.ringCount)/\(reminder.maxRepeats) 次)"
        }
        voiceStatusItem.title = voice.statusMenuTitle
        voiceLiveItem.title = voice.isLiveActive ? "结束实时对话（Live）" : "开启实时对话（Live）"
        voiceTalkItem.isEnabled = !voice.isLiveActive && voice.state != .thinking
        voiceMemoItem.isEnabled = !voice.isLiveActive && voice.state != .thinking && voice.state != .listening
        voiceStopSpeakingItem.isEnabled = voice.state == .speaking || voice.state == .thinking
        voicePauseSpeakingItem.title = voice.isSpeechPaused ? "继续播报" : "暂停播报"
        voicePauseSpeakingItem.isEnabled = voice.canPauseSpeech
        voiceWakeToggleItem.title = "免手语音唤醒（\(voice.primaryWakeWord)）"
        voiceWakeToggleItem.state = voice.wakeWordEnabled ? .on : .off
        for entry in voiceTtsItems {
            entry.item.state = voice.currentTtsVoice == entry.voice ? .on : .off
        }

        let needsRequest = voice.needsPermissionRequest
        let needsPrivacy = voice.needsPrivacySettings || needsRequest
        voicePermissionSeparator.isHidden = !needsPrivacy
        voiceRequestPermissionItem.isHidden = !needsRequest
        voiceRequestPermissionItem.isEnabled = needsRequest
        voiceOpenPrivacyItem.isHidden = !needsPrivacy
        voiceOpenPrivacyItem.isEnabled = needsPrivacy
    }

    private func refreshVisionMenu() {
        visionStatusItem.title = vision.statusMenuTitle
        visionOffItem.state = vision.mode == .off ? .on : .off
        visionComputerItem.state = vision.mode == .computer ? .on : .off
        visionHomeworkItem.state = vision.mode == .homework ? .on : .off
        let monitoring = vision.mode != .off
        visionCalibrateItem.isEnabled = monitoring && vision.runtimeState != .calibrating
            && vision.runtimeState != .permissionDenied && vision.runtimeState != .deviceMissing
        visionPauseItem.isEnabled = monitoring
        visionPauseItem.title = vision.isPaused ? "恢复监测" : "暂停 10 分钟"
        visionGesturesItem.isEnabled = true
        visionGesturesItem.state = vision.gesturesEnabled ? .on : .off
        let canSwitchStageView = page.canSwitchPanel && monitoring
        toggleStageViewItem.isEnabled = canSwitchStageView
        postureStageViewItem.isEnabled = canSwitchStageView
        normalStageViewItem.isEnabled = canSwitchStageView
    }

    @objc private func screensChanged() {
        placeWindow()
        syncDisplaySleepAssertion(refresh: false)
    }

    @objc private func willSleep() {
        voice.prepareForSleep()
        vision.prepareForSleep()
    }

    @objc private func woke() {
        placeWindow()
        syncDisplaySleepAssertion(refresh: true)
        page.resumeAfterWake()
        voice.resumeAfterWake()
        vision.resumeAfterWake()
    }

    @objc private func screensDidWake() {
        placeWindow()
        syncDisplaySleepAssertion(refresh: true)
    }

    @objc private func toggleVisibility() {
        if window.isVisible, !window.isMiniaturized {
            wantsWindowVisible = false
            window.orderOut(nil)
        } else {
            wantsWindowVisible = true
            placeWindow()
            if selectedDisplayID != nil {
                if window.isMiniaturized {
                    window.deminiaturize(nil)
                }
                NSApp.activate()
                window.makeKeyAndOrderFront(nil)
            }
        }
        syncDisplaySleepAssertion(refresh: false)
    }

    @objc private func toggleFullScreen() {
        guard let selectedDisplayID else { return }
        windowPreference = isFullScreen ? .windowed : .fullScreen(on: selectedDisplayID)
        placeWindow()
    }

    @objc private func selectDisplay(_ item: NSMenuItem) {
        preferredDisplayID = (item.representedObject as? NSNumber)?.uint32Value
        if case .fullScreen = windowPreference, let preferredDisplayID {
            windowPreference = .fullScreen(on: preferredDisplayID)
        }
        placeWindow()
    }

    @objc private func reloadPage() {
        page.reload()
    }

    @objc private func selectPanelMode(_ item: NSMenuItem) {
        guard let mode = item.representedObject as? DeskPanelMode else { return }
        page.setPanelMode(mode)
        refreshPanelMenu()
    }

    @objc private func switchToNextPanel() {
        page.switchToNextPanel()
        refreshPanelMenu()
    }

    @objc private func triggerVoiceTalk() {
        voice.triggerTalkNow()
        refreshVoiceMenu()
    }

    @objc private func toggleVoiceLive() {
        voice.toggleLive()
        refreshVoiceMenu()
    }

    @objc private func triggerVoiceMemo() {
        voice.triggerTalkNow(memo: true)
        refreshVoiceMenu()
    }

    @objc private func stopVoiceSpeaking() {
        voice.stopSpeaking()
        refreshVoiceMenu()
    }

    @objc private func toggleVoiceSpeechPause() {
        voice.toggleSpeechPause()
        refreshVoiceMenu()
    }

    @objc private func dismissVoiceReminder() {
        voice.dismissActiveReminders(reason: "menu")
    }

    @objc private func toggleVoiceWakeWord() {
        voice.toggleWakeWordEnabled()
        refreshVoiceMenu()
    }

    @objc private func selectVoiceTts(_ item: NSMenuItem) {
        guard let ttsVoice = item.representedObject as? VoiceTtsVoice else { return }
        voice.selectTtsVoice(ttsVoice)
        refreshVoiceMenu()
    }

    @objc private func requestVoicePermissions() {
        voice.requestPermissions(startListeningAfterGrant: false)
        refreshVoiceMenu()
    }

    @objc private func openVoicePrivacySettings() {
        voice.openPrivacySettings()
    }

    @objc private func selectVisionOff() {
        vision.setMode(.off)
        refreshVisionMenu()
    }

    @objc private func selectVisionComputer() {
        vision.setMode(.computer)
        refreshVisionMenu()
    }

    @objc private func selectVisionHomework() {
        vision.setMode(.homework)
        refreshVisionMenu()
    }

    @objc private func calibrateVisionPosture() {
        let speech = vision.beginCalibration(target: nil)
        refreshVisionMenu()
        if !speech.isEmpty {
            voice.speakVisionPrompt(speech)
        }
    }

    @objc private func toggleVisionPause() {
        if vision.isPaused {
            vision.resume()
        } else {
            vision.pause(minutes: 10)
        }
        refreshVisionMenu()
    }

    @objc private func toggleVisionGestures() {
        let speech = vision.toggleGestures()
        refreshVisionMenu()
        if !speech.isEmpty {
            voice.speakVisionPrompt(speech)
        }
    }

    @objc private func toggleStageView() {
        page.applyPanelCommand(.toggleStageView)
    }

    @objc private func showPostureStageView() {
        page.applyPanelCommand(.setStageView(.posture))
    }

    @objc private func showNormalStageView() {
        page.applyPanelCommand(.setStageView(.normal))
    }

    @objc private func openConsole() {
        NSWorkspace.shared.open(configuration.consoleURL)
    }

    @objc private func togglePreventSleep() {
        preventDisplaySleepEnabled.toggle()
        DisplaySleepPolicy.savePreference(preventDisplaySleepEnabled)
        syncDisplaySleepAssertion(refresh: false)
    }

    private func syncDisplaySleepAssertion(refresh: Bool) {
        let windowActive = wantsWindowVisible && !window.isMiniaturized
        let shouldHold = DisplaySleepPolicy.shouldHoldAssertion(
            enabled: preventDisplaySleepEnabled,
            windowVisible: windowActive,
            hasConnectedDisplay: selectedDisplayID != nil
        )
        displaySleepAssertion.sync(
            shouldHold: shouldHold,
            refresh: refresh,
            create: {
                var assertion: IOPMAssertionID = 0
                let result = IOPMAssertionCreateWithName(
                    kIOPMAssertionTypePreventUserIdleDisplaySleep as CFString,
                    IOPMAssertionLevel(kIOPMAssertionLevelOn),
                    "AI Desk 副屏" as CFString,
                    &assertion
                )
                return result == kIOReturnSuccess ? assertion : nil
            },
            release: { Self.releaseIOPMAssertion($0) }
        )
    }

    private func releaseDisplaySleepAssertion() {
        displaySleepAssertion.releaseIfNeeded(release: { Self.releaseIOPMAssertion($0) })
    }

    private static func releaseIOPMAssertion(_ assertion: IOPMAssertionID) -> DisplaySleepReleaseResult {
        let result = IOPMAssertionRelease(assertion)
        if result == kIOReturnSuccess {
            return .released
        }
        if result == kIOReturnNotFound || result == kIOReturnBadArgument || result == kIOReturnInvalid {
            return .notFound
        }
        return .transientFailure
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }
}
