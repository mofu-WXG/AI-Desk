import AppKit
import AVFoundation
import CoreAudio
import Foundation
import Speech

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

private final class AudioTapBridge: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?

    func setRequest(_ newRequest: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        request = newRequest
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let current = request
        lock.unlock()
        current?.append(buffer)
    }
}

private enum CoreAudioDeviceProbe {
    nonisolated static func defaultInputDeviceName() -> String? {
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultInputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &address,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr, deviceID != kAudioObjectUnknown else { return nil }

        var nameAddress = AudioObjectPropertyAddress(
            mSelector: kAudioObjectPropertyName,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var nameRef: Unmanaged<CFString>?
        var nameSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let nameStatus = AudioObjectGetPropertyData(
            deviceID,
            &nameAddress,
            0,
            nil,
            &nameSize,
            &nameRef
        )
        guard nameStatus == noErr, let name = nameRef?.takeRetainedValue() as String? else {
            return nil
        }
        let cleaned = VoiceTextCleaner.clean(name, maxLength: 120)
        return cleaned.isEmpty ? nil : cleaned
    }
}

private enum VoiceBridgeClientError: Error {
    case missingBridgeToken
    case badHTTPStatus(Int)
}

@MainActor
final class VoiceController: NSObject, AVSpeechSynthesizerDelegate {
    private let origin: LoopbackOrigin
    private let tokenURL: URL
    private let session: URLSession
    private let sessionDelegate = NoRedirectSessionDelegate()
    private let audioTapBridge = AudioTapBridge()
    private let synthesizer = AVSpeechSynthesizer()

    let wakeWords: [String]
    var primaryWakeWord: String { wakeWords.first ?? "你好小桌" }

    private(set) var state: VoiceLifecycleState = .unavailable
    private(set) var wakeWordEnabled = true
    private(set) var micPermission: VoicePermissionState = .notDetermined
    private(set) var speechPermission: VoicePermissionState = .notDetermined
    private(set) var inputDeviceName: String?
    private(set) var liveTranscript: String?
    private(set) var reason: String?

    var onStateChanged: (() -> Void)?
    var onPanelCommand: ((DeskPanelCommand) -> Void)?

    var statusMenuTitle: String {
        VoiceStatusResolver.menuStatusTitle(
            state: state,
            wakeWord: primaryWakeWord,
            micPermission: micPermission,
            speechPermission: speechPermission,
            reason: reason
        )
    }

    var needsPermissionRequest: Bool {
        micPermission == .notDetermined || speechPermission == .notDetermined
    }

    var needsPrivacySettings: Bool {
        micPermission == .denied || speechPermission == .denied
    }

    private var speechRecognizer: SFSpeechRecognizer?
    private var audioEngine: AVAudioEngine?
    private var isTapInstalled = false
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var recognitionGeneration: UInt64 = 0
    private var recognitionSessionStartedAt: Date?
    private var consecutiveRecognitionErrors = 0

    private var activeTriggerSource: VoiceTriggerSource = .wakeWord
    private var stripWakeInCurrentSession = false
    private var inFollowUpWindow = false
    private var shouldOpenFollowUpAfterSpeech = false
    private var deduplicator = VoiceTranscriptDeduplicator()

    private var speechGeneration: UInt64 = 0
    private var activeSpeechGeneration: UInt64?

    private var rolloverTask: Task<Void, Never>?
    private var silenceEndpointTask: Task<Void, Never>?
    private var noSpeechTimeoutTask: Task<Void, Never>?
    private var maxListeningTask: Task<Void, Never>?
    private var restartRetryTask: Task<Void, Never>?
    private var postSpeechResumeTask: Task<Void, Never>?
    private var turnTask: Task<Void, Never>?
    private var permissionTask: Task<Void, Never>?
    private var wakeResumeTask: Task<Void, Never>?
    private var configChangeTask: Task<Void, Never>?

    private var transcriptThrottleTask: Task<Void, Never>?
    private var lastTranscriptReportAt: Date = .distantPast
    private var statePostTask: Task<Void, Never>?
    private var pendingStatePayload: VoiceStateUpdateRequest?

    private var audioConfigObserver: NSObjectProtocol?
    private var isShutDown = false

