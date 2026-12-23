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
    private struct BufferedFrame {
        let buffer: AVAudioPCMBuffer
        let hostTime: UInt64
    }

    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var lastVoiceActivity: ContinuousClock.Instant?
    private var tapEpoch: UInt64 = 0
    private var privacyEpoch: UInt64 = 0
    private var minAcceptedHostTime: UInt64 = 0
    private var minPreRollHostTime: UInt64 = 0
    private var playbackGuardHostTime: UInt64 = 0
    private var heardAfterPlaybackGuard = false
    private var preRoll = VoicePreRollQueue<BufferedFrame>(maxDuration: VoiceEndpointTimings.preRollMaxSeconds)

    func beginEngineTap() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        tapEpoch &+= 1
        minPreRollHostTime = 0
        privacyEpoch &+= 1
        preRoll.clear()
        playbackGuardHostTime = 0
        heardAfterPlaybackGuard = false
        lastVoiceActivity = nil
        return tapEpoch
    }

    func invalidateEngineTap() {
        lock.lock()
        tapEpoch &+= 1
        minPreRollHostTime = 0
        privacyEpoch &+= 1
        preRoll.clear()
        playbackGuardHostTime = 0
        heardAfterPlaybackGuard = false
        lastVoiceActivity = nil
        lock.unlock()
    }

    func setPreRollBuffering(
        _ enabled: Bool,
        clearWhenDisabled: Bool = true,
        acceptFromNow: Bool = false,
        preRollFromNow: Bool = false
    ) {
        lock.lock()
        if !enabled && clearWhenDisabled {
            privacyEpoch &+= 1
            lastVoiceActivity = nil
            playbackGuardHostTime = 0
            heardAfterPlaybackGuard = false
        }
        if acceptFromNow {
            minAcceptedHostTime = mach_absolute_time()
            minPreRollHostTime = minAcceptedHostTime
            preRoll.clear()
            lastVoiceActivity = nil
            playbackGuardHostTime = 0
            heardAfterPlaybackGuard = false
        } else if preRollFromNow {
            // A delayed tap can straddle the end of the prompt. Exclude it only
            // from replay, without invalidating the live request or its epoch.
            minPreRollHostTime = mach_absolute_time()
            preRoll.clear()
        }
        preRoll.setEnabled(enabled, clearWhenDisabled: clearWhenDisabled)
        lock.unlock()
    }

    func clearPreRoll(acceptFromNow: Bool = false) {
        lock.lock()
        privacyEpoch &+= 1
        if acceptFromNow {
            minAcceptedHostTime = mach_absolute_time()
            minPreRollHostTime = minAcceptedHostTime
        }
        preRoll.clear()
        playbackGuardHostTime = 0
        heardAfterPlaybackGuard = false
        lastVoiceActivity = nil
        lock.unlock()
    }

    func disableReplayForCurrentRequest() {
        lock.lock()
        defer { lock.unlock() }
        privacyEpoch &+= 1
        preRoll.setEnabled(false, clearWhenDisabled: true)
    }

    func armPostPlaybackBuffer(echoGuardSeconds: TimeInterval = VoiceFollowUpAudio.echoGuardSeconds) {
        lock.lock()
        defer { lock.unlock() }
        privacyEpoch &+= 1
        let boundary = mach_absolute_time()
        minAcceptedHostTime = boundary
        minPreRollHostTime = boundary
        playbackGuardHostTime = boundary + AVAudioTime.hostTime(forSeconds: echoGuardSeconds)
        heardAfterPlaybackGuard = false
        lastVoiceActivity = nil
        preRoll.clear()
        preRoll.setEnabled(true)
    }

    func postPlaybackGuardState() -> VoicePostPlaybackGuardState {
        lock.lock()
        defer { lock.unlock() }
        return VoiceFollowUpAudio.guardState(
            guardHostTime: playbackGuardHostTime, heardAfterGuard: heardAfterPlaybackGuard
        )
    }

    func discardPlaybackTail() {
        lock.lock()
        defer { lock.unlock() }
        minAcceptedHostTime = max(minAcceptedHostTime, playbackGuardHostTime)
        minPreRollHostTime = max(minPreRollHostTime, minAcceptedHostTime)
        playbackGuardHostTime = 0
        heardAfterPlaybackGuard = false
    }

    private static let hostTimebase: (numer: UInt64, denom: UInt64) = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return (UInt64(max(1, info.numer)), UInt64(max(1, info.denom)))
    }()

    private static func elapsedNanoseconds(from startHostTime: UInt64, to endHostTime: UInt64) -> UInt64? {
        guard startHostTime > 0, endHostTime >= startHostTime else { return nil }
        let delta = endHostTime - startHostTime
        let (product, overflow) = delta.multipliedReportingOverflow(by: hostTimebase.numer)
        if overflow {
            return (delta / hostTimebase.denom).multipliedReportingOverflow(by: hostTimebase.numer).partialValue
        }
        return product / hostTimebase.denom
    }

    private static func maxAgeNanoseconds(_ duration: Duration) -> UInt64 {
        let components = duration.components
        guard components.seconds >= 0 else { return 0 }
        let secNanos = UInt64(components.seconds) * 1_000_000_000
        let attoNanos = UInt64(max(0, components.attoseconds) / 1_000_000_000)
        return secNanos + attoNanos
    }

    @discardableResult
    func setRequest(
        _ newRequest: SFSpeechAudioBufferRecognitionRequest?,
        replayPreRoll: Bool = false,
        replayMaxAge: Duration? = nil,
        clearPreRoll: Bool = false,
        acceptFromNow: Bool = false
    ) -> (replayedBuffers: Int, replayedMs: Int) {
        lock.lock()
        defer { lock.unlock() }
        if clearPreRoll {
            privacyEpoch &+= 1
            preRoll.clear()
            playbackGuardHostTime = 0
            heardAfterPlaybackGuard = false
        }
        if acceptFromNow {
            minAcceptedHostTime = mach_absolute_time()
            minPreRollHostTime = minAcceptedHostTime
            preRoll.clear()
            playbackGuardHostTime = 0
            heardAfterPlaybackGuard = false
        }
        request = newRequest
        lastVoiceActivity = nil
        var replayedBuffers = 0
        var replayedSeconds: Double = 0
        if let newRequest, replayPreRoll {
            let maxAge = replayMaxAge ?? .milliseconds(Int64(VoiceEndpointTimings.preRollMaxSeconds * 1000))
            let maxAgeNanos = Self.maxAgeNanoseconds(maxAge)
            let nowHostTime = mach_absolute_time()
            let floorHostTime = max(minAcceptedHostTime, minPreRollHostTime)
            for frame in preRoll.drain(maxAge: maxAge) {
                guard let ageNanos = Self.elapsedNanoseconds(from: frame.hostTime, to: nowHostTime),
                      ageNanos <= maxAgeNanos else {
                    continue
                }
                let skipped = Self.framesBefore(floorHostTime, buffer: frame.buffer, hostTime: frame.hostTime)
                if skipped == 0 {
                    newRequest.append(frame.buffer)
                    replayedBuffers += 1
                    if frame.buffer.format.sampleRate > 0 {
                        replayedSeconds += Double(frame.buffer.frameLength) / frame.buffer.format.sampleRate
                    }
                } else if let cropped = VoiceFollowUpAudio.copyPCMBuffer(frame.buffer, dropping: skipped) {
                    newRequest.append(cropped)
                    replayedBuffers += 1
                    if cropped.format.sampleRate > 0 {
                        replayedSeconds += Double(cropped.frameLength) / cropped.format.sampleRate
                    }
                }
            }
        }
        return (replayedBuffers, Int((replayedSeconds * 1000).rounded()))
    }

    func append(_ buffer: AVAudioPCMBuffer, hostTime: UInt64, tapEpoch frameTapEpoch: UInt64) {
        let frameCount = Int(buffer.frameLength)
        guard frameCount > 0 else { return }

        lock.lock()
        let activeTapEpoch = tapEpoch
        let capturedPrivacyEpoch = privacyEpoch
        let shouldBuffer = preRoll.isEnabled
        let floorHostTime = minAcceptedHostTime
        let guardHostTime = playbackGuardHostTime
        lock.unlock()

        guard frameTapEpoch == activeTapEpoch else { return }
        let skipped = Self.framesBefore(floorHostTime, buffer: buffer, hostTime: hostTime)
        guard skipped < frameCount else { return }
        let acceptedHostTime = max(hostTime, floorHostTime)
        let accepted: AVAudioPCMBuffer
        if skipped > 0 {
            guard let cropped = VoiceFollowUpAudio.copyPCMBuffer(buffer, dropping: skipped) else { return }
            accepted = cropped
        } else {
            accepted = buffer
        }
        let keptFrames = Int(accepted.frameLength)
        let duration = accepted.format.sampleRate > 0 ? Double(keptFrames) / accepted.format.sampleRate : 0
        let guarded = Self.framesBefore(guardHostTime, buffer: buffer, hostTime: hostTime)
        let hasVoiceEnergy = Self.hasSpeechEnergy(in: accepted, after: max(0, guarded - skipped))
        let copied = shouldBuffer ? (skipped > 0 ? accepted : VoiceFollowUpAudio.copyPCMBuffer(accepted)) : nil

        lock.lock()
        defer { lock.unlock() }
        guard frameTapEpoch == tapEpoch else { return }
        if minAcceptedHostTime > 0 && acceptedHostTime < minAcceptedHostTime {
            return
        }
        if let copied, preRoll.isEnabled, capturedPrivacyEpoch == privacyEpoch, acceptedHostTime >= minPreRollHostTime {
            preRoll.append(BufferedFrame(buffer: copied, hostTime: acceptedHostTime), duration: duration, capturedAt: .now)
        }
        if hasVoiceEnergy && capturedPrivacyEpoch == privacyEpoch {
            lastVoiceActivity = .now
        }
        if capturedPrivacyEpoch == privacyEpoch {
            if hasVoiceEnergy && guardHostTime > 0 && guardHostTime == playbackGuardHostTime {
                heardAfterPlaybackGuard = true
            }
            request?.append(accepted)
        }
    }

    func heardAudio(within duration: Duration) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return lastVoiceActivity.map { $0.duration(to: .now) < duration } ?? false
    }

    private static func framesBefore(_ boundary: UInt64, buffer: AVAudioPCMBuffer, hostTime: UInt64) -> Int {
        guard boundary > hostTime else { return 0 }
        let count = Int(buffer.frameLength)
        guard let elapsed = elapsedNanoseconds(from: hostTime, to: boundary) else { return count }
        return VoiceFollowUpAudio.skippedFrames(gapNanoseconds: elapsed, sampleRate: buffer.format.sampleRate, frameCount: count)
    }

    private static func hasSpeechEnergy(in buffer: AVAudioPCMBuffer, after start: Int = 0) -> Bool {
        let frameCount = Int(buffer.frameLength)
        guard start < frameCount else { return false }
        guard let samples = buffer.floatChannelData?[0] else { return false }
        let sampleStride = max(1, buffer.stride)
        var energy: Float = 0
        for index in stride(from: start, to: frameCount, by: 4) {
            let sample = samples[index * sampleStride]
            energy += sample * sample
        }
        let count = (frameCount - start + 3) / 4
        return energy / Float(count) >= 0.000_025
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
    private let liveAudio: GeminiLiveAudioClient
    private let audioTapBridge = AudioTapBridge()
    private let diagLogger = VoiceDiagnosticLogger()
    private let synthesizer = AVSpeechSynthesizer()
    private let wakeFeedbackSynthesizer = AVSpeechSynthesizer()
    private let liveCueSynthesizer = AVSpeechSynthesizer()

    private let configuredWakeWords: [String]
    private(set) var wakeWords: [String]
    private var pendingWakeWords: [String]?
    var primaryWakeWord: String { wakeWords.first ?? "你好小桌" }

    private(set) var state: VoiceLifecycleState = .unavailable {
        didSet { capturePrivacy.stateChanged(to: state) }
    }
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
    var onVisionCommand: ((VisionCommandEvent) -> Void)?
    var offlineVisionReply: ((VisionOfflineAction) -> String)?
    var offlineVisionHandler: ((VisionOfflineAction) -> (speech: String, afterSpeech: (() -> Void)?))?
    var onSpeechFinished: (() -> Void)?
    private var homeworkMutesWorkVoice = false
    private var pendingPostSpeechAction: (() -> Void)?

    private(set) var isLiveActive = false
    private var isSleeping = false
    private var liveResumeTask: Task<Void, Never>?
    private var liveCueUtteranceID: ObjectIdentifier?
    private var liveCueContinuation: CheckedContinuation<Bool, Never>?
    private var liveCueTimeoutTask: Task<Void, Never>?
    private var liveNotice: (message: String, expires: ContinuousClock.Instant)?
    private var offlineVoiceSuspended: Bool { isSleeping || isLiveActive || liveResumeTask != nil }

    var statusMenuTitle: String {
        if isLiveActive { return "实时对话（Live）" }
        if let liveNotice, liveNotice.expires > .now { return liveNotice.message }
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
    private var recognitionSessionStartedAt: ContinuousClock.Instant = .now
    private var consecutiveRecognitionErrors = 0

    private var activeTriggerSource: VoiceTriggerSource = .wakeWord
    private var capturePrivacy = VoiceCapturePrivacy()
    private var recognitionIncludesAcceptedWake = false
    private var allowEmbeddedWakeInCurrentSession = false
    private var followUpDeadline: ContinuousClock.Instant?
    private var shouldOpenFollowUpAfterSpeech = false
    private var wakeExchange: VoiceWakeExchange?
    private var wakeFeedbackUtteranceID: ObjectIdentifier?
    private var wakeFeedbackPlayback: (player: AVAudioPlayer, audio: Data)?
    private var wakePlaybackVoice: VoiceTurnPlaybackVoice = .local
    private var wakeAudio: Data?

    private var localVoiceSelectionEpoch: UInt64 = 0

    private var speechGeneration: UInt64 = 0
    private var activeSpeechGeneration: UInt64?
    private var audioPlayer: AVAudioPlayer?
    private var activeFallbackSpeechText: String?
    private var pendingSpeechTail: (text: String, audio: Task<Data?, Never>)?
    private var activeUtteranceID: ObjectIdentifier?
    private var fullSpeechReplyText: String?
    private var outgoingSpeechText: String?
    private var pendingLocalSpeech: String?
    private var pendingPlaybackCommand: VoicePlaybackCommand?
    private var playbackCommandTask: Task<Void, Never>?
    private var speechPauseTimeoutTask: Task<Void, Never>?
    private var stoppedBadgeTask: Task<Void, Never>?
    private var systemSpeechEchoWindow = ""
    private(set) var isSpeechPaused = false
    private var speakingReminderID: String?
    private var reminderChime: NSSound?

    private var reminderDeduplicator = VoiceReminderDeduplicator()
    private var reminderAckGeneration: UInt64 = 0
    private var gestureDismissedReminderUntil: [String: Date] = [:]
    private var reminderPollTask: Task<Void, Never>?
    private struct PendingHomeReceipt {
        let id: UUID
        let deadline: ContinuousClock.Instant
        let voice: VoiceTurnPlaybackVoice
    }
    private var pendingHomeReceipts: [PendingHomeReceipt] = []
    private var reminderAckTask: Task<Void, Never>?

    private var rolloverTask: Task<Void, Never>?
    private var pendingWakeAckTask: Task<Void, Never>?
    private var pendingReminderShortAckTask: Task<Void, Never>?
    private var silenceEndpointTask: Task<Void, Never>?
    private var dismissalSettleTask: Task<Void, Never>?
    private var postWakeFeedbackResetTask: Task<Void, Never>?
    private var noSpeechTimeoutTask: Task<Void, Never>?
    private var maxListeningTask: Task<Void, Never>?
    private var restartRetryTask: Task<Void, Never>?
    private var postSpeechResumeTask: Task<Void, Never>?
    private var ttsFetchTask: Task<Void, Never>?
    private var remoteVoiceSyncTask: Task<Void, Never>?
    private var voiceSettingsTask: Task<Void, Never>?
    private var turnTask: Task<Void, Never>?
    private var permissionTask: Task<Void, Never>?
    private var wakeResumeTask: Task<Void, Never>?
    private var configChangeTask: Task<Void, Never>?

    private var transcriptThrottleTask: Task<Void, Never>?
    private var nextTranscriptReportAt: ContinuousClock.Instant = .now
    private var statePostTask: Task<Void, Never>?
    private var pendingStatePayloads: [VoiceStateUpdateRequest] = []

    private var audioConfigObserver: NSObjectProtocol?
    private var isShutDown = false

    init(
        origin: LoopbackOrigin,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        tokenURL: URL = VoiceBridgeToken.defaultURL
    ) {
        self.origin = origin
        self.tokenURL = tokenURL
        liveAudio = GeminiLiveAudioClient(origin: origin, tokenURL: tokenURL)
        let initialWakeWords = VoiceWakeMatcher.resolveWakeWords(environment: environment)
        self.configuredWakeWords = initialWakeWords
        self.wakeWords = initialWakeWords

        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpAdditionalHeaders = nil
        self.session = URLSession(configuration: config, delegate: sessionDelegate, delegateQueue: nil)

        super.init()
        synthesizer.delegate = self
        wakeFeedbackSynthesizer.delegate = self
        liveCueSynthesizer.delegate = self
        liveAudio.onBeforeStartAudio = { [weak self] in
            guard let self, !self.isShutDown, !self.isSleeping else { return }
            await self.speakLiveCue(GeminiLiveStateMachine.enteredAnnouncement, tailMilliseconds: 180)
        }
        liveAudio.onDiagnostics = { [weak self] diag, end in
            self?.diagLogger.log(event: "live_session_end", fields: [
                "vpEnabled": diag.voiceProcessingEnabled,
                "chunks": diag.chunksReceived,
                "underruns": diag.underrunCount,
                "interrupts": diag.interruptCount,
                "closeReason": end.closeReason.rawValue,
            ])
        }
        liveAudio.onSessionEnded = { [weak self] end in self?.finishLive(end) }
    }

    func start() {
        guard !isShutDown else { return }
        if speechRecognizer == nil {
            speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
        }
        installAudioConfigObserver()
        refreshSystemStatus()
        enterStandby()
        syncVoiceSettings()
        startReminderPolling()
    }

    func shutdown() {
        isShutDown = true
        cancelLiveCue()
        liveResumeTask?.cancel()
        liveResumeTask = nil
        liveAudio.shutdown()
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
        isSleeping = true
        cancelLiveCue()
        liveResumeTask?.cancel()
        liveResumeTask = nil
        liveAudio.stopAndWait(.sleep)
        reminderPollTask?.cancel()
        reminderPollTask = nil
        wakeResumeTask?.cancel()
        wakeResumeTask = nil
        configChangeTask?.cancel()
        configChangeTask = nil
        turnTask?.cancel()
        turnTask = nil
        remoteVoiceSyncTask?.cancel()
        remoteVoiceSyncTask = nil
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
        scheduleStateReport()
    }

    func resumeAfterWake() {
        guard !isShutDown else { return }
        wakeResumeTask?.cancel()
        wakeResumeTask = Task { [weak self] in
            // Allow external USB microphones to re-enumerate after macOS wake.
            try? await Task.sleep(for: .milliseconds(500))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            self.isSleeping = false
            self.turnTask?.cancel()
            self.turnTask = nil
            self.interruptSpeechWithoutResume()
            self.stopAudioCapture()
            self.enterStandby()
            self.syncVoiceSettings()
            self.startReminderPolling()
        }
    }

    func toggleLive() {
        guard !isShutDown, !isSleeping else { return }
        if isLiveActive {
            cancelLiveCue()
            liveAudio.stop(.local(.userHangup))
        } else {
            startLive()
        }
    }

    private func startLive() {
        guard !isShutDown, !offlineVoiceSuspended else { return }
        isLiveActive = true
        liveNotice = nil
        turnTask?.cancel()
        turnTask = nil
        permissionTask?.cancel()
        permissionTask = nil
        configChangeTask?.cancel()
        configChangeTask = nil
        stoppedBadgeTask?.cancel()
        interruptSpeechWithoutResume()
        stopAudioCapture(clearPreRoll: true)
        audioEngine = nil
        liveTranscript = nil
        state = .muted
        reason = nil
        NSSound(named: "Tink")?.play()
        liveAudio.start(wakeWords: wakeWords)
        onStateChanged?()
        scheduleStateReport()
    }

    private func finishLive(_ end: GeminiLiveAudioClient.End) {
        isLiveActive = false
        cancelLiveCue()
        guard !isShutDown, !isSleeping else { return }
        if let notice = end.notice {
            liveNotice = (notice, .now.advanced(by: .seconds(6)))
        }
        let exitAnnouncement = end.exitAnnouncement
        if exitAnnouncement == nil, end.notice != nil {
            NSSound.beep()
        }
        liveResumeTask = Task { [weak self] in
            guard let self else { return }
            if let exitAnnouncement {
                await self.speakLiveCue(exitAnnouncement, tailMilliseconds: 0)
                guard !Task.isCancelled, !self.isShutDown, !self.isSleeping else { return }
            }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            guard !Task.isCancelled, !self.isShutDown, !self.isSleeping else { return }
            self.liveResumeTask = nil
            self.enterStandby()
            self.announceNextRingingReminder()
        }
        onStateChanged?()
    }

    private func speakLiveCue(_ text: String, tailMilliseconds: Int) async {
        guard !isShutDown, !isSleeping, !Task.isCancelled else { return }
        cancelLiveCue()
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.preferredChineseVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        utterance.volume = 0.85
        let utteranceID = ObjectIdentifier(utterance)
        let played = await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                if Task.isCancelled {
                    continuation.resume(returning: false)
                    return
                }
                self.liveCueUtteranceID = utteranceID
                self.liveCueContinuation = continuation
                self.liveCueTimeoutTask = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(3)) } catch { return }
                    guard let self, self.liveCueUtteranceID == utteranceID else { return }
                    self.completeLiveCue(played: false, stopSynthesizer: true)
                }
                self.liveCueSynthesizer.speak(utterance)
            }
        } onCancel: {
            Task { @MainActor [weak self] in
                self?.cancelLiveCue()
            }
        }
        guard played, tailMilliseconds > 0, !Task.isCancelled, !isShutDown, !isSleeping else { return }
        try? await Task.sleep(for: .milliseconds(tailMilliseconds))
    }

    private func completeLiveCue(played: Bool, stopSynthesizer: Bool) {
        liveCueTimeoutTask?.cancel()
        liveCueTimeoutTask = nil
        liveCueUtteranceID = nil
        if stopSynthesizer {
            liveCueSynthesizer.stopSpeaking(at: .immediate)
        }
        let continuation = liveCueContinuation
        liveCueContinuation = nil
        continuation?.resume(returning: played)
    }

    private func cancelLiveCue() {
        completeLiveCue(played: false, stopSynthesizer: true)
    }

    func reportCurrentStateNow() {
        guard !isShutDown else { return }
        refreshSystemStatus()
        scheduleStateReport()
    }

    func selectTtsVoice(_ voice: VoiceTtsVoice) {
        guard !isShutDown else { return }
        localVoiceSelectionEpoch &+= 1
        let epoch = localVoiceSelectionEpoch
        remoteVoiceSyncTask?.cancel()
        currentTtsVoice = voice
        applyWakePlaybackVoice(.edge(voice))
        onStateChanged?()

        voiceSettingsTask?.cancel()
        voiceSettingsTask = Task { [weak self] in
            guard let self, !self.isShutDown else { return }
            defer {
                if self.localVoiceSelectionEpoch == epoch {
                    self.voiceSettingsTask = nil
                    if !Task.isCancelled { self.syncVoiceSettings() }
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
        }
    }

    func triggerTalkNow(memo: Bool = false) {
        guard !isShutDown, !offlineVoiceSuspended else { return }
        refreshSystemStatus()

        if needsPermissionRequest {
            requestPermissions(startListeningAfterGrant: true, memo: memo)
            return
        }
        if needsPrivacySettings {
            if state == .speaking {
                NSSound.beep()
                onStateChanged?()
                scheduleStateReport()
            } else {
                enterStandby()
                NSSound.beep()
            }
            return
        }
        guard isRecognizerAvailable else {
            if state == .speaking {
                NSSound.beep()
                onStateChanged?()
                scheduleStateReport()
            } else {
                enterStandby()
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
                self.enterListening(source: .hotkey, initialRemainder: "", keepExistingSession: false, memo: memo)
            }
            return
        }

        let replayFromIdle = !memo && state == .idle && audioEngine?.isRunning == true
        NSSound(named: "Tink")?.play()
        enterListening(
            source: .hotkey,
            initialRemainder: "",
            keepExistingSession: false,
            memo: memo,
            replayPreRoll: replayFromIdle
        )
    }

    func stopSpeaking(reason: String = "menu") {
        guard !isShutDown else { return }
        if state == .thinking {
            pendingHomeReceipts.removeAll()
            turnTask?.cancel()
            turnTask = nil
            stopAudioCapture(keepEngineWarm: true)
            enterStandby(transientReason: "voice_playback_stopped")
            clearStoppedBadgeLater()
            return
        }
        guard state == .speaking else { return }
        if speakingReminderID != nil {
            dismissActiveReminders(reason: reason, playConfirmSound: reason == "menu")
            return
        }
        pendingHomeReceipts.removeAll()
        interruptSpeechWithoutResume()
        self.reason = "voice_playback_stopped"
        scheduleStateReport()
        clearStoppedBadgeLater()
        schedulePostSpeechResume(generation: speechGeneration)
    }

    private func clearStoppedBadgeLater() {
        clearTransientBadgeLater("voice_playback_stopped", seconds: 2)
    }

    private func clearTransientBadgeLater(_ badge: String, seconds: Double) {
        stoppedBadgeTask?.cancel()
        stoppedBadgeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self, !self.isShutDown,
                  self.reason == badge else { return }
            self.reason = nil
            self.onStateChanged?()
            self.scheduleStateReport()
        }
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
            startPlaybackCommandCapture(reportAvailability: false)
        }
        if state == .speaking && speakingReminderID == nil {
            reason = isSpeechPaused ? "voice_playback_paused" : nil
            scheduleStateReport()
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
                stopAudioCapture(keepEngineWarm: true)
            }
            NSSound(named: "Pop")?.play()
            if state == .idle {
                enterStandby()
                return
            }
        }
        onStateChanged?()
    }

    func setHomeworkWorkVoiceMuted(_ muted: Bool) {
        homeworkMutesWorkVoice = muted
    }

    private(set) var gestureAnnouncementsMuted = false

    func toggleGestureAnnouncementMute() {
        guard !isShutDown else { return }
        gestureAnnouncementsMuted.toggle()
        if gestureAnnouncementsMuted, speakingReminderID == nil, state == .speaking || state == .thinking {
            stopSpeaking(reason: "gesture")
        }
        onStateChanged?()
    }

    func stopAlarmAndSpeechForGesture() {
        guard !isShutDown else { return }
        if VoiceGestureSilence.postsSeparateReminderAck {
            if hasRingingReminder {
                dismissActiveReminders(reason: "gesture", playConfirmSound: false)
            }
        } else {
            pendingReminderShortAckTask?.cancel()
            pendingReminderShortAckTask = nil
            let dismissUntil = Date().addingTimeInterval(10)
            for item in activeRingingReminders {
                gestureDismissedReminderUntil[item.id] = dismissUntil
            }
            if let speakingReminderID {
                gestureDismissedReminderUntil[speakingReminderID] = dismissUntil
            }
            reminderAckGeneration &+= 1
            activeRingingReminders.removeAll()
            if speakingReminderID != nil {
                stopReminderPlayback(playConfirmSound: false)
            }
        }
        if state == .speaking || state == .thinking {
            stopSpeaking(reason: "gesture")
        }
        onStateChanged?()
    }

    func speakGesturePhrase(_ text: String) {
        let cleaned = VoiceTextCleaner.clean(text, maxLength: 160)
        guard !cleaned.isEmpty, !isShutDown else { return }
        guard speakingReminderID == nil, !hasRingingReminder else { return }
        switch state {
        case .listening, .thinking:
            return
        case .idle, .muted, .unavailable, .speaking:
            shouldOpenFollowUpAfterSpeech = false
            beginSpeaking(cleaned, voice: .local)
        }
    }

    private var pendingVisionPrompt: (text: String, expiresAt: Date)?
    private var visionReminderCompletion: ((Bool) -> Void)?

    func trySpeakVisionReminder(_ text: String, completion: @escaping (Bool) -> Void) -> Bool {
        guard !isShutDown, !offlineVoiceSuspended, !gestureAnnouncementsMuted, speakingReminderID == nil, !hasRingingReminder,
              pendingWakeAckTask == nil, pendingReminderShortAckTask == nil,
              pendingVisionPrompt.map({ $0.expiresAt <= Date() }) ?? true,
              state == .idle || state == .muted || state == .unavailable else { return false }
        let cleaned = VoiceTextCleaner.clean(text, maxLength: 160)
        guard !cleaned.isEmpty else { return false }
        shouldOpenFollowUpAfterSpeech = false
        beginSpeaking(cleaned, voice: .local)
        visionReminderCompletion = completion
        return true
    }

    private func finishVisionReminder(played: Bool) {
        let completion = visionReminderCompletion
        visionReminderCompletion = nil
        completion?(played)
    }

    func speakVisionPrompt(_ text: String) {
        guard !gestureAnnouncementsMuted else { return }
        let cleaned = VoiceTextCleaner.clean(text, maxLength: 160)
        guard !cleaned.isEmpty, !isShutDown else { return }
        guard speakingReminderID == nil, !hasRingingReminder else { return }
        if offlineVoiceSuspended {
            pendingVisionPrompt = (cleaned, Date().addingTimeInterval(30))
            return
        }
        switch state {
        case .idle, .muted, .unavailable:
            pendingVisionPrompt = nil
            shouldOpenFollowUpAfterSpeech = false
            beginSpeaking(cleaned, voice: .edge(nil))
        case .listening, .thinking, .speaking:
            pendingVisionPrompt = (cleaned, Date().addingTimeInterval(30))
        }
    }

    @discardableResult
    private func speakPendingVisionPromptIfReady() -> Bool {
        guard !isShutDown, !offlineVoiceSuspended, !gestureAnnouncementsMuted, speakingReminderID == nil, !hasRingingReminder else {
            return false
        }
        guard let queued = pendingVisionPrompt else { return false }
        pendingVisionPrompt = nil
        guard queued.expiresAt > Date() else { return false }
        shouldOpenFollowUpAfterSpeech = false
        beginSpeaking(queued.text, voice: .edge(nil))
        return true
    }

    private func drainPendingVisionPromptIfReady() {
        guard state == .idle || state == .muted || state == .unavailable else { return }
        _ = speakPendingVisionPromptIfReady()
    }

    func toggleWakeWordEnabled() {
        guard !isShutDown else { return }
        wakeWordEnabled.toggle()
        if offlineVoiceSuspended {
            onStateChanged?()
            scheduleStateReport()
            return
        }
        refreshSystemStatus()

        if !wakeWordEnabled {
            turnTask?.cancel()
            turnTask = nil
            interruptSpeechWithoutResume()
            stopAudioCapture()
            liveTranscript = nil
            enterStandby()
        } else {
            if needsPermissionRequest {
                requestPermissions(startListeningAfterGrant: false)
            } else if state == .muted || state == .unavailable {
                enterStandby()
            } else {
                onStateChanged?()
                scheduleStateReport()
            }
        }
    }

    func requestPermissions(startListeningAfterGrant: Bool = false, memo: Bool = false) {
        guard !isShutDown, !offlineVoiceSuspended else { return }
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
                self.triggerTalkNow(memo: memo)
            } else if self.state == .speaking {
                self.onStateChanged?()
                self.scheduleStateReport()
            } else {
                self.enterStandby()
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
        if micPermission != .granted || speechPermission != .granted {
            audioTapBridge.setPreRollBuffering(false, clearWhenDisabled: true)
            let wasCapturing = state == .listening || state == .idle
            if wasCapturing || audioEngine?.isRunning == true || recognitionTask != nil {
                stopWakeFeedback()
                wakeExchange = nil
                stopAudioCapture(keepEngineWarm: false, clearPreRoll: true)
            }
            if wasCapturing {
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
                scheduleStateReport()
            }
        }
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

    private func enterStandby(transientReason: String? = nil) {
        cancelDismissalSettle()
        shouldOpenFollowUpAfterSpeech = false
        guard !isShutDown, !offlineVoiceSuspended else { return }
        if capturePrivacy.suppressesTranscript {
            // Shut down and invalidate the engine tap before state transitions reset capturePrivacy,
            // guaranteeing private memo audio can never be re-enabled or replayed in standby.
            stopAudioCapture(keepEngineWarm: false, clearPreRoll: true)
        }
        if let pendingWakeWords {
            wakeWords = pendingWakeWords
            self.pendingWakeWords = nil
        }
        stopWakeFeedback()
        wakeExchange = nil
        silenceEndpointTask?.cancel()
        silenceEndpointTask = nil
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = nil
        maxListeningTask?.cancel()
        maxListeningTask = nil
        followUpDeadline = nil
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        rolloverTask?.cancel()
        rolloverTask = nil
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
                if let transientReason, ["voice_not_heard", "voice_reply_timeout", "voice_reply_failed"].contains(transientReason)
                    || VoiceMemoCapture.status(transientReason) != nil {
                    clearTransientBadgeLater(transientReason, seconds: 4)
                }
                onStateChanged?()
                scheduleStateReport()
            } else {
                stopAudioCapture()
                state = .unavailable
                reason = "无法启动音频输入采集"
                onStateChanged?()
                scheduleStateReport()
                scheduleStandbyRetry()
            }
        } else {
            stopAudioCapture()
            state = resolution.state
            reason = resolution.state == .muted ? transientReason ?? resolution.reason : resolution.reason
            if resolution.state == .muted, let transientReason {
                clearTransientBadgeLater(transientReason, seconds: 4)
            }
            onStateChanged?()
            scheduleStateReport()
        }
        drainPendingVisionPromptIfReady()
    }

    private func enterListening(
        source: VoiceTriggerSource,
        initialRemainder: String,
        keepExistingSession: Bool,
        followUp: Bool = false,
        allowEmbeddedWake: Bool = false,
        wakeAlreadySettled: Bool = false,
        memo: Bool = false,
        replayPreRoll: Bool = false,
        postPlaybackTail: String? = nil
    ) {
        guard !isShutDown, !offlineVoiceSuspended else { return }
        cancelDismissalSettle()
        stopWakeFeedback()
        stoppedBadgeTask?.cancel()
        stoppedBadgeTask = nil
        rolloverTask?.cancel()
        rolloverTask = nil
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
        let previousState = state
        let wasFollowUp = followUpDeadline != nil
        if keepExistingSession && !followUp && wasFollowUp {
            audioTapBridge.discardPlaybackTail()
        }
        capturePrivacy.begin(memo: memo)
        followUpDeadline = followUp ? ContinuousClock.now.advanced(by: .seconds(VoiceEndpointTimings.followUpListeningSeconds)) : nil
        state = .listening

        wakeExchange = source == .wakeWord && !followUp ? VoiceWakeExchange() : nil
        wakeExchange?.revise(transcript: initialRemainder, wakeMatch: nil)
        liveTranscript = wakeExchange?.command
        capturePrivacy.observe(liveTranscript)
        if capturePrivacy.suppressesTranscript {
            audioTapBridge.setPreRollBuffering(false, clearWhenDisabled: true)
        }
        reason = capturePrivacy.isMemoMode ? "memo_listening"
            : capturePrivacy.heardMemoCommand ? "memo_mode_required" : nil
        diagLogger.log(event: "enter_listening", fields: [
            "from": previousState.rawValue,
            "to": state.rawValue,
            "source": source.rawValue,
            "keepSession": keepExistingSession && audioEngine?.isRunning == true && recognitionTask != nil,
            "followUp": followUp,
            "wakeAlreadySettled": wakeAlreadySettled,
            "replayPreRoll": replayPreRoll,
            "hasPostPlaybackTail": postPlaybackTail != nil,
            "initialRemainderChars": initialRemainder.count,
            "liveChars": liveTranscript?.count ?? 0,
            "gen": recognitionGeneration,
            "memoSuppressed": capturePrivacy.suppressesTranscript,
        ])

        if keepExistingSession && audioEngine?.isRunning == true && recognitionTask != nil {
            recognitionIncludesAcceptedWake = source == .wakeWord && !followUp
            allowEmbeddedWakeInCurrentSession = allowEmbeddedWake
        } else {
            recognitionIncludesAcceptedWake = false
            allowEmbeddedWakeInCurrentSession = false
            let hotkeyPreRollAge: Duration? = source == .hotkey ? .milliseconds(350) : nil
            guard ensureAudioEngineRunning(),
                  startRecognitionSession(
                      replayPreRoll: replayPreRoll,
                      replayMaxAge: hotkeyPreRollAge,
                      acceptFromNow: !replayPreRoll,
                      postPlaybackTail: postPlaybackTail
                  ) else {
                stopAudioCapture()
                state = .unavailable
                reason = "无法启动语音采集"
                liveTranscript = nil
                followUpDeadline = nil
                onStateChanged?()
                scheduleStateReport()
                scheduleStandbyRetry()
                return
            }
        }

        onStateChanged?()
        scheduleStateReport()
        scheduleMaxListeningTimeout()

        if let liveTranscript {
            if VoiceTextCleaner.isImmediateDismissalPhrase(liveTranscript) {
                settleListeningDismissal(isFinal: false)
            } else {
                scheduleSilenceEndpoint(for: liveTranscript)
            }
        } else {
            if wakeAlreadySettled {
                if wakeExchange?.takeAcknowledgement() == true { playWakeFeedback() }
            } else {
                scheduleWakeFeedback()
            }
            let waitSeconds = followUp
                ? VoiceEndpointTimings.followUpListeningSeconds
                : VoiceEndpointTimings.noSpeechTimeoutSeconds
            scheduleNoSpeechTimeout(seconds: waitSeconds)
        }
    }

    private func finishListening(timedOut: Bool, submitReason: String = "unspecified") {
        guard !isShutDown, state == .listening else { return }
        cancelDismissalSettle()
        diagLogger.log(event: "finish_listening", fields: [
            "timedOut": timedOut,
            "submitReason": submitReason,
            "wasFollowUp": followUpDeadline != nil,
            "wasWakeExchange": wakeExchange != nil,
            "wakeAcknowledged": wakeExchange?.acknowledged ?? false,
            "liveChars": (liveTranscript ?? "").count,
            "gen": recognitionGeneration,
            "memoSuppressed": capturePrivacy.suppressesTranscript,
        ])
        silenceEndpointTask?.cancel()
        silenceEndpointTask = nil
        noSpeechTimeoutTask?.cancel()
        noSpeechTimeoutTask = nil
        maxListeningTask?.cancel()
        maxListeningTask = nil

        let wasFollowUp = followUpDeadline != nil
        followUpDeadline = nil

        let source = activeTriggerSource
        let wasWakeExchange = wakeExchange != nil
        stopWakeFeedback()

        // Stop active recognition immediately before thinking / speaking while keeping the USB engine warm
        // (except private memo / muted sessions, which must shut down and clear pre-roll).
        stopAudioCapture(keepEngineWarm: !capturePrivacy.suppressesTranscript, clearPreRoll: true)

        if capturePrivacy.isMemoMode {
            finishMemoCapture(liveTranscript ?? "")
            return
        }
        if capturePrivacy.heardMemoCommand {
            enterStandby(transientReason: "memo_mode_required")
            return
        }

        let capturedText = VoiceTextCleaner.clean(liveTranscript ?? "")
        guard !capturedText.isEmpty, !VoiceTextCleaner.isNoiseFragment(capturedText) else {
            if !wasFollowUp && !wasWakeExchange && !timedOut {
                NSSound(named: "Pop")?.play()
            }
            liveTranscript = nil
            enterStandby(transientReason: wasFollowUp || wasWakeExchange ? nil : "voice_not_heard")
            return
        }

        if VoicePlaybackCommand.match(capturedText) == .stop {
            enterStandby()
            return
        }

        if VoiceTextCleaner.isDismissalPhrase(capturedText) {
            liveTranscript = nil
            enterStandby()
            return
        }

        if GeminiLiveTriggerMatcher.isEnterTrigger(capturedText, wakeWords: wakeWords) {
            startLive()
            return
        }

        if let action = parseOfflineVisionCommand(capturedText), action != .queryStatus {
            let outcome = offlineVisionHandler?(action) ?? (speech: offlineVisionReply?(action) ?? "", afterSpeech: nil)
            let reply = VoiceTextCleaner.clean(outcome.speech, maxLength: 200)
            turnTask?.cancel()
            if reply.isEmpty {
                liveTranscript = nil
                outcome.afterSpeech?()
                enterStandby()
            } else {
                shouldOpenFollowUpAfterSpeech = false
                beginSpeaking(reply, voice: .local)
                pendingPostSpeechAction = outcome.afterSpeech
            }
            return
        }

        shouldOpenFollowUpAfterSpeech = true
        state = .thinking
        liveTranscript = capturedText
        reason = nil
        onStateChanged?()
        scheduleStateReport()
        startPlaybackCommandCapture()

        turnTask?.cancel()
        turnTask = Task { [weak self] in
            guard let self else { return }
            let result = await self.submitVoiceTurn(text: capturedText, source: source)
            guard !Task.isCancelled, !self.isShutDown else { return }
            self.handleTurnResult(result)
        }
    }

    private func finishMemoCapture(_ text: String) {
        liveTranscript = nil
        let body: String
        do {
            body = try VoiceMemoCapture.body(text)
        } catch VoiceAPIError.textTooLong {
            enterStandby(transientReason: "memo_capture_too_long")
            return
        } catch {
            enterStandby(transientReason: "memo_capture_failed")
            return
        }
        state = .thinking
        reason = "memo_submitting"
        onStateChanged?()
        scheduleStateReport()
        turnTask?.cancel()
        turnTask = Task { [weak self] in
            guard let self else { return }
            let created = await self.submitMemoDraft(body: body)
            guard !Task.isCancelled, !self.isShutDown else { return }
            self.enterStandby(transientReason: created ? "memo_saved_as_draft" : "memo_capture_failed")
        }
    }

    private func scheduleWakeFeedback() {
        guard wakeExchange?.shouldAcknowledge == true, pendingWakeAckTask == nil else { return }
        pendingWakeAckTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(VoiceEndpointTimings.wakeCommandGraceMilliseconds))
            guard !Task.isCancelled, let self, !self.isShutDown, self.state == .listening else { return }
            var extensions = 0
            while extensions < VoiceEndpointTimings.wakeSpeechMaxExtensions,
                  self.audioTapBridge.heardAudio(within: .milliseconds(250)),
                  self.wakeExchange?.shouldAcknowledge == true {
                extensions += 1
                try? await Task.sleep(for: .milliseconds(VoiceEndpointTimings.wakeSpeechExtendMilliseconds))
                guard !Task.isCancelled, !self.isShutDown, self.state == .listening else { return }
            }
            self.pendingWakeAckTask = nil
            // If no user command transcript arrived after the quiet wait (or steady background noise),
            // still play wake acknowledgement so pure wakes are never left hanging silently.
            if self.wakeExchange?.shouldAcknowledge == true,
               self.wakeExchange?.takeAcknowledgement() == true {
                self.diagLogger.log(event: "wake_feedback", fields: [
                    "action": "trigger",
                    "extensions": extensions,
                    "gen": self.recognitionGeneration,
                ])
                self.playWakeFeedback()
            }
        }
    }

    private func playWakeFeedback() {
        // Keep real-time recognition open for immediate user barge-in, but disable pre-roll so
        // the wake prompt echo can never be replayed into a subsequent recognition session.
        audioTapBridge.setPreRollBuffering(false, clearWhenDisabled: true)
        if let wakeAudio {
            if let player = try? AVAudioPlayer(data: wakeAudio) {
                player.volume = 0.7
                player.delegate = self
                wakeFeedbackPlayback = (player, wakeAudio)
                if player.prepareToPlay(), player.play(atTime: player.deviceCurrentTime + 0.06) {
                    diagLogger.log(event: "wake_feedback", fields: [
                        "action": "started",
                        "kind": "edge",
                        "audioMs": Int((player.duration * 1000).rounded()),
                        "gen": recognitionGeneration,
                    ])
                    return
                }
                stopWakeFeedbackPlayer()
            }
            self.wakeAudio = nil
        }
        diagLogger.log(event: "wake_feedback", fields: [
            "action": "started",
            "kind": "local",
            "gen": recognitionGeneration,
        ])
        speakLocalWakeFeedback()
    }

    private func speakLocalWakeFeedback() {
        audioTapBridge.setPreRollBuffering(false, clearWhenDisabled: true)
        let utterance = AVSpeechUtterance(string: VoiceWakeFeedback.ready.rawValue)
        utterance.voice = Self.preferredChineseVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        utterance.volume = 0.7
        wakeFeedbackUtteranceID = ObjectIdentifier(utterance)
        wakeFeedbackSynthesizer.speak(utterance)
    }

    private func stopWakeFeedbackPlayer() {
        let player = wakeFeedbackPlayback?.player
        wakeFeedbackPlayback = nil
        player?.delegate = nil
        player?.stop()
    }

    private func cancelPostWakeFeedbackReset() {
        postWakeFeedbackResetTask?.cancel()
        postWakeFeedbackResetTask = nil
    }

    private func stopWakeFeedback() {
        cancelPostWakeFeedbackReset()
        pendingWakeAckTask?.cancel()
        pendingWakeAckTask = nil
        let wasPlaying = wakeFeedbackPlayback != nil || wakeFeedbackUtteranceID != nil
        let wasSpeakingLocally = wakeFeedbackUtteranceID != nil
        wakeFeedbackUtteranceID = nil
        stopWakeFeedbackPlayer()
        if wasSpeakingLocally { wakeFeedbackSynthesizer.stopSpeaking(at: .immediate) }
        if wasPlaying && !isShutDown && !capturePrivacy.suppressesTranscript && state != .speaking {
            diagLogger.log(event: "wake_feedback", fields: [
                "action": "stopped",
                "state": state.rawValue,
                "gen": recognitionGeneration,
            ])
            audioTapBridge.setPreRollBuffering(true, preRollFromNow: true)
        }
    }

    private func wakeFeedbackEnded() {
        guard !isShutDown, !capturePrivacy.suppressesTranscript, state != .speaking else { return }
        guard state == .listening, liveTranscript == nil, wakeExchange?.acknowledged == true else {
            audioTapBridge.setPreRollBuffering(true, preRollFromNow: true)
            return
        }
        wakeExchange?.extendQuietDeadline()
        scheduleNoSpeechTimeout(seconds: VoiceEndpointTimings.noSpeechTimeoutSeconds)
        guard let engine = audioEngine, engine.isRunning else {
            audioTapBridge.setPreRollBuffering(true, preRollFromNow: true)
            return
        }

        // Buffer from the acoustic boundary, not from the end of the guard.
        // A command arriving on the old task during this wait cancels the switch.
        // Without Float32 pre-roll replay, replacing the task after 120 ms would drop opening speech.
        guard engine.inputNode.outputFormat(forBus: 0).commonFormat == .pcmFormatFloat32 else {
            audioTapBridge.setPreRollBuffering(true, preRollFromNow: true)
            return
        }
        let milliseconds = VoiceEndpointTimings.postWakeFeedbackEchoGuardMilliseconds
        let guardSeconds = Double(milliseconds) / 1_000
        audioTapBridge.armPostPlaybackBuffer(echoGuardSeconds: guardSeconds)
        let generation = recognitionGeneration
        restartRetryTask?.cancel()
        restartRetryTask = nil
        cancelPostWakeFeedbackReset()
        postWakeFeedbackResetTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(milliseconds))
            guard !Task.isCancelled, let self else { return }
            self.postWakeFeedbackResetTask = nil
            guard !self.isShutDown, self.state == .listening, self.liveTranscript == nil,
                  self.wakeExchange?.acknowledged == true, self.recognitionGeneration == generation,
                  self.audioEngine?.isRunning == true, !self.capturePrivacy.suppressesTranscript else { return }
            self.recognitionIncludesAcceptedWake = false
            self.allowEmbeddedWakeInCurrentSession = false
            guard self.startRecognitionSession(
                replayPreRoll: true, acceptFromNow: false,
                postPlaybackTail: VoiceWakeFeedback.ready.rawValue,
                postPlaybackGuardSeconds: guardSeconds
            ) else {
                self.scheduleRecognitionRestart(hadError: true)
                return
            }
            self.diagLogger.log(event: "wake_feedback", fields: [
                "action": "session_refreshed", "gen": self.recognitionGeneration,
            ])
        }
    }

    private func handleTurnResult(_ result: Result<VoiceTurnResponse, Error>) {
        guard state == .thinking else { return }
        switch result {
        case .success(let response):
            guard response.ok else {
                liveTranscript = nil
                enterStandby(transientReason: "voice_reply_failed")
                return
            }
            // Refresh the selected menu voice if the turn updated persona settings.
            syncVoiceSettings()
            if let panelCmd = response.panelCommand?.deskPanelCommand {
                onPanelCommand?(panelCmd)
            }
            let hostVisionCommand = response.visionCommand?.hostCommand
            if let visionCommand = hostVisionCommand {
                if visionCommand.action == .calibrate {
                    shouldOpenFollowUpAfterSpeech = false
                }
                onVisionCommand?(visionCommand)
            }
            if VisionWorkVoicePolicy.shouldSuppress(
                homeworkMute: homeworkMutesWorkVoice,
                role: response.turn?.presentation?.role,
                hasVisionCommand: hostVisionCommand != nil
            ) {
                finishTurnWithoutPlayback(reason: response.reason)
                return
            }
            let preferredSpeech = VoiceTextCleaner.clean(response.speechText, maxLength: 600)
            let fallbackReply = VoiceTextCleaner.clean(response.replyText, maxLength: 600)
            let textToSpeak = preferredSpeech.isEmpty ? fallbackReply : preferredSpeech

            if !textToSpeak.isEmpty {
                for id in response.homeReceiptIds ?? [] {
                    if let receiptID = UUID(uuidString: id) {
                        pendingHomeReceipts.append(.init(id: receiptID, deadline: .now.advanced(by: .seconds(90)),
                                                         voice: response.playbackVoice))
                    }
                }
                beginSpeaking(textToSpeak, voice: response.playbackVoice)
            } else {
                finishTurnWithoutPlayback(reason: response.reason)
            }

        case .failure(let error):
            liveTranscript = nil
            let failureReason = (error as? URLError)?.code == .timedOut ? "voice_reply_timeout" : "voice_reply_failed"
            enterStandby(transientReason: failureReason)
        }
    }

    private var canListenForFollowUp: Bool {
        wakeWordEnabled && micPermission == .granted && speechPermission == .granted && isRecognizerAvailable
    }

    private func finishTurnWithoutPlayback(reason: String?) {
        refreshSystemStatus()
        if shouldOpenFollowUpAfterSpeech && canListenForFollowUp {
            shouldOpenFollowUpAfterSpeech = false
            enterListening(source: .wakeWord, initialRemainder: "", keepExistingSession: false, followUp: true)
        } else {
            enterStandby(transientReason: reason)
        }
    }

    // MARK: - Anti-Echo TTS & 0ms Wake Ack

    private func beginSpeaking(
        _ text: String,
        voice: VoiceTurnPlaybackVoice = .edge(nil),
        reminderID: String? = nil
    ) {
        guard !isShutDown, !offlineVoiceSuspended else { return }
        pendingPostSpeechAction = nil
        finishVisionReminder(played: false)
        stopWakeFeedback()
        // Replace general recognition with a local session restricted to playback controls;
        // disable pre-roll buffering so speaker echo can never be replayed into the next turn.
        audioTapBridge.setPreRollBuffering(false)
        stopAudioCapture(keepEngineWarm: true)
        cancelSpeechFetch()
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
        stopAudioPlayer()
        stopSynthesizer()

        fullSpeechReplyText = text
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
        startPlaybackCommandCapture(reportAvailability: false)
        onStateChanged?()
        scheduleStateReport()

        guard case .edge(let edgeVoice) = voice else {
            speakWithLocalSynthesizer(text, generation: generation)
            return
        }

        let parts = reminderID == nil ? VoiceReplyParts.split(text) : (first: text, remainder: nil)
        ttsFetchTask = Task { [weak self] in
            guard let self else { return }
            let audioData = await self.fetchEdgeTtsAudio(text: parts.first, voice: edgeVoice)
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
               self.playAudioData(audioData, generation: generation, fallbackText: parts.first, startLead: 0.06) {
                if let remainder = parts.remainder {
                    let audio = Task { [weak self] in
                        await self?.fetchEdgeTtsAudio(text: remainder, voice: edgeVoice)
                    }
                    self.pendingSpeechTail = (remainder, audio)
                }
                return
            }
            self.speakWithLocalSynthesizer(text, generation: generation)
        }
    }

    private func interruptSpeechWithoutResume() {
        pendingPostSpeechAction = nil
        finishVisionReminder(played: false)
        stopWakeFeedback()
        cancelSpeechPauseTimeout()
        cancelSpeechFetch()
        postSpeechResumeTask?.cancel()
        postSpeechResumeTask = nil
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
        if outgoingSpeechText != nil {
            audioTapBridge.setPreRollBuffering(false)
            stopAudioCapture(keepEngineWarm: true)
        }
        outgoingSpeechText = nil
        fullSpeechReplyText = nil
    }

    private func cancelSpeechFetch() {
        ttsFetchTask?.cancel()
        ttsFetchTask = nil
        pendingSpeechTail?.audio.cancel()
        pendingSpeechTail = nil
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

    private func playAudioData(_ data: Data, generation: UInt64, fallbackText: String, startLead: TimeInterval = 0) -> Bool {
        guard !isShutDown, speechGeneration == generation, state == .speaking else {
            return false
        }
        stopAudioPlayer()
        do {
            let trimmed = VoiceAudioSilenceTrimmer.trimmedWAV(encoded: data, leadPaddingMs: 20, trailPaddingMs: 50)
            let player: AVAudioPlayer
            if let trimmed, let trimmedPlayer = try? AVAudioPlayer(data: trimmed), trimmedPlayer.prepareToPlay() {
                player = trimmedPlayer
            } else {
                let fallbackPlayer = try AVAudioPlayer(data: data)
                guard fallbackPlayer.prepareToPlay() else {
                    return false
                }
                player = fallbackPlayer
            }
            player.delegate = self
            // Assign before play() so synchronous didFinish callbacks on very short buffers always match.
            audioPlayer = player
            activeFallbackSpeechText = fallbackText
            outgoingSpeechText = fallbackText
            let scheduled = !isSpeechPaused && startLead > 0 && player.play(atTime: player.deviceCurrentTime + startLead)
            guard isSpeechPaused || scheduled || player.play() else {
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
        outgoingSpeechText = text
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = Self.preferredChineseVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        utterance.preUtteranceDelay = 0.06
        activeUtteranceID = ObjectIdentifier(utterance)
        synthesizer.speak(utterance)
    }

    private func schedulePostSpeechResume(generation: UInt64, echoGuardMilliseconds: Int? = nil) {
        postSpeechResumeTask?.cancel()
        cancelSpeechPauseTimeout()
        audioTapBridge.setPreRollBuffering(false)
        let speechTail = outgoingSpeechText
        if speechTail != nil {
            stopAudioCapture(keepEngineWarm: true)
        }
        outgoingSpeechText = nil
        fullSpeechReplyText = nil
        pendingLocalSpeech = nil
        isSpeechPaused = false
        let openFollowUp = shouldOpenFollowUpAfterSpeech
        shouldOpenFollowUpAfterSpeech = false
        let guardMilliseconds = echoGuardMilliseconds ?? VoiceEndpointTimings.postSpeechEchoGuardMilliseconds
        let bufferedTail = openFollowUp && echoGuardMilliseconds == nil && audioEngine?.isRunning == true
            && audioEngine?.inputNode.outputFormat(forBus: 0).commonFormat == .pcmFormatFloat32
            && wakeWordEnabled && micPermission == .granted && speechPermission == .granted
            && !capturePrivacy.suppressesTranscript ? speechTail : nil
        if bufferedTail != nil {
            // Keep the playback tail out of new turns, but retain speech that starts
            // while the guard is running so it can be recognised with the next words.
            audioTapBridge.armPostPlaybackBuffer()
        }

        postSpeechResumeTask = Task { [weak self] in
            var ready: (id: UUID, text: String)?
            let receiptLookup = Task { [weak self] in
                ready = await self?.readHomeReceipt(afterSpeech: generation)
            }
            defer { receiptLookup.cancel() }
            // Short acoustic tail guard while keeping the USB audio engine warm avoids ~300ms HAL cold start.
            try? await Task.sleep(for: .milliseconds(guardMilliseconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            guard self.speechGeneration == generation, self.state == .speaking else { return }
            self.speakingReminderID = nil
            self.reminderChime = nil
            let postAction = self.pendingPostSpeechAction
            self.pendingPostSpeechAction = nil
            self.onSpeechFinished?()
            self.refreshSystemStatus()
            let userStartedSpeaking = openFollowUp && self.audioTapBridge.heardAudio(within: .milliseconds(guardMilliseconds))
            if let ready, !userStartedSpeaking,
               self.speakHomeReceipt(ready, afterSpeech: generation, openFollowUp: openFollowUp) {
                postAction?()
                return
            }
            if !userStartedSpeaking, self.speakPendingVisionPromptIfReady() {
                postAction?()
                return
            }
            if openFollowUp && self.canListenForFollowUp {
                postAction?()
                let tail = self.audioEngine?.isRunning == true ? bufferedTail : nil
                self.enterListening(
                    source: .wakeWord,
                    initialRemainder: "",
                    keepExistingSession: false,
                    followUp: true,
                    replayPreRoll: tail != nil,
                    postPlaybackTail: tail
                )
            } else {
                self.audioTapBridge.setPreRollBuffering(true, acceptFromNow: true)
                self.enterStandby(transientReason: self.reason == "voice_playback_stopped" ? self.reason : nil)
                postAction?()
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
        if let playback = wakeFeedbackPlayback, ObjectIdentifier(playback.player) == playerID {
            stopWakeFeedbackPlayer()
            diagLogger.log(event: "wake_feedback", fields: [
                "action": "ended",
                "kind": "edge",
                "successfully": successfully,
                "state": state.rawValue,
                "gen": recognitionGeneration,
            ])
            if !successfully {
                if wakeAudio == playback.audio { wakeAudio = nil }
                if !isShutDown, state == .listening, wakeExchange?.canFallbackToLocal() == true {
                    speakLocalWakeFeedback()
                    return
                }
            }
            wakeFeedbackEnded()
            return
        }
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
            self?.handleSynthesizerEnded(utteranceID: utteranceID, played: true)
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
            self?.handleSynthesizerEnded(utteranceID: utteranceID, played: false)
        }
    }

    private func handleSynthesizerEnded(utteranceID: ObjectIdentifier, played: Bool) {
        if liveCueUtteranceID == utteranceID {
            completeLiveCue(played: played, stopSynthesizer: false)
            return
        }
        if wakeFeedbackUtteranceID == utteranceID {
            wakeFeedbackUtteranceID = nil
            wakeFeedbackEnded()
            return
        }
        guard activeUtteranceID == utteranceID else { return }
        activeUtteranceID = nil
        finishVisionReminder(played: played)
        handlePlaybackEnded()
    }

    private func handlePlaybackEnded() {
        guard let generation = activeSpeechGeneration, generation == speechGeneration else {
            return
        }
        guard state == .speaking else { return }
        if let tail = pendingSpeechTail {
            pendingSpeechTail = nil
            // Keep cancellation wired even after the first player has finished.
            ttsFetchTask = Task { [weak self] in
                let data = await withTaskCancellationHandler {
                    await tail.audio.value
                } onCancel: {
                    tail.audio.cancel()
                }
                guard let self, !Task.isCancelled, !self.isShutDown,
                      self.speechGeneration == generation, self.state == .speaking else { return }
                self.ttsFetchTask = nil
                if let data, self.playAudioData(data, generation: generation, fallbackText: tail.text) { return }
                self.speakWithLocalSynthesizer(tail.text, generation: generation)
            }
            return
        }
        activeSpeechGeneration = nil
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

    private func startPlaybackCommandCapture(reportAvailability: Bool = true) {
        guard wakeWordEnabled, state == .thinking || (state == .speaking && outgoingSpeechText != nil) else { return }
        defer {
            if reportAvailability && state == .speaking { scheduleStateReport() }
        }
        guard ensureAudioEngineRunning(), startRecognitionSession(playbackCommandsOnly: true) else {
            stopAudioCapture()
            return
        }
        scheduleWakeRollover()
    }

    private func ensureAudioEngineRunning() -> Bool {
        guard !isShutDown, !offlineVoiceSuspended else { return false }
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
        let tapEpoch = audioTapBridge.beginEngineTap()
        Self.installAudioTap(on: inputNode, format: format, tapEpoch: tapEpoch, bridge: audioTapBridge)
        isTapInstalled = true

        engine.prepare()
        do {
            try engine.start()
            return true
        } catch {
            audioTapBridge.invalidateEngineTap()
            inputNode.removeTap(onBus: 0)
            isTapInstalled = false
            engine.reset()
            return false
        }
    }

    private func startRecognitionSession(
        playbackCommandsOnly: Bool = false,
        replayPreRoll: Bool = false,
        replayMaxAge: Duration? = nil,
        acceptFromNow: Bool = false,
        postPlaybackTail: String? = nil,
        postPlaybackGuardSeconds: TimeInterval = VoiceFollowUpAudio.echoGuardSeconds
    ) -> Bool {
        guard let recognizer = speechRecognizer ?? SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")),
              recognizer.isAvailable,
              recognizer.supportsOnDeviceRecognition else {
            return false
        }
        speechRecognizer = recognizer

        let isWakeFeedbackActive = wakeFeedbackPlayback != nil || wakeFeedbackUtteranceID != nil
        let allowPreRoll = !playbackCommandsOnly && !capturePrivacy.suppressesTranscript && !isWakeFeedbackActive
        stopRecognitionSession(clearPreRoll: !allowPreRoll)
        if state == .idle {
            pendingWakeAckTask?.cancel()
            pendingWakeAckTask = nil
        }
        let generation = recognitionGeneration

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = playbackCommandsOnly ? .confirmation : .dictation
        request.contextualStrings = playbackCommandsOnly
            ? VoicePlaybackCommand.hints
            : wakeWords + ["小桌"] + VoiceSpeechHints.domainContextualStrings
        request.requiresOnDeviceRecognition = true

        recognitionRequest = request
        recognitionSessionStartedAt = .now
        audioTapBridge.setPreRollBuffering(allowPreRoll, clearWhenDisabled: true, acceptFromNow: acceptFromNow && !replayPreRoll)
        let replayStats = audioTapBridge.setRequest(
            request,
            replayPreRoll: replayPreRoll && allowPreRoll,
            replayMaxAge: replayMaxAge,
            clearPreRoll: !allowPreRoll,
            acceptFromNow: acceptFromNow && !replayPreRoll
        )
        diagLogger.log(event: "session_start", fields: [
            "state": state.rawValue,
            "gen": generation,
            "playbackCommandsOnly": playbackCommandsOnly,
            "allowPreRoll": allowPreRoll,
            "replayPreRoll": replayPreRoll,
            "replayedBuffers": replayStats.replayedBuffers,
            "replayedMs": replayStats.replayedMs,
            "acceptFromNow": acceptFromNow,
            "isWakeFeedbackActive": isWakeFeedbackActive,
            "postPlaybackTailChars": postPlaybackTail?.count ?? 0,
            "engineRunning": audioEngine?.isRunning ?? false,
            "deviceCategory": Self.diagnosticDeviceCategory(inputDeviceName),
        ])

        recognitionTask = Self.makeRecognitionTask(
            recognizer: recognizer, request: request, playbackCommandsOnly: playbackCommandsOnly,
            postPlaybackTail: postPlaybackTail, postPlaybackGuardSeconds: postPlaybackGuardSeconds,
            audioTapBridge: audioTapBridge
        ) { [weak self] transcript, isFinal, hadError, blockedByPlayback, diag in
            // Keep callback delivery ordered so a later revision can invalidate an earlier partial.
            DispatchQueue.main.async { [weak self] in
                self?.handleRecognitionCallback(
                    generation: generation,
                    transcript: transcript,
                    isFinal: isFinal,
                    hadError: hadError,
                    blockedByPlayback: blockedByPlayback,
                    diag: diag
                )
            }
        }
        return true
    }

    private func stopAudioCapture(keepEngineWarm: Bool = false, clearPreRoll: Bool = false) {
        cancelPostWakeFeedbackReset()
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
        followUpDeadline = nil
        restartRetryTask?.cancel()
        restartRetryTask = nil

        let shouldKeepWarm = keepEngineWarm
            && wakeWordEnabled
            && !capturePrivacy.suppressesTranscript
            && !isShutDown
            && !offlineVoiceSuspended
            && micPermission == .granted
            && speechPermission == .granted
        stopRecognitionSession(clearPreRoll: clearPreRoll || !shouldKeepWarm)
        if !shouldKeepWarm {
            stopAudioEngine()
            audioTapBridge.clearPreRoll()
        }
    }

    private func stopRecognitionSession(clearPreRoll: Bool = false) {
        cancelDismissalSettle()
        clearPlaybackCommandCandidate()
        recognitionGeneration &+= 1
        audioTapBridge.setRequest(nil, replayPreRoll: false, clearPreRoll: clearPreRoll)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
    }

    private func stopAudioEngine() {
        audioTapBridge.invalidateEngineTap()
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

    private struct RecognitionCallbackDiag: Sendable {
        let rawChars: Int
        let segmentCount: Int
        let firstSegmentStartMs: Int?
        let lastSegmentEndMs: Int?
        let errorDomain: String?
        let errorCode: Int?
        let postPlaybackVoice: Bool?
    }

    private func handleRecognitionCallback(
        generation: UInt64,
        transcript: String?,
        isFinal: Bool,
        hadError: Bool,
        blockedByPlayback: Bool,
        diag: RecognitionCallbackDiag
    ) {
        guard !isShutDown, generation == recognitionGeneration else { return }

        if state == .listening || isFinal || hadError || blockedByPlayback || diag.rawChars > 0 {
            let age = recognitionSessionStartedAt.duration(to: .now)
            let ageMs = Int(age.components.seconds * 1000 + age.components.attoseconds / 1_000_000_000_000_000)
            var fields: [String: Any] = [
                "state": state.rawValue,
                "gen": generation,
                "sessionAgeMs": ageMs,
                "isFinal": isFinal,
                "hadError": hadError,
                "blockedByPlayback": blockedByPlayback,
                "rawChars": diag.rawChars,
                "filteredChars": transcript?.count ?? 0,
                "segCount": diag.segmentCount,
                "wakeAckPlaying": wakeFeedbackPlayback != nil || wakeFeedbackUtteranceID != nil,
                "followUp": followUpDeadline != nil,
            ]
            if let postPlaybackVoice = diag.postPlaybackVoice {
                fields["postPlaybackVoice"] = postPlaybackVoice
            }
            if let firstMs = diag.firstSegmentStartMs { fields["firstSegMs"] = firstMs }
            if let lastMs = diag.lastSegmentEndMs { fields["lastSegEndMs"] = lastMs }
            if let domain = diag.errorDomain { fields["errDomain"] = domain }
            if let code = diag.errorCode { fields["errCode"] = code }
            diagLogger.log(event: "asr_cb", fields: fields)
        }

        if !hadError, let transcript, !transcript.isEmpty {
            consecutiveRecognitionErrors = 0
        }

        switch state {
        case .idle:
            let transcript = transcript ?? ""
            let playbackCommand = VoicePlaybackCommand.match(transcript)
            let match = VoiceWakeMatcher.matchAddress(transcript: transcript, wakeWords: wakeWords)
            if let match, playbackCommand == nil, !hasRingingReminder || !match.remainder.isEmpty {
                if !isFinal && !hadError && match.remainder.isEmpty
                    && match.matchedWord.count == 2 && match.matchedWord.hasPrefix("小") {
                    // A bare name can still grow into an ordinary noun in the next ASR revision.
                    if pendingWakeAckTask == nil {
                        pendingWakeAckTask = Task { [weak self] in
                            try? await Task.sleep(for: .milliseconds(VoiceEndpointTimings.wakeCommandGraceMilliseconds))
                            guard !Task.isCancelled, let self, !self.isShutDown else { return }
                            self.pendingWakeAckTask = nil
                            guard self.state == .idle, self.recognitionGeneration == generation,
                                  !self.hasRingingReminder else { return }
                            self.enterListening(
                                source: .wakeWord,
                                initialRemainder: "",
                                keepExistingSession: true,
                                wakeAlreadySettled: !self.audioTapBridge.heardAudio(within: .milliseconds(250))
                            )
                        }
                    }
                    return
                }
                guard !hadError || isFinal else {
                    scheduleRecognitionRestart(hadError: true)
                    return
                }
                if hasRingingReminder {
                    dismissActiveReminders(reason: "wake_word", playConfirmSound: false)
                }
                enterListening(
                    source: .wakeWord, initialRemainder: match.remainder,
                    keepExistingSession: !isFinal && !hadError,
                    allowEmbeddedWake: VoiceWakeMatcher.matchAddress(
                        transcript: transcript, wakeWords: wakeWords, allowNonLeading: false
                    ) == nil
                )
                if isFinal && liveTranscript != nil { finishListening(timedOut: false, submitReason: "idle_wake_final") }
                return
            }
            pendingWakeAckTask?.cancel()
            pendingWakeAckTask = nil

            if hasRingingReminder {
                let ackMatch = playbackCommand == .stop ? .short : VoiceReminderAckMatcher.match(transcript: transcript)
                if ackMatch == .strong || (ackMatch == .short && isFinal) || (match != nil && isFinal) {
                    dismissActiveReminders(reason: match != nil ? "wake_word" : "voice_ack")
                    return
                }
                if (ackMatch == .short || (match != nil && playbackCommand == nil)) && !hadError {
                    if pendingReminderShortAckTask == nil {
                        pendingReminderShortAckTask = Task { [weak self] in
                            try? await Task.sleep(for: .milliseconds(280))
                            guard !Task.isCancelled, let self, !self.isShutDown else { return }
                            self.pendingReminderShortAckTask = nil
                            guard self.state == .idle, self.recognitionGeneration == generation, self.hasRingingReminder else { return }
                            self.dismissActiveReminders(reason: match != nil ? "wake_word" : "voice_ack")
                        }
                    }
                    return
                }
                pendingReminderShortAckTask?.cancel()
                pendingReminderShortAckTask = nil
            }

            if isFinal || hadError {
                scheduleRecognitionRestart(hadError: hadError)
            }

        case .listening:
            if blockedByPlayback && (followUpDeadline != nil || wakeExchange?.acknowledged == true) {
                wakeExchange?.revise(transcript: "", wakeMatch: nil)
                applyListeningRevision(nil)
                if isFinal || hadError {
                    // If the replay contained only echo, keep listening with audio past
                    // the guard. Do not restart the follow-up timers or replay the echo.
                    audioTapBridge.discardPlaybackTail()
                    finishRecognitionUpdate(hadError: hadError)
                }
                return
            }
            handleListeningUpdate(transcript: transcript, isFinal: isFinal, hadError: hadError)

        case .thinking, .speaking:
            guard state == .thinking || outgoingSpeechText != nil else { return }
            if let command = VoicePlaybackCommand.match(
                transcript ?? "", audibleText: audibleSpeechText(), replyText: fullSpeechReplyText ?? ""
            ), command == .stop || (command == .pause && canPauseSpeech && !isSpeechPaused)
                || (command == .resume && isSpeechPaused) || (command == .takeTurn && canTakeTurnDuringPlayback),
               isFinal || !hadError {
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
                              self.recognitionGeneration == generation,
                              self.state == .speaking || self.state == .thinking else { return }
                        self.clearPlaybackCommandCandidate()
                        self.applyPlaybackCommand(command)
                    }
                }
                return
            }
            clearPlaybackCommandCandidate()
            if isFinal || hadError {
                stopRecognitionSession()
                if state == .speaking { scheduleStateReport() }
                scheduleRecognitionRestart(hadError: hadError)
            }

        default:
            break
        }
    }

    private func handleListeningUpdate(transcript: String?, isFinal: Bool, hadError: Bool) {
        if capturePrivacy.isMemoMode {
            if let transcript {
                let text = VoiceTextCleaner.clean(transcript, maxLength: nil)
                applyListeningRevision(text.isEmpty ? nil : text)
            }
            if isFinal || hadError { finishRecognitionUpdate(hadError: hadError) }
            return
        }
        if let transcript {
            let wakeEcho = wakeExchange?.acknowledged == true ? VoiceWakeFeedback.ready.rawValue : ""
            if let playbackCommand = VoicePlaybackCommand.match(transcript, audibleText: wakeEcho) {
                // A short partial may still become a request mentioning this command.
                wakeExchange?.revise(transcript: "", wakeMatch: nil)
                applyListeningRevision(nil)
                switch playbackCommand {
                case .takeTurn:
                    cancelDismissalSettle()
                    // Keep recognizing live audio, but never replay this control or its suffix.
                    audioTapBridge.disableReplayForCurrentRequest()
                    guard isFinal || hadError else { return }
                    audioTapBridge.clearPreRoll(acceptFromNow: true)
                    if !hadError && wakeExchange == nil && followUpDeadline == nil
                        && ensureAudioEngineRunning() && startRecognitionSession(acceptFromNow: true) { return }
                    finishRecognitionUpdate(hadError: hadError)
                case .stop:
                    settleListeningDismissal(isFinal: isFinal || hadError)
                case .pause, .resume:
                    cancelDismissalSettle()
                    stopWakeFeedback()
                    if isFinal {
                        enterStandby()
                    } else if hadError {
                        finishRecognitionUpdate(hadError: true)
                    }
                }
                return
            }
        }

        let wakeMatch = transcript.flatMap {
            VoiceWakeMatcher.matchAddress(transcript: $0, wakeWords: wakeWords, allowNonLeading: allowEmbeddedWakeInCurrentSession)
        }
        if let wakeMatch, wakeExchange == nil {
            enterListening(
                source: .wakeWord, initialRemainder: wakeMatch.remainder,
                keepExistingSession: !isFinal && !hadError
            )
            if isFinal && liveTranscript != nil { finishListening(timedOut: false) }
            return
        }

        if wakeExchange != nil {
            wakeExchange?.revise(
                transcript: transcript, wakeMatch: wakeMatch, includesAcceptedWake: recognitionIncludesAcceptedWake
            )
            applyListeningRevision(wakeExchange?.command)
        } else if let transcript {
            let text = VoiceTextCleaner.clean(transcript)
            applyListeningRevision(VoiceTextCleaner.isNoiseFragment(text) ? nil : text)
        }

        if let liveTranscript, VoiceTextCleaner.isImmediateDismissalPhrase(liveTranscript) {
            settleListeningDismissal(isFinal: isFinal || hadError)
            return
        }
        if transcript != nil {
            cancelDismissalSettle()
        } else if dismissalSettleTask != nil {
            settleListeningDismissal(isFinal: isFinal || hadError)
            return
        }

        if isFinal || hadError { finishRecognitionUpdate(hadError: hadError) }
    }

    private func settleListeningDismissal(isFinal: Bool) {
        stopWakeFeedback()
        if isFinal {
            stopAudioCapture(keepEngineWarm: true, clearPreRoll: true)
            enterStandby()
            return
        }
        guard dismissalSettleTask == nil else { return }
        let generation = recognitionGeneration
        dismissalSettleTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self, self.recognitionGeneration == generation,
                  self.state == .listening else { return }
            self.settleListeningDismissal(isFinal: true)
        }
    }

    private func cancelDismissalSettle() {
        dismissalSettleTask?.cancel()
        dismissalSettleTask = nil
    }

    private func finishRecognitionUpdate(hadError: Bool) {
        if audioEngine?.isRunning == true {
            handleListeningInterruption(hadError: hadError)
        } else {
            interruptListeningCapture()
        }
    }

    private func handleListeningInterruption(hadError: Bool) {
        let deadline = wakeExchange?.quietDeadline ?? followUpDeadline
        switch VoiceListeningInterruption.resolve(command: liveTranscript, wakeDeadline: deadline) {
        case .submit:
            finishListening(timedOut: false, submitReason: hadError ? "asr_error" : "asr_final")
        case .finishWithoutCommand:
            finishListening(timedOut: hadError, submitReason: hadError ? "asr_error_empty" : "asr_final_empty")
        case .resumeWakeCapture:
            // An empty final from the wake-word task can arrive during the guard.
            // The pending switch already owns its restart and buffered audio.
            guard postWakeFeedbackResetTask == nil else { return }
            diagLogger.log(event: "listening_resume", fields: [
                "hadError": hadError,
                "followUp": followUpDeadline != nil,
                "wakeAckPlaying": wakeFeedbackPlayback != nil || wakeFeedbackUtteranceID != nil,
                "gen": recognitionGeneration,
            ])
            // Keep the exchange and its timers while replacing the input session.
            recognitionIncludesAcceptedWake = false
            allowEmbeddedWakeInCurrentSession = false
            stopRecognitionSession()
            if hadError {
                pendingWakeAckTask?.cancel()
                pendingWakeAckTask = nil
                scheduleRecognitionRestart(hadError: true)
            } else {
                resumeListeningCapture()
            }
        }
    }

    private func resumeListeningCapture() {
        guard let deadline = wakeExchange?.quietDeadline ?? followUpDeadline else { return }
        guard ContinuousClock.now < deadline else {
            finishListening(timedOut: true)
            return
        }
        if followUpDeadline != nil {
            audioTapBridge.discardPlaybackTail()
        }
        guard ensureAudioEngineRunning(), startRecognitionSession(replayPreRoll: true) else {
            scheduleRecognitionRestart(hadError: true)
            return
        }
        scheduleWakeFeedback()
    }

    private func applyListeningRevision(_ command: String?) {
        guard liveTranscript != command else { return }
        let wasPrivate = capturePrivacy.suppressesTranscript
        capturePrivacy.observe(command)
        liveTranscript = command
        if let command {
            stopWakeFeedback()
            noSpeechTimeoutTask?.cancel()
            noSpeechTimeoutTask = nil
            scheduleSilenceEndpoint(for: command)
        } else {
            silenceEndpointTask?.cancel()
            silenceEndpointTask = nil
            scheduleWakeFeedback()
            scheduleNoSpeechTimeout(seconds: VoiceEndpointTimings.noSpeechTimeoutSeconds)
        }
        if !capturePrivacy.suppressesTranscript {
            scheduleStateReport(immediate: false)
        } else if !wasPrivate {
            // Atomically disable & purge pre-roll the instant a private memo command is detected.
            audioTapBridge.setPreRollBuffering(false, clearWhenDisabled: true)
            reason = "memo_mode_required"
            onStateChanged?()
            scheduleStateReport()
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

    private var canTakeTurnDuringPlayback: Bool {
        state == .speaking && shouldOpenFollowUpAfterSpeech
            && speakingReminderID == nil && recognitionTask != nil && audioEngine?.isRunning == true
            && canListenForFollowUp && !VoicePlaybackCommand.replyMentionsTakeTurn(fullSpeechReplyText ?? "")
    }

    private func applyPlaybackCommand(_ command: VoicePlaybackCommand) {
        switch command {
        case .stop:
            stopSpeaking(reason: "voice_ack")
        case .pause where !isSpeechPaused, .resume where isSpeechPaused:
            toggleSpeechPause()
        case .takeTurn where canTakeTurnDuringPlayback:
            interruptSpeechWithoutResume()
            shouldOpenFollowUpAfterSpeech = true
            schedulePostSpeechResume(generation: speechGeneration)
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
            if self.state == .speaking || self.state == .thinking {
                self.startPlaybackCommandCapture()
                return
            }
            guard self.state == .idle else { return }
            // Seamlessly recycle the recognition task every 45s to avoid Apple's 60s task limit,
            // replaying the pre-roll buffer so opening syllables at the boundary are never lost.
            if self.ensureAudioEngineRunning(), self.startRecognitionSession(replayPreRoll: true) {
                self.scheduleWakeRollover()
            } else {
                self.enterStandby()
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
        let delayMs = hadError
            ? min(250 * consecutiveRecognitionErrors, 2000)
            : VoiceEndpointTimings.normalRestartDelayMilliseconds

        restartRetryTask?.cancel()
        restartRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(delayMs))
            guard !Task.isCancelled, let self, !self.isShutDown,
                  self.recognitionGeneration == capturedGeneration else { return }
            if self.state == .listening {
                self.resumeListeningCapture()
                return
            }
            if self.state == .speaking || self.state == .thinking {
                self.startPlaybackCommandCapture()
                return
            }
            guard self.state == .idle else { return }
            if self.ensureAudioEngineRunning(), self.startRecognitionSession(replayPreRoll: true) {
                self.scheduleWakeRollover()
            } else {
                self.enterStandby()
            }
        }
    }

    private func scheduleStandbyRetry() {
        restartRetryTask?.cancel()
        restartRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            if self.state == .unavailable && self.wakeWordEnabled {
                self.enterStandby()
            }
        }
    }

    private func scheduleSilenceEndpoint(for text: String) {
        silenceEndpointTask?.cancel()
        let waitSeconds = VoiceEndpointTimings.submissionDelay(for: text)
        silenceEndpointTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(waitSeconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            // Partial text can stop changing before the speaker has finished the sentence.
            let deadline = ContinuousClock.now.advanced(by: .milliseconds(1200))
            while ContinuousClock.now < deadline && self.audioTapBridge.heardAudio(within: .milliseconds(350)) {
                try? await Task.sleep(for: .milliseconds(100))
                guard !Task.isCancelled, !self.isShutDown else { return }
            }
            self.finishListening(timedOut: false, submitReason: "silence_endpoint")
        }
    }

    private func scheduleNoSpeechTimeout(seconds: TimeInterval) {
        noSpeechTimeoutTask?.cancel()
        let clock = ContinuousClock()
        let deadline = wakeExchange?.quietDeadline ?? followUpDeadline ?? clock.now.advanced(by: .seconds(seconds))
        noSpeechTimeoutTask = Task { [weak self] in
            try? await clock.sleep(until: deadline)
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            if self.audioTapBridge.heardAudio(within: .milliseconds(350)) {
                try? await clock.sleep(until: deadline.advanced(by: .seconds(1)))
            }
            guard !Task.isCancelled, !self.isShutDown else { return }
            guard self.state == .listening, (self.liveTranscript ?? "").isEmpty else { return }
            self.finishListening(timedOut: true, submitReason: "no_speech_timeout")
        }
    }

    private func scheduleMaxListeningTimeout() {
        maxListeningTask?.cancel()
        maxListeningTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(VoiceEndpointTimings.maxListeningSeconds))
            guard !Task.isCancelled, let self, !self.isShutDown else { return }
            self.finishListening(timedOut: true, submitReason: "max_listening_timeout")
        }
    }

    private func installAudioConfigObserver() {
        guard audioConfigObserver == nil else { return }
        audioConfigObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let engine = notification.object as? AVAudioEngine else { return }
            let engineID = ObjectIdentifier(engine)
            Task { @MainActor [weak self] in
                self?.handleAudioConfigurationChanged(engineID: engineID)
            }
        }
    }

    private func interruptListeningCapture() {
        refreshSystemStatus()
        stopWakeFeedback()
        stopAudioEngine()
        audioEngine = nil
        handleListeningInterruption(hadError: true)
        if state == .listening { scheduleStateReport() }
    }

    private static func diagnosticDeviceCategory(_ name: String?) -> String {
        guard let raw = name?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return "none"
        }
        let lower = raw.lowercased()
        if lower.contains("usb") { return "usb" }
        if lower.contains("airpods") || lower.contains("bluetooth") { return "bluetooth" }
        if lower.contains("built-in") || lower.contains("macbook") || lower.contains("mac mini") || lower.contains("内建") {
            return "builtin"
        }
        return "external"
    }

    private func handleAudioConfigurationChanged(engineID: ObjectIdentifier) {
        guard !isShutDown, audioEngine.map(ObjectIdentifier.init) == engineID else { return }
        diagLogger.log(event: "audio_config_change", fields: [
            "state": state.rawValue,
            "deviceCategory": Self.diagnosticDeviceCategory(inputDeviceName),
            "engineRunning": audioEngine?.isRunning ?? false,
            "gen": recognitionGeneration,
        ])
        configChangeTask?.cancel()
        if state == .listening {
            interruptListeningCapture()
            return
        }
        configChangeTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled, let self, !self.isShutDown,
                  self.audioEngine.map(ObjectIdentifier.init) == engineID else { return }
            let previousDevice = self.inputDeviceName
            self.refreshSystemStatus()
            let captureNeedsRestart = self.inputDeviceName != previousDevice || self.audioEngine?.isRunning != true
            if self.state == .idle && captureNeedsRestart {
                self.stopAudioCapture()
                self.enterStandby()
            } else if self.state == .listening && captureNeedsRestart {
                self.interruptListeningCapture()
            } else if captureNeedsRestart && self.wakeWordEnabled
                        && (self.state == .thinking || (self.state == .speaking && self.outgoingSpeechText != nil)) {
                self.stopAudioCapture()
                self.startPlaybackCommandCapture()
            } else if self.inputDeviceName != previousDevice {
                self.scheduleStateReport()
            }
        }
    }

    private func cancelAllTimersAndAsyncWork() {
        cancelPostWakeFeedbackReset()
        cancelDismissalSettle()
        rolloverTask?.cancel()
        silenceEndpointTask?.cancel()
        noSpeechTimeoutTask?.cancel()
        maxListeningTask?.cancel()
        restartRetryTask?.cancel()
        postSpeechResumeTask?.cancel()
        stoppedBadgeTask?.cancel()
        cancelSpeechFetch()
        remoteVoiceSyncTask?.cancel()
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
        stoppedBadgeTask = nil
        remoteVoiceSyncTask = nil
        voiceSettingsTask = nil
        turnTask = nil
        permissionTask = nil
        wakeResumeTask = nil
        configChangeTask = nil
        transcriptThrottleTask = nil
        statePostTask = nil
        reminderPollTask = nil
        reminderAckTask = nil
        pendingHomeReceipts.removeAll()
        pendingStatePayloads.removeAll()
    }

    // MARK: - Reminder Polling & Acknowledgement

    private func startReminderPolling() {
        guard reminderPollTask == nil else { return }
        reminderPollTask = Task { [weak self] in
            let clock = ContinuousClock()
            var nextWakeWordsPoll = clock.now
            while !Task.isCancelled {
                guard self != nil else { return }
                let nextPoll = clock.now.advanced(by: .seconds(1))
                if clock.now >= nextWakeWordsPoll {
                    nextWakeWordsPoll = clock.now.advanced(by: .seconds(3))
                    self?.syncVoiceSettings()
                    async let reminders: Void? = self?.pollReminders()
                    await self?.pollConsoleWakeWords()
                    _ = await reminders
                } else {
                    await self?.pollReminders()
                }
                if let self, let ready = await self.readHomeReceipt() {
                    _ = self.speakHomeReceipt(ready, openFollowUp: false)
                }
                try? await clock.sleep(until: nextPoll)
            }
        }
    }

    private func readHomeReceipt(afterSpeech generation: UInt64? = nil) async -> (id: UUID, text: String)? {
        pendingHomeReceipts.removeAll { $0.deadline <= .now }
        guard !pendingHomeReceipts.isEmpty, canSpeakHomeReceipt(afterSpeech: generation),
              let token = VoiceBridgeToken.load(from: tokenURL) else { return nil }
        for pending in pendingHomeReceipts {
            guard !Task.isCancelled, canSpeakHomeReceipt(afterSpeech: generation) else { return nil }
            guard let request = try? VoiceAPIRequestBuilder.buildHomeReceiptRequest(origin: origin, id: pending.id, token: token),
                  let (data, response) = try? await session.data(for: request),
                  (response as? HTTPURLResponse)?.statusCode == 200,
                  let result = try? JSONDecoder().decode(VoiceHomeReceiptResponse.self, from: data) else { continue }
            guard !Task.isCancelled, canSpeakHomeReceipt(afterSpeech: generation) else { return nil }
            let text = VoiceTextCleaner.clean(result.text ?? "", maxLength: 100)
            if result.status == "confirmed", !text.isEmpty {
                return (pending.id, text)
            }
            if result.status == "expired" { pendingHomeReceipts.removeAll { $0.id == pending.id } }
        }
        return nil
    }

    private func canSpeakHomeReceipt(afterSpeech generation: UInt64?) -> Bool {
        guard !isShutDown, !offlineVoiceSuspended, wakeWordEnabled || activeTriggerSource == .hotkey,
              !gestureAnnouncementsMuted, !hasRingingReminder, !capturePrivacy.suppressesTranscript,
              reason != "voice_playback_stopped", pendingWakeAckTask == nil, pendingReminderShortAckTask == nil else {
            return false
        }
        if let generation { return state == .speaking && speechGeneration == generation && speakingReminderID == nil }
        return state == .idle || state == .muted
    }

    private func speakHomeReceipt(_ ready: (id: UUID, text: String), afterSpeech generation: UInt64? = nil,
                                  openFollowUp: Bool) -> Bool {
        guard canSpeakHomeReceipt(afterSpeech: generation),
              let receipt = pendingHomeReceipts.first(where: { $0.id == ready.id && $0.deadline > .now }) else { return false }
        pendingHomeReceipts.removeAll { $0.id == ready.id }
        shouldOpenFollowUpAfterSpeech = openFollowUp
        beginSpeaking(ready.text, voice: receipt.voice)
        return true
    }

    private func pollConsoleWakeWords() async {
        guard let request = try? VoiceAPIRequestBuilder.buildConsoleWakeWordsRequest(origin: origin),
              let (data, response) = try? await session.data(for: request),
              !Task.isCancelled, !isShutDown,
              (response as? HTTPURLResponse)?.statusCode == 200,
              let payload = try? JSONDecoder().decode(VoiceConsoleWakeWords.self, from: data),
              payload.words.count <= 16,
              payload.words.allSatisfy({ (2...32).contains($0.unicodeScalars.count) }) else { return }
        let next = VoiceWakeMatcher.combinedWakeWords(defaults: configuredWakeWords, custom: payload.words)
        pendingWakeWords = next == wakeWords ? nil : next
        guard pendingWakeWords != nil, state == .idle || state == .muted || state == .unavailable,
              pendingWakeAckTask == nil, pendingReminderShortAckTask == nil else { return }
        enterStandby()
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
        let now = Date()
        let ringingIDs = Set(ringing.map(\.id))
        gestureDismissedReminderUntil = gestureDismissedReminderUntil.filter { id, deadline in
            ringingIDs.contains(id) && deadline > now
        }
        let effective = ringing.filter { gestureDismissedReminderUntil[$0.id] == nil }
        if activeRingingReminders != effective {
            activeRingingReminders = effective
            onStateChanged?()
        }
        if ringing.isEmpty {
            reminderDeduplicator.reset()
        }
        if let speakingReminderID, !effective.contains(where: { $0.id == speakingReminderID }) {
            stopReminderPlayback(playConfirmSound: false)
            return
        }

        announceNextRingingReminder()
    }

    private func announceNextRingingReminder() {
        guard !offlineVoiceSuspended, !gestureAnnouncementsMuted else { return }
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
            liveTranscript: capturePrivacy.publicTranscript(liveTranscript),
            reason: reason ?? (canTakeTurnDuringPlayback ? "voice_playback_take_turn" : nil)
        )
    }

    private func scheduleStateReport(immediate: Bool = true) {
        guard !isShutDown else { return }
        let now = ContinuousClock.now
        let interval = Duration.milliseconds(VoiceEndpointTimings.transcriptThrottleMilliseconds)
        if immediate || now >= nextTranscriptReportAt {
            transcriptThrottleTask?.cancel()
            transcriptThrottleTask = nil
            nextTranscriptReportAt = now.advanced(by: interval)
            enqueueStatePayload(currentStatePayload())
            return
        }

        guard transcriptThrottleTask == nil else { return }
        let deadline = nextTranscriptReportAt
        transcriptThrottleTask = Task { [weak self] in
            try? await Task.sleep(until: deadline, clock: .continuous)
            guard !Task.isCancelled, let self else { return }
            self.transcriptThrottleTask = nil
            self.scheduleStateReport()
        }
    }

    private func enqueueStatePayload(_ payload: VoiceStateUpdateRequest) {
        if payload.state == .listening {
            // Keep a pending exit from listening ahead of the latest capture update.
            if pendingStatePayloads.last?.state == .listening { pendingStatePayloads.removeLast() }
            pendingStatePayloads.append(payload)
        } else {
            pendingStatePayloads = [payload]
        }
        guard statePostTask == nil else { return }
        statePostTask = Task { [weak self] in
            guard let self else { return }
            while !self.isShutDown && !self.pendingStatePayloads.isEmpty {
                await self.sendStatePayload(self.pendingStatePayloads.removeFirst())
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

    private func submitMemoDraft(body: String) async -> Bool {
        guard let token = VoiceBridgeToken.load(from: tokenURL),
              let request = try? VoiceAPIRequestBuilder.memoDraftRequest(origin: origin, token: token, body: body),
              let (_, response) = try? await session.data(for: request) else { return false }
        return (response as? HTTPURLResponse)?.statusCode == 201
    }

    private func submitVoiceTurn(text: String, source: VoiceTriggerSource) async -> Result<VoiceTurnResponse, Error> {
        guard let token = VoiceBridgeToken.load(from: tokenURL) else {
            return .failure(VoiceBridgeClientError.missingBridgeToken)
        }
        do {
            let request = try VoiceAPIRequestBuilder.turnRequest(
                origin: origin,
                token: token,
                payload: VoiceTurnRequest(text: text, source: source, homeReceipts: true)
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

    private func syncVoiceSettings() {
        guard !isShutDown, voiceSettingsTask == nil else { return }
        let epoch = localVoiceSelectionEpoch
        remoteVoiceSyncTask?.cancel()
        remoteVoiceSyncTask = Task { [weak self] in
            guard let self, let settings = await self.fetchRemoteVoiceSettings(),
                  !Task.isCancelled, !self.isShutDown, self.localVoiceSelectionEpoch == epoch,
                  self.voiceSettingsTask == nil else { return }
            self.applyWakePlaybackVoice(settings.wakePlaybackVoice)
            if let voice = settings.ttsVoice, self.currentTtsVoice != voice {
                self.currentTtsVoice = voice
                self.onStateChanged?()
            }
            guard self.wakeAudio == nil, case .edge(let voice?) = settings.wakePlaybackVoice,
                  let audio = await self.fetchWakeAudio(voice: voice),
                  !Task.isCancelled, !self.isShutDown, self.localVoiceSelectionEpoch == epoch,
                  self.wakePlaybackVoice == .edge(voice) else { return }
            self.wakeAudio = audio
        }
    }

    private func applyWakePlaybackVoice(_ voice: VoiceTurnPlaybackVoice) {
        guard wakePlaybackVoice != voice else { return }
        wakePlaybackVoice = voice
        wakeAudio = nil
    }

    private func fetchRemoteVoiceSettings() async -> VoiceSnapshotSummary? {
        guard let request = try? VoiceAPIRequestBuilder.buildVoiceSnapshotRequest(origin: origin) else {
            return nil
        }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode) else {
                return nil
            }
            return try JSONDecoder().decode(VoiceSnapshotSummary.self, from: data)
        } catch {
            return nil
        }
    }

    private func fetchWakeAudio(voice: VoiceTtsVoice) async -> Data? {
        guard let request = try? VoiceAPIRequestBuilder.buildWakeAudioRequest(origin: origin, voice: voice),
              let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.mimeType == "audio/mpeg", http.value(forHTTPHeaderField: "X-Voice-Id") == voice.rawValue,
              !data.isEmpty, data.count <= 256 * 1024 else { return nil }
        return VoiceAudioSilenceTrimmer.trimmedWAV(encoded: data, leadPaddingMs: 15, trailPaddingMs: 40) ?? data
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
        tapEpoch: UInt64,
        bridge: AudioTapBridge
    ) {
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, when in
            let hostTime = when.isHostTimeValid ? when.hostTime : 0
            bridge.append(buffer, hostTime: hostTime, tapEpoch: tapEpoch)
        }
    }

    private nonisolated static func makeRecognitionTask(
        recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        playbackCommandsOnly: Bool,
        postPlaybackTail: String?,
        postPlaybackGuardSeconds: TimeInterval,
        audioTapBridge: AudioTapBridge,
        onUpdate: @escaping @Sendable (String?, Bool, Bool, Bool, RecognitionCallbackDiag) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            var transcript = result?.bestTranscription.formattedString
            let rawChars = transcript?.count ?? 0
            let rawSegments = result?.bestTranscription.segments ?? []
            if playbackCommandsOnly, let text = transcript, let segments = result?.bestTranscription.segments {
                transcript = VoicePlaybackCommand.latestPhrase(
                    text,
                    segments: segments.map { ($0.substring, $0.timestamp, $0.duration) }
                )
            }
            let filtered = VoiceFollowUpAudio.filterPostPlaybackTranscript(
                transcript,
                tail: postPlaybackTail,
                guardState: audioTapBridge.postPlaybackGuardState(),
                segments: rawSegments.map { ($0.substring, $0.substringRange, $0.timestamp, $0.duration) },
                guardSeconds: postPlaybackGuardSeconds
            )
            let nsError = error as NSError?
            let firstSegMs = rawSegments.first.map { Int(($0.timestamp * 1000).rounded()) }
            let lastSegEndMs = rawSegments.last.map { Int((($0.timestamp + $0.duration) * 1000).rounded()) }
            let diag = RecognitionCallbackDiag(
                rawChars: rawChars,
                segmentCount: rawSegments.count,
                firstSegmentStartMs: firstSegMs,
                lastSegmentEndMs: lastSegEndMs,
                errorDomain: nsError?.domain,
                errorCode: nsError?.code,
                postPlaybackVoice: filtered.postPlaybackVoice
            )
            onUpdate(filtered.transcript, result?.isFinal ?? false, error != nil, filtered.blockedByPlayback, diag)
        }
    }
}
