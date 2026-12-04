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
final class VoiceController: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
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
    private(set) var currentTtsVoice: VoiceTtsVoice = .xiaoxiao
    private(set) var activeRingingReminders: [VoiceReminderItem] = []
    var hasRingingReminder: Bool { !activeRingingReminders.isEmpty }
    var primaryRingingReminder: VoiceReminderItem? { activeRingingReminders.first }

    var onStateChanged: (() -> Void)?
    var onPanelCommand: ((DeskPanelCommand) -> Void)?

    var statusMenuTitle: String {
        if isSpeechPaused { return "播报已暂停" }
        return VoiceStatusResolver.menuStatusTitle(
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
    private var enterListeningAfterWakeAck = false
    private var deduplicator = VoiceTranscriptDeduplicator()

    private var wakeAudioCache: [Int: Data] = [:]
    private var wakeAudioCacheVoice: VoiceTtsVoice?
    private var wakeAckNextIndex = 0
    private var wakeAudioSyncGeneration: UInt64 = 0
    private var localVoiceSelectionEpoch: UInt64 = 0

    private var speechGeneration: UInt64 = 0
    private var activeSpeechGeneration: UInt64?
    private var audioPlayer: AVAudioPlayer?
    private var activeFallbackSpeechText: String?
    private var activeUtteranceID: ObjectIdentifier?
    private var outgoingSpeechText: String?
    private var pendingLocalSpeech: String?
    private var pendingPlaybackCommand: VoicePlaybackCommand?
    private var playbackCommandTask: Task<Void, Never>?
    private var speechPauseTimeoutTask: Task<Void, Never>?
    private var systemSpeechEchoWindow = ""
    private(set) var isSpeechPaused = false
    private var speakingReminderID: String?
    private var reminderChime: NSSound?

    private var reminderDeduplicator = VoiceReminderDeduplicator()
    private var reminderAckGeneration: UInt64 = 0
    private var reminderPollTask: Task<Void, Never>?
    private var reminderAckTask: Task<Void, Never>?

    private var rolloverTask: Task<Void, Never>?
    private var pendingWakeAckTask: Task<Void, Never>?
    private var pendingReminderShortAckTask: Task<Void, Never>?
    private var silenceEndpointTask: Task<Void, Never>?
    private var noSpeechTimeoutTask: Task<Void, Never>?
    private var maxListeningTask: Task<Void, Never>?
    private var restartRetryTask: Task<Void, Never>?
    private var postSpeechResumeTask: Task<Void, Never>?
    private var ttsFetchTask: Task<Void, Never>?
    private var wakeAudioSyncTask: Task<Void, Never>?
    private var voiceSettingsTask: Task<Void, Never>?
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
        syncVoiceSettingsAndWakeAudio(fetchRemoteVoice: true)
        startReminderPolling()
    }

    func shutdown() {
        isShutDown = true
        cancelAllTimersAndAsyncWork()
        stopAudioCapture()
        interruptSpeechWithoutResume()
        if let audioConfigObserver {
            NotificationCenter.default.removeObserver(audioConfigObserver)
            self.audioConfigObserver = nil
        }
        session.invalidateAndCancel()
    }

    func prepareForSleep() {
        guard !isShutDown else { return }
        reminderPollTask?.cancel()
        reminderPollTask = nil
        wakeResumeTask?.cancel()
        wakeResumeTask = nil
        configChangeTask?.cancel()
        configChangeTask = nil
        turnTask?.cancel()
        turnTask = nil
        wakeAudioSyncTask?.cancel()
        wakeAudioSyncTask = nil
        voiceSettingsTask?.cancel()
        voiceSettingsTask = nil
        interruptSpeechWithoutResume()
        stopAudioCapture()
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
            self.interruptSpeechWithoutResume()
            self.stopAudioCapture()
            self.enterStandby(reportImmediately: true)
            self.syncVoiceSettingsAndWakeAudio(fetchRemoteVoice: true)
            self.startReminderPolling()
        }
    }

    func reportCurrentStateNow() {
        guard !isShutDown else { return }
        refreshSystemStatus()
        scheduleStateReport(immediate: true)
        if wakeAudioCache.count < 3 && wakeAudioSyncTask == nil && voiceSettingsTask == nil {
            syncVoiceSettingsAndWakeAudio(fetchRemoteVoice: true)
        }
    }

    func selectTtsVoice(_ voice: VoiceTtsVoice) {
        guard !isShutDown else { return }
        localVoiceSelectionEpoch &+= 1
        let epoch = localVoiceSelectionEpoch
        let voiceChanged = currentTtsVoice != voice
        currentTtsVoice = voice
        if voiceChanged || wakeAudioCacheVoice != voice {
            wakeAudioCache.removeAll()
            wakeAudioCacheVoice = voice
            wakeAudioSyncGeneration &+= 1
            wakeAudioSyncTask?.cancel()
            wakeAudioSyncTask = nil
        }
        onStateChanged?()

        voiceSettingsTask?.cancel()
        voiceSettingsTask = Task { [weak self] in
            guard let self, !self.isShutDown else { return }
            defer {
                if self.localVoiceSelectionEpoch == epoch {
                    self.voiceSettingsTask = nil
                }
            }
            if let token = VoiceBridgeToken.load(from: self.tokenURL),
               let request = try? VoiceAPIRequestBuilder.buildVoiceSettingsRequest(
                   origin: self.origin,
                   voice: voice,
                   token: token
               ) {
                _ = try? await self.session.data(for: request)
            }
            guard !Task.isCancelled, !self.isShutDown, self.localVoiceSelectionEpoch == epoch, self.currentTtsVoice == voice else {
                return
            }
            self.syncVoiceSettingsAndWakeAudio(fetchRemoteVoice: false)
        }
    }

    func triggerTalkNow() {
        guard !isShutDown else { return }
        refreshSystemStatus()

        if needsPermissionRequest {
            requestPermissions(startListeningAfterGrant: true)
            return
        }
        if needsPrivacySettings {
            if state == .speaking {
                NSSound.beep()
                onStateChanged?()
                scheduleStateReport(immediate: true)
            } else {
                enterStandby(reportImmediately: true)
                NSSound.beep()
            }
            return
        }
        guard isRecognizerAvailable else {
            if state == .speaking {
                NSSound.beep()
                onStateChanged?()
                scheduleStateReport(immediate: true)
            } else {
                enterStandby(reportImmediately: true)
                NSSound.beep()
            }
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

    func stopSpeaking(reason: String = "menu") {
        guard !isShutDown, state == .speaking else { return }
        if speakingReminderID != nil {
            dismissActiveReminders(reason: reason, playConfirmSound: reason == "menu")
            return
        }
        interruptSpeechWithoutResume()
        schedulePostSpeechResume(generation: speechGeneration)
    }

    var canPauseSpeech: Bool {
        state == .speaking && outgoingSpeechText != nil && speakingReminderID == nil
    }

    func toggleSpeechPause() {
        guard canPauseSpeech, let generation = activeSpeechGeneration else { return }
        cancelSpeechPauseTimeout()
        isSpeechPaused.toggle()
        if isSpeechPaused {
            audioPlayer?.pause()
            if synthesizer.isSpeaking { synthesizer.pauseSpeaking(at: .immediate) }
            speechPauseTimeoutTask = Task { [weak self] in
                try? await Task.sleep(for: .seconds(VoiceEndpointTimings.playbackPauseLimitSeconds))
                guard !Task.isCancelled, let self, !self.isShutDown, self.isSpeechPaused,
                      self.speechGeneration == generation else { return }
                self.stopSpeaking()
            }
            announceNextRingingReminder()
        } else if let pendingLocalSpeech {
            self.pendingLocalSpeech = nil
            speakWithLocalSynthesizer(pendingLocalSpeech, generation: generation)
        } else if let audioPlayer {
            if !audioPlayer.play() {
                if let activeFallbackSpeechText {
                    speakWithLocalSynthesizer(activeFallbackSpeechText, generation: generation)
                } else {
                    handlePlaybackEnded()
                }
            }
        } else if synthesizer.isPaused {
            synthesizer.continueSpeaking()
        }
        if outgoingSpeechText != nil && wakeWordEnabled && (audioEngine?.isRunning == true) {
            startPlaybackCommandCapture()
        }
        onStateChanged?()
    }

    func dismissActiveReminders(reason: String, playConfirmSound: Bool = true) {
        guard !isShutDown, hasRingingReminder else { return }
        pendingReminderShortAckTask?.cancel()
        pendingReminderShortAckTask = nil
        let previousRounds = reminderDeduplicator
        activeRingingReminders.removeAll()
        reminderDeduplicator.reset()
        reminderAckGeneration &+= 1
        reminderAckTask = Task { [weak self] in
            guard !Task.isCancelled, let self else { return }
            let acknowledged = await self.sendReminderAcknowledgement(reason: reason)
            guard !Task.isCancelled, !self.isShutDown else { return }
            // Read the server again after a failure, keeping rounds already announced deduplicated.
            if !acknowledged {
                self.reminderDeduplicator = previousRounds
            }
            self.reminderAckTask = nil
        }

        if speakingReminderID != nil {
            stopReminderPlayback(playConfirmSound: playConfirmSound)
        } else if playConfirmSound {
            if state == .idle {
                stopAudioCapture()
            }
            NSSound(named: "Pop")?.play()
            if state == .idle {
                enterStandby(reportImmediately: true)
                return
            }
        }
        onStateChanged?()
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
                self.triggerTalkNow()
            } else if self.state == .speaking {
                self.onStateChanged?()
                self.scheduleStateReport(immediate: true)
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
        enterListeningAfterWakeAck = false
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        rolloverTask?.cancel()
        rolloverTask = nil
        pendingWakeAckTask?.cancel()
        pendingWakeAckTask = nil
        pendingReminderShortAckTask?.cancel()
        pendingReminderShortAckTask = nil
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
        pendingWakeAckTask?.cancel()
        pendingWakeAckTask = nil
        pendingReminderShortAckTask?.cancel()
        pendingReminderShortAckTask = nil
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
        enterListeningAfterWakeAck = false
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

        if VoicePlaybackCommand.match(capturedText, wakeWords: wakeWords) == .stop {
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
            // Refresh ttsVoice & wake audio cache in case the turn updated voice persona settings.
            syncVoiceSettingsAndWakeAudio(fetchRemoteVoice: true)
            if let panelCmd = response.panelCommand?.deskPanelCommand {
                onPanelCommand?(panelCmd)
            }
            let preferredSpeech = VoiceTextCleaner.clean(response.speechText, maxLength: 600)
            let fallbackReply = VoiceTextCleaner.clean(response.replyText, maxLength: 600)
            let textToSpeak = preferredSpeech.isEmpty ? fallbackReply : preferredSpeech

            if !textToSpeak.isEmpty {
                beginSpeaking(textToSpeak, voice: response.playbackVoice)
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

    // MARK: - Anti-Echo TTS & 0ms Wake Ack

    private func beginWakeAckPlayback() {
        guard !isShutDown else { return }
        // Guarantee microphone & recognizer are fully stopped before wake ack audio.
        stopAudioCapture()
        ttsFetchTask?.cancel()
        ttsFetchTask = nil
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        stopAudioPlayer()
        stopSynthesizer()

        shouldOpenFollowUpAfterSpeech = false
        enterListeningAfterWakeAck = true
        isSpeechPaused = false
        outgoingSpeechText = nil
        pendingLocalSpeech = nil

        speechGeneration &+= 1
        let generation = speechGeneration
        activeSpeechGeneration = generation

        state = .speaking
        liveTranscript = nil
        reason = nil
        onStateChanged?()
        scheduleStateReport(immediate: true)

        if let audioData = nextCachedWakeAudioData(),
           playAudioData(audioData, generation: generation, fallbackText: "我在呢") {
            return
        }
        speakWithLocalSynthesizer("我在呢", generation: generation)
    }

    private func beginSpeaking(
        _ text: String,
        voice: VoiceTurnPlaybackVoice = .edge(nil),
        reminderID: String? = nil
    ) {
        guard !isShutDown else { return }
        // Replace general recognition with a local session restricted to playback controls.
        stopAudioCapture()
        ttsFetchTask?.cancel()
        ttsFetchTask = nil
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        stopAudioPlayer()
        stopSynthesizer()

        enterListeningAfterWakeAck = false
        outgoingSpeechText = text
        pendingLocalSpeech = nil
        isSpeechPaused = false
        speakingReminderID = reminderID
        var chimeEnd: ContinuousClock.Instant?
        if reminderID != nil {
            shouldOpenFollowUpAfterSpeech = false
            reminderChime = NSSound(named: "Glass")
            if let reminderChime, reminderChime.play() {
                chimeEnd = ContinuousClock.now.advanced(by: .seconds(reminderChime.duration))
            }
        }

        speechGeneration &+= 1
        let generation = speechGeneration
        activeSpeechGeneration = generation

        state = .speaking
        liveTranscript = nil
        reason = nil
        onStateChanged?()
        scheduleStateReport(immediate: true)
        startPlaybackCommandCapture()

        guard case .edge(let edgeVoice) = voice else {
            speakWithLocalSynthesizer(text, generation: generation)
            return
        }

        ttsFetchTask = Task { [weak self] in
            guard let self else { return }
            let audioData = await self.fetchEdgeTtsAudio(text: text, voice: edgeVoice)
            if let chimeEnd {
                try? await ContinuousClock().sleep(until: chimeEnd)
            }
            guard !Task.isCancelled,
                  !self.isShutDown,
                  self.speechGeneration == generation,
                  self.state == .speaking else {
                return
            }
            self.ttsFetchTask = nil
            if let audioData,
               !audioData.isEmpty,
               self.playAudioData(audioData, generation: generation, fallbackText: text) {
                return
            }
            self.speakWithLocalSynthesizer(text, generation: generation)
        }
    }

    private func interruptSpeechWithoutResume() {
        cancelSpeechPauseTimeout()
        ttsFetchTask?.cancel()
        ttsFetchTask = nil
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        enterListeningAfterWakeAck = false
        shouldOpenFollowUpAfterSpeech = false
        speechGeneration &+= 1
        activeSpeechGeneration = nil
        pendingLocalSpeech = nil
        isSpeechPaused = false
        speakingReminderID = nil
        reminderChime?.stop()
        reminderChime = nil
        stopAudioPlayer()
        stopSynthesizer()
        if outgoingSpeechText != nil { stopAudioCapture() }
        outgoingSpeechText = nil
    }

    private func stopReminderPlayback(playConfirmSound: Bool) {
        interruptSpeechWithoutResume()
        if playConfirmSound {
            NSSound(named: "Pop")?.play()
        }
        schedulePostSpeechResume(
            generation: speechGeneration,
            echoGuardMilliseconds: VoiceEndpointTimings.postReminderEchoGuardMilliseconds
        )
    }

    private func stopAudioPlayer() {
        audioPlayer?.delegate = nil
        audioPlayer?.stop()
        audioPlayer = nil
        activeFallbackSpeechText = nil
    }

    private func stopSynthesizer() {
        systemSpeechEchoWindow = ""
        activeUtteranceID = nil
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
    }

    private func nextCachedWakeAudioData() -> Data? {
        guard wakeAudioCacheVoice == currentTtsVoice, !wakeAudioCache.isEmpty else { return nil }
        for offset in 0..<3 {
            let candidateIndex = (wakeAckNextIndex + offset) % 3
            if let data = wakeAudioCache[candidateIndex], !data.isEmpty {
                wakeAckNextIndex = (candidateIndex + 1) % 3
                return data
            }
        }
        return nil
    }

    private func playAudioData(_ data: Data, generation: UInt64, fallbackText: String) -> Bool {
        guard !isShutDown, speechGeneration == generation, state == .speaking else {
            return false
        }
        stopAudioPlayer()
        do {
            let player = try AVAudioPlayer(data: data)
            player.delegate = self
            guard player.prepareToPlay() else {
                player.delegate = nil
                return false
            }
            // Assign before play() so synchronous didFinish callbacks on very short buffers always match.
            audioPlayer = player
            activeFallbackSpeechText = fallbackText
            guard isSpeechPaused || player.play() else {
                stopAudioPlayer()
                return false
            }
            return true
        } catch {
            return false
        }
    }

    private func speakWithLocalSynthesizer(_ text: String, generation: UInt64) {
        guard !isShutDown, speechGeneration == generation, state == .speaking else { return }
        if isSpeechPaused {
            pendingLocalSpeech = text
            return
        }
        stopAudioPlayer()
        stopSynthesizer()
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.preferredChineseVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        activeUtteranceID = ObjectIdentifier(utterance)
        synthesizer.speak(utterance)
    }

    private func schedulePostSpeechResume(generation: UInt64, echoGuardMilliseconds: Int? = nil) {
        postSpeechResumeTask?.cancel()
        cancelSpeechPauseTimeout()
        if outgoingSpeechText != nil { stopAudioCapture() }
        outgoingSpeechText = nil
        pendingLocalSpeech = nil
        isSpeechPaused = false
        let isWakeAck = enterListeningAfterWakeAck
        enterListeningAfterWakeAck = false
        let openFollowUp = isWakeAck ? false : shouldOpenFollowUpAfterSpeech
        shouldOpenFollowUpAfterSpeech = false
        let guardMilliseconds = echoGuardMilliseconds ?? (
            isWakeAck ? VoiceEndpointTimings.postWakeAckEchoGuardMilliseconds : VoiceEndpointTimings.postSpeechEchoGuardMilliseconds
        )

        postSpeechResumeTask = Task { [weak self] in
            // Acoustic tail guard prevents speaker echo from re-triggering wake word or leaking into ASR.
            try? await Task.sleep(for: .milliseconds(guardMilliseconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            guard self.speechGeneration == generation, self.state == .speaking else { return }
            self.speakingReminderID = nil
            self.reminderChime = nil
            let canListen = self.wakeWordEnabled
                && self.isRecognizerAvailable
                && self.micPermission == .granted
                && self.speechPermission == .granted
            if isWakeAck && canListen {
                self.enterListening(
                    source: .wakeWord,
                    initialRemainder: "",
                    keepExistingSession: false,
                    followUp: false
                )
            } else if openFollowUp && canListen {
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

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            self?.handleAudioPlayerEnded(playerID: playerID, successfully: flag)
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            self?.handleAudioPlayerEnded(playerID: playerID, successfully: false)
        }
    }

    private func handleAudioPlayerEnded(playerID: ObjectIdentifier, successfully: Bool) {
        guard let currentPlayer = audioPlayer, ObjectIdentifier(currentPlayer) == playerID else {
            return
        }
        let fallbackText = activeFallbackSpeechText
        stopAudioPlayer()
        if !successfully,
           let fallbackText,
           !fallbackText.isEmpty,
           let generation = activeSpeechGeneration,
           generation == speechGeneration,
           state == .speaking {
            speakWithLocalSynthesizer(fallbackText, generation: generation)
            return
        }
        handlePlaybackEnded()
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let utteranceID = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            self?.handleSynthesizerEnded(utteranceID: utteranceID)
        }
    }

    nonisolated func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer, willSpeakRangeOfSpeechString characterRange: NSRange, utterance: AVSpeechUtterance
    ) {
        let utteranceID = ObjectIdentifier(utterance)
        let window = VoicePlaybackCommand.echoWindow(utterance.speechString, spokenRange: characterRange)
        Task { @MainActor [weak self] in
            guard let self, self.activeUtteranceID == utteranceID else { return }
            self.systemSpeechEchoWindow = window
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let utteranceID = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            self?.handleSynthesizerEnded(utteranceID: utteranceID)
        }
    }

    private func handleSynthesizerEnded(utteranceID: ObjectIdentifier) {
        guard activeUtteranceID == utteranceID else { return }
        activeUtteranceID = nil
        handlePlaybackEnded()
    }

    private func handlePlaybackEnded() {
        guard let generation = activeSpeechGeneration, generation == speechGeneration else {
            return
        }
        activeSpeechGeneration = nil
        guard state == .speaking else {
            enterListeningAfterWakeAck = false
            return
        }
        schedulePostSpeechResume(
            generation: generation,
            echoGuardMilliseconds: speakingReminderID == nil ? nil : VoiceEndpointTimings.postReminderEchoGuardMilliseconds
        )
    }

    // MARK: - Audio Capture & Offline Recognition

    private func startWakeWordCapture() -> Bool {
        guard ensureAudioEngineRunning(), startRecognitionSession() else {
            return false
        }
        scheduleWakeRollover()
        return true
    }

    private func startPlaybackCommandCapture() {
        guard wakeWordEnabled, state == .speaking, outgoingSpeechText != nil else { return }
        guard ensureAudioEngineRunning(), startRecognitionSession(playbackCommandsOnly: true) else {
            stopAudioCapture()
            return
        }
        scheduleWakeRollover()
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

    private func startRecognitionSession(playbackCommandsOnly: Bool = false) -> Bool {
        guard let recognizer = speechRecognizer ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else {
            return false
        }
        speechRecognizer = recognizer

        clearPlaybackCommandCandidate()
        recognitionGeneration &+= 1
        let generation = recognitionGeneration

        audioTapBridge.setRequest(nil)
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
        recognitionTask = nil

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = playbackCommandsOnly ? .confirmation : .dictation
        request.contextualStrings = playbackCommandsOnly ? VoicePlaybackCommand.hints : wakeWords
        request.requiresOnDeviceRecognition = true

        recognitionRequest = request
        recognitionSessionStartedAt = Date()
        audioTapBridge.setRequest(request)

        recognitionTask = Self.makeRecognitionTask(
            recognizer: recognizer, request: request, playbackCommandsOnly: playbackCommandsOnly
        ) { [weak self] transcript, isFinal, errorDescription in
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
        clearPlaybackCommandCandidate()
        recognitionGeneration &+= 1
        rolloverTask?.cancel()
        rolloverTask = nil
        pendingWakeAckTask?.cancel()
        pendingWakeAckTask = nil
        pendingReminderShortAckTask?.cancel()
        pendingReminderShortAckTask = nil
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
            let match = VoiceWakeMatcher.match(transcript: transcript, wakeWords: wakeWords)
            if let match, !match.remainder.isEmpty {
                pendingReminderShortAckTask?.cancel()
                pendingReminderShortAckTask = nil
                pendingWakeAckTask?.cancel()
                pendingWakeAckTask = nil
                if hasRingingReminder {
                    dismissActiveReminders(reason: "wake_word", playConfirmSound: false)
                }
                NSSound(named: "Glass")?.play()
                enterListening(source: .wakeWord, initialRemainder: match.remainder, keepExistingSession: true)
                return
            }

            if hasRingingReminder {
                let ackMatch = VoiceReminderAckMatcher.match(transcript: transcript)
                if ackMatch == .strong || (ackMatch == .short && isFinal) || (match != nil && isFinal) {
                    pendingReminderShortAckTask?.cancel()
                    pendingReminderShortAckTask = nil
                    pendingWakeAckTask?.cancel()
                    pendingWakeAckTask = nil
                    dismissActiveReminders(reason: match != nil ? "wake_word" : "voice_ack")
                    return
                }
                if ackMatch == .short {
                    if pendingReminderShortAckTask == nil {
                        pendingReminderShortAckTask = Task { [weak self] in
                            try? await Task.sleep(for: .milliseconds(280))
                            guard !Task.isCancelled, let self, !self.isShutDown else { return }
                            self.pendingReminderShortAckTask = nil
                            guard self.state == .idle, self.recognitionGeneration == generation, self.hasRingingReminder else { return }
                            self.dismissActiveReminders(reason: "voice_ack")
                        }
                    }
                    return
                }
                pendingReminderShortAckTask?.cancel()
                pendingReminderShortAckTask = nil
            }

            if match != nil {
                // Wait briefly for a command following a partial wake word.
                if pendingWakeAckTask == nil {
                    pendingWakeAckTask = Task { [weak self] in
                        try? await Task.sleep(for: .milliseconds(280))
                        guard !Task.isCancelled, let self, !self.isShutDown else { return }
                        self.pendingWakeAckTask = nil
                        guard self.state == .idle, self.recognitionGeneration == generation else { return }
                        if self.hasRingingReminder {
                            self.dismissActiveReminders(reason: "wake_word")
                        } else {
                            self.beginWakeAckPlayback()
                        }
                    }
                }
                return
            }

            if isFinal || errorDescription != nil {
                scheduleRecognitionRestart(hadError: errorDescription != nil)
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

        case .speaking:
            guard outgoingSpeechText != nil else { return }
            if let command = VoicePlaybackCommand.match(
                transcript, wakeWords: wakeWords, audibleText: audibleSpeechText()
            ), command == .stop || (command == .pause && canPauseSpeech && !isSpeechPaused)
                || (command == .resume && isSpeechPaused) {
                if isFinal {
                    clearPlaybackCommandCandidate()
                    applyPlaybackCommand(command)
                } else if pendingPlaybackCommand != command {
                    clearPlaybackCommandCandidate()
                    pendingPlaybackCommand = command
                    playbackCommandTask = Task { [weak self] in
                        // Let a partial command prefix settle before acting on it.
                        try? await Task.sleep(for: .milliseconds(VoiceEndpointTimings.playbackCommandSettleMilliseconds))
                        guard !Task.isCancelled, let self, !self.isShutDown,
                              self.recognitionGeneration == generation, self.state == .speaking else { return }
                        self.clearPlaybackCommandCandidate()
                        self.applyPlaybackCommand(command)
                    }
                }
                return
            }
            clearPlaybackCommandCandidate()
            if isFinal || errorDescription != nil {
                scheduleRecognitionRestart(hadError: errorDescription != nil)
            }

        default:
            break
        }
    }

    private func clearPlaybackCommandCandidate() {
        playbackCommandTask?.cancel()
        playbackCommandTask = nil
        pendingPlaybackCommand = nil
    }

    private func audibleSpeechText() -> String {
        guard !isSpeechPaused, let outgoingSpeechText else { return "" }
        if let audioPlayer, audioPlayer.isPlaying {
            return VoicePlaybackCommand.echoWindow(
                outgoingSpeechText, elapsed: audioPlayer.currentTime, duration: audioPlayer.duration
            )
        }
        return synthesizer.isSpeaking ? systemSpeechEchoWindow : ""
    }

    private func cancelSpeechPauseTimeout() {
        speechPauseTimeoutTask?.cancel()
        speechPauseTimeoutTask = nil
    }

    private func applyPlaybackCommand(_ command: VoicePlaybackCommand) {
        switch command {
        case .stop:
            stopSpeaking(reason: "voice_ack")
        case .pause where !isSpeechPaused, .resume where isSpeechPaused:
            toggleSpeechPause()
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
            if self.state == .speaking {
                self.startPlaybackCommandCapture()
                return
            }
            guard self.state == .idle else { return }
            // Seamlessly recycle the recognition task every 45s to avoid Apple's 60s task limit.
            if self.ensureAudioEngineRunning(), self.startRecognitionSession() {
                self.scheduleWakeRollover()
            } else {
                self.enterStandby(reportImmediately: true)
            }
        }
    }

    private func scheduleRecognitionRestart(hadError: Bool) {
        let capturedGeneration = recognitionGeneration
        if hadError {
            consecutiveRecognitionErrors = min(consecutiveRecognitionErrors + 1, 6)
        } else {
            consecutiveRecognitionErrors = 0
        }
        let delayMs = hadError ? min(400 * consecutiveRecognitionErrors, 3000) : 250

        restartRetryTask?.cancel()
        restartRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard !Task.isCancelled, let self, !self.isShutDown,
                  self.recognitionGeneration == capturedGeneration else { return }
            if self.state == .speaking {
                self.startPlaybackCommandCapture()
                return
            }
            guard self.state == .idle else { return }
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
            } else if self.state == .speaking && self.outgoingSpeechText != nil
                        && (self.inputDeviceName != previousDevice || self.audioEngine?.isRunning != true) {
                self.stopAudioCapture()
                self.startPlaybackCommandCapture()
            } else if self.inputDeviceName != previousDevice {
                self.scheduleStateReport(immediate: true)
            }
        }
    }

    private func cancelAllTimersAndAsyncWork() {
        rolloverTask?.cancel()
        silenceEndpointTask?.cancel()
        noSpeechTimeoutTask?.cancel()
        maxListeningTask?.cancel()
        restartRetryTask?.cancel()
        postSpeechResumeTask?.cancel()
        ttsFetchTask?.cancel()
        wakeAudioSyncTask?.cancel()
        voiceSettingsTask?.cancel()
        turnTask?.cancel()
        permissionTask?.cancel()
        wakeResumeTask?.cancel()
        configChangeTask?.cancel()
        transcriptThrottleTask?.cancel()
        statePostTask?.cancel()
        reminderPollTask?.cancel()
        reminderAckTask?.cancel()

        rolloverTask = nil
        silenceEndpointTask = nil
        noSpeechTimeoutTask = nil
        maxListeningTask = nil
        restartRetryTask = nil
        postSpeechResumeTask = nil
        ttsFetchTask = nil
        wakeAudioSyncTask = nil
        voiceSettingsTask = nil
        turnTask = nil
        permissionTask = nil
        wakeResumeTask = nil
        configChangeTask = nil
        transcriptThrottleTask = nil
        statePostTask = nil
        reminderPollTask = nil
        reminderAckTask = nil
        pendingStatePayload = nil
    }

    // MARK: - Reminder Polling & Acknowledgement

    private func startReminderPolling() {
        guard reminderPollTask == nil else { return }
        reminderPollTask = Task { [weak self] in
            let clock = ContinuousClock()
            while !Task.isCancelled {
                guard self != nil else { return }
                let nextPoll = clock.now.advanced(by: .seconds(1))
                await self?.pollReminders()
                try? await clock.sleep(until: nextPoll)
            }
        }
    }

    private func pollReminders() async {
        guard reminderAckTask == nil,
              let request = try? VoiceAPIRequestBuilder.buildReminderListRequest(origin: origin) else { return }
        let ackGeneration = reminderAckGeneration
        guard let (data, response) = try? await session.data(for: request),
              !Task.isCancelled, !isShutDown,
              reminderAckTask == nil, reminderAckGeneration == ackGeneration,
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              let snapshot = try? JSONDecoder().decode(VoiceReminderListResponse.self, from: data) else { return }
        updateRingingReminders(snapshot.ringing)
    }

    private func updateRingingReminders(_ ringing: [VoiceReminderItem]) {
        if activeRingingReminders != ringing {
            activeRingingReminders = ringing
            onStateChanged?()
        }
        if ringing.isEmpty {
            reminderDeduplicator.reset()
        }
        if let speakingReminderID, !ringing.contains(where: { $0.id == speakingReminderID }) {
            stopReminderPlayback(playConfirmSound: false)
            return
        }

        announceNextRingingReminder()
    }

    private func announceNextRingingReminder() {
        switch state {
        case .speaking where isSpeechPaused, .idle, .muted, .unavailable:
            break
        case .listening, .thinking, .speaking:
            return
        }
        guard let item = activeRingingReminders.first(where: {
            reminderDeduplicator.shouldPlay(id: $0.id, ringCount: $0.ringCount)
        }) else { return }
        if isSpeechPaused { interruptSpeechWithoutResume() }
        beginSpeaking(VoiceReminderSpeech.speechText(for: item), reminderID: item.id)
    }

    private func sendReminderAcknowledgement(reason: String) async -> Bool {
        guard let token = VoiceBridgeToken.load(from: tokenURL),
              let request = try? VoiceAPIRequestBuilder.buildReminderAckRequest(origin: origin, reason: reason, token: token),
              let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return false }
        struct Acknowledgement: Decodable {
            let ok: Bool
        }
        return (try? JSONDecoder().decode(Acknowledgement.self, from: data))?.ok == true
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

    private func syncVoiceSettingsAndWakeAudio(fetchRemoteVoice: Bool) {
        guard !isShutDown else { return }
        wakeAudioSyncGeneration &+= 1
        let syncGen = wakeAudioSyncGeneration
        let localEpoch = localVoiceSelectionEpoch
        let allowRemoteVoiceSync = fetchRemoteVoice && voiceSettingsTask == nil
        wakeAudioSyncTask?.cancel()
        wakeAudioSyncTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.wakeAudioSyncGeneration == syncGen {
                    self.wakeAudioSyncTask = nil
                }
            }

            if allowRemoteVoiceSync, let remoteVoice = await self.fetchRemoteTtsVoice() {
                guard !Task.isCancelled, !self.isShutDown, self.wakeAudioSyncGeneration == syncGen else {
                    return
                }
                if self.voiceSettingsTask == nil && self.localVoiceSelectionEpoch == localEpoch && remoteVoice != self.currentTtsVoice {
                    self.currentTtsVoice = remoteVoice
                    self.wakeAudioCache.removeAll()
                    self.wakeAudioCacheVoice = remoteVoice
                    self.onStateChanged?()
                }
            }

            guard !Task.isCancelled, !self.isShutDown, self.wakeAudioSyncGeneration == syncGen else {
                return
            }

            let targetVoice = self.currentTtsVoice
            if self.wakeAudioCacheVoice != targetVoice {
                self.wakeAudioCache.removeAll()
                self.wakeAudioCacheVoice = targetVoice
            }
            if self.wakeAudioCache.count == 3 {
                return
            }

            // Initial attempt + up to 2 lightweight retries (4s, 12s) when server returns 204 during warm-up.
            let retryDelaysSeconds: [Int] = [0, 4, 12]
            for delaySeconds in retryDelaysSeconds {
                if delaySeconds > 0 {
                    try? await Task.sleep(for: .seconds(delaySeconds))
                }
                guard !Task.isCancelled,
                      !self.isShutDown,
                      self.wakeAudioSyncGeneration == syncGen,
                      self.currentTtsVoice == targetVoice else {
                    return
                }

                var shouldRetry = false
                for index in 0..<3 {
                    if self.wakeAudioCache[index] != nil && self.wakeAudioCacheVoice == targetVoice {
                        continue
                    }
                    let outcome = await self.fetchWakeAudio(index: index, voice: targetVoice)
                    guard !Task.isCancelled,
                          !self.isShutDown,
                          self.wakeAudioSyncGeneration == syncGen,
                          self.currentTtsVoice == targetVoice else {
                        return
                    }
                    switch outcome {
                    case .audio(let data):
                        self.wakeAudioCache[index] = data
                        self.wakeAudioCacheVoice = targetVoice
                    case .notReady204, .transientFailure:
                        shouldRetry = true
                    case .permanentFailure:
                        break
                    }
                }

                if self.wakeAudioCache.count == 3 || !shouldRetry {
                    return
                }
            }
        }
    }

    private enum WakeAudioFetchOutcome: Sendable {
        case audio(Data)
        case notReady204
        case transientFailure
        case permanentFailure
    }

    private func fetchRemoteTtsVoice() async -> VoiceTtsVoice? {
        guard let request = try? VoiceAPIRequestBuilder.buildVoiceSnapshotRequest(origin: origin) else {
            return nil
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode) else {
                return nil
            }
            let summary = try JSONDecoder().decode(VoiceSnapshotSummary.self, from: data)
            return summary.ttsVoice
        } catch {
            return nil
        }
    }

    private func fetchWakeAudio(index: Int, voice: VoiceTtsVoice) async -> WakeAudioFetchOutcome {
        guard let request = try? VoiceAPIRequestBuilder.buildWakeAudioRequest(
            origin: origin,
            index: index,
            voice: voice
        ) else {
            return .permanentFailure
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .transientFailure
            }
            if http.statusCode == 204 {
                return .notReady204
            }
            if (200..<300).contains(http.statusCode), !data.isEmpty {
                let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased() ?? ""
                if contentType.contains("audio/") || contentType.contains("application/octet-stream") {
                    return .audio(data)
                }
                return .transientFailure
            }
            if (400..<500).contains(http.statusCode) {
                return .permanentFailure
            }
            return .transientFailure
        } catch {
            return .transientFailure
        }
    }

    private func fetchEdgeTtsAudio(text: String, voice: VoiceTtsVoice?) async -> Data? {
        guard let token = VoiceBridgeToken.load(from: tokenURL) else { return nil }
        guard let request = try? VoiceAPIRequestBuilder.buildTtsRequest(
            origin: origin,
            text: text,
            voice: voice,
            token: token
        ) else {
            return nil
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  !data.isEmpty else {
                return nil
            }
            return data
        } catch {
            return nil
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
        playbackCommandsOnly: Bool,
        onUpdate: @escaping @Sendable (String, Bool, String?) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            var transcript = result?.bestTranscription.formattedString ?? ""
            if playbackCommandsOnly, let segments = result?.bestTranscription.segments {
                transcript = VoicePlaybackCommand.latestPhrase(
                    transcript,
                    segments: segments.map { ($0.substring, $0.timestamp, $0.duration) }
                )
            }
            let isFinal = result?.isFinal ?? false
            let errorText = error?.localizedDescription
            onUpdate(transcript, isFinal, errorText)
        }
    }
}