    init(
        origin: LoopbackOrigin,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        tokenURL: URL = VoiceBridgeToken.defaultURL
    ) {
        self.origin = origin
        self.tokenURL = tokenURL
        self.wakeWords = VoiceWakeMatcher.resolveWakeWords(environment: environment)

        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpAdditionalHeaders = nil
        self.session = URLSession(configuration: config, delegate: sessionDelegate, delegateQueue: nil)

        super.init()
        synthesizer.delegate = self
    }

    func start() {
        guard !isShutDown else { return }
        if speechRecognizer == nil {
            speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
        }
        installAudioConfigObserver()
        refreshSystemStatus()
        enterStandby(reportImmediately: true)
    }

    func shutdown() {
        isShutDown = true
        cancelAllTimersAndAsyncWork()
        stopAudioCapture()
        speechGeneration &+= 1
        activeSpeechGeneration = nil
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        if let audioConfigObserver {
            NotificationCenter.default.removeObserver(audioConfigObserver)
            self.audioConfigObserver = nil
        }
        session.invalidateAndCancel()
    }

    func prepareForSleep() {
        guard !isShutDown else { return }
        wakeResumeTask?.cancel()
        wakeResumeTask = nil
        configChangeTask?.cancel()
        configChangeTask = nil
        turnTask?.cancel()
        turnTask = nil
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        stopAudioCapture()
        speechGeneration &+= 1
        activeSpeechGeneration = nil
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        liveTranscript = nil
        let resolution = VoiceStatusResolver.resolveStandby(
            wakeWordEnabled: wakeWordEnabled,
            micPermission: micPermission,
            speechPermission: speechPermission,
            recognizerAvailable: isRecognizerAvailable,
            hasInputDevice: inputDeviceName != nil
        )
        state = resolution.state
        reason = resolution.reason
        onStateChanged?()
        scheduleStateReport(immediate: true)
    }

    func resumeAfterWake() {
        guard !isShutDown else { return }
        wakeResumeTask?.cancel()
        wakeResumeTask = Task { [weak self] in
            // Allow external USB microphones to re-enumerate after macOS wake.
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            self.turnTask?.cancel()
            self.turnTask = nil
            self.postSpeechResumeTask?.cancel()
            self.postSpeechResumeTask = nil
            self.stopAudioCapture()
            self.enterStandby(reportImmediately: true)
        }
    }

    func reportCurrentStateNow() {
        guard !isShutDown else { return }
        refreshSystemStatus()
        scheduleStateReport(immediate: true)
    }

    func triggerTalkNow() {
        guard !isShutDown else { return }
        refreshSystemStatus()

        if needsPermissionRequest {
            requestPermissions(startListeningAfterGrant: true)
            return
        }
        if needsPrivacySettings {
            enterStandby(reportImmediately: true)
            NSSound.beep()
            return
        }
        guard isRecognizerAvailable else {
            enterStandby(reportImmediately: true)
            NSSound.beep()
            return
        }
        if state == .thinking || state == .listening {
            return
        }
        if state == .speaking {
            interruptSpeechWithoutResume()
            let generation = speechGeneration
            postSpeechResumeTask = Task { [weak self] in
                // Wait out speaker acoustic tail before opening microphone capture.
                try? await Task.sleep(for: .milliseconds(VoiceEndpointTimings.postSpeechEchoGuardMilliseconds))
                guard !Task.isCancelled, let self, !self.isShutDown else { return }
                guard self.speechGeneration == generation else { return }
                NSSound(named: "Tink")?.play()
                self.enterListening(source: .hotkey, initialRemainder: "", keepExistingSession: false)
            }
            return
        }

        NSSound(named: "Tink")?.play()
        enterListening(source: .hotkey, initialRemainder: "", keepExistingSession: false)
    }

    func stopSpeaking() {
        guard !isShutDown, state == .speaking else { return }
        shouldOpenFollowUpAfterSpeech = false
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        speechGeneration &+= 1
        activeSpeechGeneration = nil
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        schedulePostSpeechResume(generation: speechGeneration)
    }

    func toggleWakeWordEnabled() {
        guard !isShutDown else { return }
        wakeWordEnabled.toggle()
        refreshSystemStatus()

        if !wakeWordEnabled {
            turnTask?.cancel()
            turnTask = nil
            interruptSpeechWithoutResume()
            stopAudioCapture()
            liveTranscript = nil
            enterStandby(reportImmediately: true)
        } else {
            if needsPermissionRequest {
                requestPermissions(startListeningAfterGrant: false)
            } else if state == .muted || state == .unavailable {
                enterStandby(reportImmediately: true)
            } else {
                onStateChanged?()
                scheduleStateReport(immediate: true)
            }
        }
    }

    func requestPermissions(startListeningAfterGrant: Bool = false) {
        guard !isShutDown else { return }
        permissionTask?.cancel()
        permissionTask = Task { [weak self] in
            guard let self else { return }
            self.refreshSystemStatus()

            if self.micPermission == .notDetermined {
                _ = await AVCaptureDevice.requestAccess(for: .audio)
            }
            if Task.isCancelled || self.isShutDown { return }

            if self.speechPermission == .notDetermined {
                _ = await Self.requestSpeechAuthorization()
            }
            if Task.isCancelled || self.isShutDown { return }

            self.refreshSystemStatus()
            let canCapture = VoiceStatusResolver.canCapture(
                micPermission: self.micPermission,
                speechPermission: self.speechPermission,
                recognizerAvailable: self.isRecognizerAvailable
            )
            if startListeningAfterGrant && canCapture {
                NSSound(named: "Tink")?.play()
                self.enterListening(source: .hotkey, initialRemainder: "", keepExistingSession: false)
            } else {
                self.enterStandby(reportImmediately: true)
            }
        }
    }

    func openPrivacySettings() {
        refreshSystemStatus()
        let urlString: String
        if micPermission == .granted && (speechPermission == .denied || speechPermission == .notDetermined) {
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition"
        } else {
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"
        }
        if let url = URL(string: urlString) {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: - System Status & Permissions

    private var isRecognizerAvailable: Bool {
        if speechRecognizer == nil {
            speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
        }
        guard let recognizer = speechRecognizer else { return false }
        return recognizer.isAvailable && recognizer.supportsOnDeviceRecognition
    }

    private func refreshSystemStatus() {
        micPermission = Self.mapMicrophonePermission(AVCaptureDevice.authorizationStatus(for: .audio))
        speechPermission = Self.mapSpeechPermission(SFSpeechRecognizer.authorizationStatus())
        inputDeviceName = CoreAudioDeviceProbe.defaultInputDeviceName()
    }

    private static func mapMicrophonePermission(_ status: AVAuthorizationStatus) -> VoicePermissionState {
        switch status {
        case .authorized:
            return .granted
        case .denied, .restricted:
            return .denied
        case .notDetermined:
            return .notDetermined
        @unknown default:
            return .unavailable
        }
    }

    private static func mapSpeechPermission(_ status: SFSpeechRecognizerAuthorizationStatus) -> VoicePermissionState {
        switch status {
        case .authorized:
            return .granted
        case .denied, .restricted:
            return .denied
        case .notDetermined:
            return .notDetermined
        @unknown default:
            return .unavailable
        }
    }

    private nonisolated static func requestSpeechAuthorization() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
    }

    // MARK: - State Transitions

    private func enterStandby(reportImmediately: Bool, transientReason: String? = nil) {
        guard !isShutDown else { return }
        silenceEndpointTask?.cancel()
        silenceEndpointTask = nil
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = nil
        maxListeningTask?.cancel()
        maxListeningTask = nil
        inFollowUpWindow = false
        shouldOpenFollowUpAfterSpeech = false
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        rolloverTask?.cancel()
        rolloverTask = nil
        restartRetryTask?.cancel()
        restartRetryTask = nil

        refreshSystemStatus()
        liveTranscript = nil

        let resolution = VoiceStatusResolver.resolveStandby(
            wakeWordEnabled: wakeWordEnabled,
            micPermission: micPermission,
            speechPermission: speechPermission,
            recognizerAvailable: isRecognizerAvailable,
            hasInputDevice: inputDeviceName != nil
        )

        if resolution.state == .idle {
            state = .idle
            reason = transientReason
            if startWakeWordCapture() {
                onStateChanged?()
                scheduleStateReport(immediate: reportImmediately)
            } else {
                stopAudioCapture()
                state = .unavailable
                reason = "无法启动音频输入采集"
                onStateChanged?()
                scheduleStateReport(immediate: true)
                scheduleStandbyRetry()
            }
        } else {
            stopAudioCapture()
            state = resolution.state
            reason = resolution.reason ?? transientReason
            onStateChanged?()
            scheduleStateReport(immediate: reportImmediately)
        }
    }

    private func enterListening(
        source: VoiceTriggerSource,
        initialRemainder: String,
        keepExistingSession: Bool,
        followUp: Bool = false
    ) {
        guard !isShutDown else { return }
        rolloverTask?.cancel()
        rolloverTask = nil
        restartRetryTask?.cancel()
        restartRetryTask = nil
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        silenceEndpointTask?.cancel()
        silenceEndpointTask = nil
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = nil
        maxListeningTask?.cancel()
        maxListeningTask = nil

        activeTriggerSource = source
        inFollowUpWindow = followUp
        state = .listening
        reason = nil

        let cleanedInitial = VoiceTextCleaner.clean(initialRemainder)
        liveTranscript = cleanedInitial.isEmpty ? nil : cleanedInitial

        if keepExistingSession && audioEngine?.isRunning == true && recognitionTask != nil {
            stripWakeInCurrentSession = true
        } else {
            stripWakeInCurrentSession = false
            guard ensureAudioEngineRunning(), startRecognitionSession() else {
                stopAudioCapture()
                state = .unavailable
                reason = "无法启动语音采集"
                liveTranscript = nil
                inFollowUpWindow = false
                onStateChanged?()
                scheduleStateReport(immediate: true)
                scheduleStandbyRetry()
                return
            }
        }

        onStateChanged?()
        scheduleStateReport(immediate: true)
        scheduleMaxListeningTimeout()

        if !cleanedInitial.isEmpty {
            scheduleSilenceEndpoint(for: cleanedInitial)
        } else {
            let waitSeconds = followUp
                ? VoiceEndpointTimings.followUpListeningSeconds
                : VoiceEndpointTimings.noSpeechTimeoutSeconds
            scheduleNoSpeechTimeout(seconds: waitSeconds)
        }
    }

    private func finishListening(timedOut: Bool) {
        guard !isShutDown, state == .listening else { return }
        silenceEndpointTask?.cancel()
        silenceEndpointTask = nil
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = nil
        maxListeningTask?.cancel()
        maxListeningTask = nil

        let wasFollowUp = inFollowUpWindow
        inFollowUpWindow = false

        let capturedText = VoiceTextCleaner.clean(liveTranscript ?? "")
        let source = activeTriggerSource

        // Stop microphone capture immediately before thinking / speaking.
        stopAudioCapture()

        guard !capturedText.isEmpty, !VoiceTextCleaner.isNoiseFragment(capturedText) else {
            if !wasFollowUp && !timedOut {
                NSSound(named: "Pop")?.play()
            }
            liveTranscript = nil
            enterStandby(reportImmediately: true)
            return
        }

        guard deduplicator.shouldSubmit(capturedText, at: Date()) else {
            liveTranscript = nil
            enterStandby(reportImmediately: true)
            return
        }

        shouldOpenFollowUpAfterSpeech = !VoiceTextCleaner.isDismissalPhrase(capturedText)
        state = .thinking
        liveTranscript = capturedText
        reason = nil
        onStateChanged?()
        scheduleStateReport(immediate: true)

        turnTask?.cancel()
        turnTask = Task { [weak self] in
            guard let self else { return }
            let result = await self.submitVoiceTurn(text: capturedText, source: source)
            guard !Task.isCancelled, !self.isShutDown else { return }
            self.handleTurnResult(result)
        }
    }

    private func handleTurnResult(_ result: Result<VoiceTurnResponse, Error>) {
        guard state == .thinking else { return }
        switch result {
        case .success(let response):
            guard response.ok else {
                liveTranscript = nil
                enterStandby(reportImmediately: true, transientReason: response.reason ?? "voice_turn_rejected")
                return
            }
            if let panelCmd = response.panelCommand?.deskPanelCommand {
                onPanelCommand?(panelCmd)
            }
            let preferredSpeech = VoiceTextCleaner.clean(response.speechText, maxLength: 600)
            let fallbackReply = VoiceTextCleaner.clean(response.replyText, maxLength: 600)
            let textToSpeak = preferredSpeech.isEmpty ? fallbackReply : preferredSpeech

            if !textToSpeak.isEmpty {
                beginSpeaking(textToSpeak)
            } else {
                liveTranscript = nil
                enterStandby(reportImmediately: true, transientReason: response.reason)
            }

        case .failure(let error):
            liveTranscript = nil
            let failureReason: String
            if let clientError = error as? VoiceBridgeClientError {
                switch clientError {
                case .missingBridgeToken:
                    failureReason = "未找到本地语音桥接令牌"
                case .badHTTPStatus(let code):
                    failureReason = "语音服务返回 HTTP \(code)"
                }
            } else {
                failureReason = "本地语音服务暂不可达"
            }
            enterStandby(reportImmediately: true, transientReason: failureReason)
        }
    }

    // MARK: - Anti-Echo TTS

    private func beginSpeaking(_ text: String) {
        guard !isShutDown else { return }
        // Guarantee microphone & recognizer are fully stopped before TTS output.
        stopAudioCapture()
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil

        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }

        speechGeneration &+= 1
        let generation = speechGeneration
        activeSpeechGeneration = generation

        state = .speaking
        liveTranscript = nil
        reason = nil
        onStateChanged?()
        scheduleStateReport(immediate: true)

        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.preferredChineseVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        synthesizer.speak(utterance)
    }

    private func interruptSpeechWithoutResume() {
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        speechGeneration &+= 1
        activeSpeechGeneration = nil
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
    }

    private func schedulePostSpeechResume(generation: UInt64) {
        postSpeechResumeTask?.cancel()
        let openFollowUp = shouldOpenFollowUpAfterSpeech
        shouldOpenFollowUpAfterSpeech = false
        postSpeechResumeTask = Task { [weak self] in
            // 350ms acoustic tail guard prevents speaker echo from re-triggering wake word.
            try? await Task.sleep(for: .milliseconds(VoiceEndpointTimings.postSpeechEchoGuardMilliseconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            guard self.speechGeneration == generation, self.state == .speaking else { return }
            if openFollowUp && self.wakeWordEnabled && self.isRecognizerAvailable && self.micPermission == .granted && self.speechPermission == .granted {
                self.enterListening(
                    source: .wakeWord,
                    initialRemainder: "",
                    keepExistingSession: false,
                    followUp: true
                )
            } else {
                self.enterStandby(reportImmediately: true)
            }
        }
    }

    private static func preferredChineseVoice() -> AVSpeechSynthesisVoice? {
        let zhVoices = AVSpeechSynthesisVoice.speechVoices().filter {
            $0.language.lowercased() == "zh-cn"
        }
        let tingtingVoices = zhVoices.filter {
            $0.name.localizedCaseInsensitiveContains("Tingting")
        }
        if let bestTingting = tingtingVoices.sorted(by: { $0.quality.rawValue > $1.quality.rawValue }).first {
            return bestTingting
        }
        return AVSpeechSynthesisVoice(language: "zh-CN")
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            self?.handleSynthesizerEnded()
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            self?.handleSynthesizerEnded()
        }
    }

    private func handleSynthesizerEnded() {
        guard let generation = activeSpeechGeneration, generation == speechGeneration else {
            return
        }
        activeSpeechGeneration = nil
        guard state == .speaking else { return }
        schedulePostSpeechResume(generation: generation)
    }

    // MARK: - Audio Capture & Offline Recognition

    private func startWakeWordCapture() -> Bool {
        guard ensureAudioEngineRunning(), startRecognitionSession() else {
            return false
        }
        scheduleWakeRollover()
        return true
    }

    private func ensureAudioEngineRunning() -> Bool {
        refreshSystemStatus()
        guard VoiceStatusResolver.canCapture(
            micPermission: micPermission,
            speechPermission: speechPermission,
            recognizerAvailable: isRecognizerAvailable
        ) else {
            return false
        }

        let engine: AVAudioEngine
        if let existing = audioEngine {
            engine = existing
        } else {
            engine = AVAudioEngine()
            audioEngine = engine
        }

        if engine.isRunning && isTapInstalled {
            return true
        }

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            engine.reset()
            return false
        }

        inputNode.removeTap(onBus: 0)
        Self.installAudioTap(on: inputNode, format: format, bridge: audioTapBridge)
        isTapInstalled = true

        engine.prepare()
        do {
            try engine.start()
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            isTapInstalled = false
            engine.reset()
            return false
        }
    }

    private func startRecognitionSession() -> Bool {
        guard let recognizer = speechRecognizer ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else {
            return false
        }
        speechRecognizer = recognizer

        recognitionGeneration &+= 1
        let generation = recognitionGeneration

        audioTapBridge.setRequest(nil)
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.contextualStrings = wakeWords
        request.requiresOnDeviceRecognition = true

        recognitionRequest = request
        recognitionSessionStartedAt = Date()
        audioTapBridge.setRequest(request)

        recognitionTask = Self.makeRecognitionTask(recognizer: recognizer, request: request) { [weak self] transcript, isFinal, errorDescription in
            Task { @MainActor [weak self] in
                self?.handleRecognitionCallback(
                    generation: generation,
                    transcript: transcript,
                    isFinal: isFinal,
                    errorDescription: errorDescription
                )
            }
        }
        return true
    }

    private func stopAudioCapture() {
        recognitionGeneration &+= 1
        rolloverTask?.cancel()
        rolloverTask = nil
        silenceEndpointTask?.cancel()
        silenceEndpointTask = nil
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = nil
        maxListeningTask?.cancel()
        maxListeningTask = nil
        inFollowUpWindow = false
        restartRetryTask?.cancel()
        restartRetryTask = nil

        audioTapBridge.setRequest(nil)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        recognitionSessionStartedAt = nil

        if let engine = audioEngine {
            if isTapInstalled {
                engine.inputNode.removeTap(onBus: 0)
                isTapInstalled = false
            }
            if engine.isRunning {
                engine.stop()
            }
            engine.reset()
        }
    }

    private func handleRecognitionCallback(
        generation: UInt64,
        transcript: String,
        isFinal: Bool,
        errorDescription: String?
    ) {
        guard !isShutDown, generation == recognitionGeneration else { return }

        if errorDescription == nil && !transcript.isEmpty {
            consecutiveRecognitionErrors = 0
        }

        switch state {
        case .idle:
            if !transcript.isEmpty,
               let match = VoiceWakeMatcher.match(transcript: transcript, wakeWords: wakeWords) {
                NSSound(named: "Glass")?.play()
                // Only keep the active recognition session for one-shot commands with non-empty remainder;
                // pure wake words start a fresh session so wake-word revisions never leak into liveTranscript.
                let keepExisting = !match.remainder.isEmpty
                enterListening(
                    source: .wakeWord,
                    initialRemainder: match.remainder,
                    keepExistingSession: keepExisting,
                    followUp: false
                )
                return
            }

            if isFinal || errorDescription != nil {
                scheduleIdleRecognitionRestart(hadError: errorDescription != nil)
            }

        case .listening:
            let extracted: String?
            if stripWakeInCurrentSession {
                if let match = VoiceWakeMatcher.match(transcript: transcript, wakeWords: wakeWords) {
                    extracted = match.remainder
                } else {
                    extracted = nil
                }
            } else {
                let cleaned = VoiceTextCleaner.clean(transcript)
                extracted = cleaned.isEmpty ? nil : cleaned
            }

            if let extracted, !extracted.isEmpty, extracted != liveTranscript {
                noSpeechTimeoutTask?.cancel()
                noSpeechTimeoutTask = nil
                liveTranscript = extracted
                scheduleSilenceEndpoint(for: extracted)
                scheduleStateReport(immediate: false)
            }

            if isFinal {
                let current = VoiceTextCleaner.clean(liveTranscript ?? "")
                if !current.isEmpty {
                    finishListening(timedOut: false)
                } else {
                    // Restart recognition task within the remaining 15s listening window.
                    stripWakeInCurrentSession = false
                    _ = startRecognitionSession()
                }
            } else if errorDescription != nil {
                let current = VoiceTextCleaner.clean(liveTranscript ?? "")
                if !current.isEmpty {
                    finishListening(timedOut: false)
                } else {
                    stripWakeInCurrentSession = false
                    if !startRecognitionSession() {
                        enterStandby(reportImmediately: true)
                    }
                }
            }

        default:
            break
        }
    }

    // MARK: - Timers & Hardware Change Handling

    private func scheduleWakeRollover() {
        rolloverTask?.cancel()
        rolloverTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(VoiceEndpointTimings.wakeRolloverSeconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            guard self.state == .idle else { return }
            // Seamlessly recycle the recognition task every 45s to avoid Apple's 60s task limit.
            if self.ensureAudioEngineRunning(), self.startRecognitionSession() {
                self.scheduleWakeRollover()
            } else {
                self.enterStandby(reportImmediately: true)
            }
        }
    }

    private func scheduleIdleRecognitionRestart(hadError: Bool) {
        guard state == .idle else { return }
        if hadError {
            consecutiveRecognitionErrors = min(consecutiveRecognitionErrors + 1, 6)
        } else {
            consecutiveRecognitionErrors = 0
        }
        let delayMs = hadError ? min(400 * consecutiveRecognitionErrors, 3000) : 250

        restartRetryTask?.cancel()
        restartRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard !Task.isCancelled, let self, !self.isShutDown, self.state == .idle else { return }
            if self.ensureAudioEngineRunning(), self.startRecognitionSession() {
                self.scheduleWakeRollover()
            } else {
                self.enterStandby(reportImmediately: true)
            }
        }
    }

    private func scheduleStandbyRetry() {
        restartRetryTask?.cancel()
        restartRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            if self.state == .unavailable && self.wakeWordEnabled {
                self.enterStandby(reportImmediately: true)
            }
        }
    }

    private func scheduleSilenceEndpoint(for text: String) {
        silenceEndpointTask?.cancel()
        let cleaned = VoiceTextCleaner.clean(text)
        let waitSeconds = cleaned.count <= 2
            ? VoiceEndpointTimings.shortFragmentSubmitSeconds
            : VoiceEndpointTimings.silenceSubmitSeconds
        silenceEndpointTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(waitSeconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            self.finishListening(timedOut: false)
        }
    }

    private func scheduleNoSpeechTimeout(seconds: TimeInterval) {
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            guard self.state == .listening, (self.liveTranscript ?? "").isEmpty else { return }
            self.finishListening(timedOut: true)
        }
    }

    private func scheduleMaxListeningTimeout() {
        maxListeningTask?.cancel()
        maxListeningTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(VoiceEndpointTimings.maxListeningSeconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            self.finishListening(timedOut: true)
        }
    }

    private func installAudioConfigObserver() {
        guard audioConfigObserver == nil else { return }
        audioConfigObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleAudioConfigurationChanged()
            }
        }
    }

    private func handleAudioConfigurationChanged() {
        guard !isShutDown else { return }
        configChangeTask?.cancel()
        configChangeTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            let previousDevice = self.inputDeviceName
            self.refreshSystemStatus()
            if self.state == .idle {
                self.stopAudioCapture()
                self.enterStandby(reportImmediately: true)
            } else if self.state == .listening {
                let current = VoiceTextCleaner.clean(self.liveTranscript ?? "")
                if !current.isEmpty {
                    self.finishListening(timedOut: false)
                } else {
                    self.stopAudioCapture()
                    self.enterStandby(reportImmediately: true)
                }
            } else if self.inputDeviceName != previousDevice {
                self.scheduleStateReport(immediate: true)
            }
        }
    }

    private func cancelAllTimersAndAsyncWork() {
        rolloverTask?.cancel()
        silenceEndpointTask?.cancel()
        maxListeningTask?.cancel()
        restartRetryTask?.cancel()
        postSpeechResumeTask?.cancel()
        turnTask?.cancel()
        permissionTask?.cancel()
        wakeResumeTask?.cancel()
        configChangeTask?.cancel()
        transcriptThrottleTask?.cancel()
        statePostTask?.cancel()

        rolloverTask = nil
        silenceEndpointTask = nil
        maxListeningTask = nil
        restartRetryTask = nil
        postSpeechResumeTask = nil
        turnTask = nil
        permissionTask = nil
        wakeResumeTask = nil
        configChangeTask = nil
        transcriptThrottleTask = nil
        statePostTask = nil
        pendingStatePayload = nil
    }

    // MARK: - Loopback HTTP Bridge

    private func currentStatePayload() -> VoiceStateUpdateRequest {
        VoiceStateUpdateRequest(
            state: state,
            wakeWordEnabled: wakeWordEnabled,
            wakeWord: primaryWakeWord,
            micPermission: micPermission,
            speechPermission: speechPermission,
            inputDeviceName: inputDeviceName,
            liveTranscript: liveTranscript,
            reason: reason
        )
    }

    private func scheduleStateReport(immediate: Bool) {
        guard !isShutDown else { return }
        if immediate {
            transcriptThrottleTask?.cancel()
            transcriptThrottleTask = nil
            lastTranscriptReportAt = Date()
            enqueueStatePayload(currentStatePayload())
            return
        }

        let minInterval = Double(VoiceEndpointTimings.transcriptThrottleMilliseconds) / 1000.0
        let elapsed = Date().timeIntervalSince(lastTranscriptReportAt)
        if elapsed >= minInterval {
            transcriptThrottleTask?.cancel()
            transcriptThrottleTask = nil
            lastTranscriptReportAt = Date()
            enqueueStatePayload(currentStatePayload())
            return
        }

        guard transcriptThrottleTask == nil else { return }
        let remainingMs = max(10, Int(((minInterval - elapsed) * 1000.0).rounded(.up)))
        transcriptThrottleTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(remainingMs))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            self.transcriptThrottleTask = nil
            self.lastTranscriptReportAt = Date()
            self.enqueueStatePayload(self.currentStatePayload())
        }
    }

    private func enqueueStatePayload(_ payload: VoiceStateUpdateRequest) {
        pendingStatePayload = payload
        guard statePostTask == nil else { return }
        statePostTask = Task { [weak self] in
            guard let self else { return }
            while let next = self.pendingStatePayload {
                self.pendingStatePayload = nil
                guard !self.isShutDown else { break }
                await self.sendStatePayload(next)
            }
            self.statePostTask = nil
        }
    }

    private func sendStatePayload(_ payload: VoiceStateUpdateRequest) async {
        guard let token = VoiceBridgeToken.load(from: tokenURL) else { return }
        guard let request = try? VoiceAPIRequestBuilder.stateRequest(
            origin: origin,
            token: token,
            payload: payload
        ) else {
            return
        }
        _ = try? await session.data(for: request)
    }

    private func submitVoiceTurn(text: String, source: VoiceTriggerSource) async -> Result<VoiceTurnResponse, Error> {
        guard let token = VoiceBridgeToken.load(from: tokenURL) else {
            return .failure(VoiceBridgeClientError.missingBridgeToken)
        }
        do {
            let request = try VoiceAPIRequestBuilder.turnRequest(
                origin: origin,
                token: token,
                payload: VoiceTurnRequest(text: text, source: source)
            )
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .failure(VoiceBridgeClientError.badHTTPStatus(0))
            }
            guard (200..<300).contains(http.statusCode) else {
                return .failure(VoiceBridgeClientError.badHTTPStatus(http.statusCode))
            }
            let decoded = try JSONDecoder().decode(VoiceTurnResponse.self, from: data)
            return .success(decoded)
        } catch {
            return .failure(error)
        }
    }

    // MARK: - Nonisolated Audio / Speech Framework Bridges

    private nonisolated static func installAudioTap(
        on inputNode: AVAudioInputNode,
        format: AVAudioFormat,
        bridge: AudioTapBridge
    ) {
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            bridge.append(buffer)
        }
    }

    private nonisolated static func makeRecognitionTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onUpdate: @escaping @Sendable (String, Bool, String?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            let transcript = result?.bestTranscription.formattedString ?? ""
            let isFinal = result?.isFinal ?? false
            let errorText = error?.localizedDescription
            onUpdate(transcript, isFinal, errorText)
        }
    }
}
