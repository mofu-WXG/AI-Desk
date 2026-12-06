import AVFoundation
import CoreMedia
import CoreVideo
import Foundation
import Vision

// Video-only capture. This type never opens an audio device, never adds an audio
// output, and never writes image or video files. `off` stops the session and
// removes inputs so the hardware indicator can turn off.

private final class VisionNoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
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

private enum VisionCapturePreset: Equatable {
    case away
    case desk

    var sessionPreset: AVCaptureSession.Preset {
        switch self {
        case .away: return .vga640x480
        case .desk: return .hd1280x720
        }
    }

    static func resolve(interval: TimeInterval?) -> VisionCapturePreset {
        guard let interval, interval >= VisionSampling.awayInterval else { return .desk }
        return .away
    }
}

private enum VisionDeviceCatalog {
    static func candidates() -> [VisionCameraCandidate] {
        let discovery = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.external, .builtInWideAngleCamera, .continuityCamera, .deskViewCamera],
            mediaType: .video,
            position: .unspecified
        )
        return discovery.devices.map { device in
            let transport: VisionCameraTransport
            switch device.deviceType {
            case .external:
                transport = .external
            case .builtInWideAngleCamera:
                transport = .builtIn
            case .continuityCamera, .deskViewCamera:
                transport = .continuity
            default:
                transport = .unknown
            }
            let media: VisionCameraMedia = device.hasMediaType(.audio) ? .both : .video
            return VisionCameraCandidate(
                uniqueID: device.uniqueID,
                localizedName: device.localizedName,
                transport: transport,
                media: media
            )
        }
    }
}

private final class VisionCaptureSession: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.mofu-wxg.ai-desk.vision.capture")
    private let session = AVCaptureSession()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let lock = NSLock()
    private var minimumInterval: TimeInterval = .greatestFiniteMagnitude
    private var detailedAnalysis = false
    private var lastEmit = Date.distantPast
    private var acceptingFrames = false
    private var currentID: String?
    private var currentPreset: VisionCapturePreset?
    private var outputInstalled = false

    var onFrame: (@Sendable (VisionFrameObservation) -> Void)?
    var onRunning: (@Sendable (Bool) -> Void)?
    var onFailed: (@Sendable (String) -> Void)?

    func setInterval(_ interval: TimeInterval?) {
        lock.lock()
        if let interval {
            minimumInterval = interval
            detailedAnalysis = interval < VisionSampling.awayInterval
        } else {
            minimumInterval = .greatestFiniteMagnitude
            detailedAnalysis = false
        }
        lock.unlock()
    }

    func start(uniqueID: String, preset: VisionCapturePreset, interval: TimeInterval?) {
        setInterval(interval)
        queue.async {
            if self.currentID == uniqueID, self.currentPreset == preset, self.session.isRunning, self.acceptingFrames {
                return
            }
            self.configure(uniqueID: uniqueID, preset: preset)
        }
    }

    func stopAndRemoveInputs() {
        setInterval(nil)
        queue.async {
            self.acceptingFrames = false
            self.currentID = nil
            self.currentPreset = nil
            if self.session.isRunning {
                self.session.stopRunning()
            }
            self.session.beginConfiguration()
            for input in self.session.inputs {
                self.session.removeInput(input)
            }
            self.removeAudioConnections()
            self.session.commitConfiguration()
        }
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        lock.lock()
        let interval = minimumInterval
        let detailed = detailedAnalysis
        let accepting = acceptingFrames
        let elapsed = Date().timeIntervalSince(lastEmit)
        let due = accepting && elapsed >= interval
        if due { lastEmit = Date() }
        lock.unlock()
        guard due, let observation = VisionFrameAnalyzer.observation(from: sampleBuffer, detailed: detailed) else {
            return
        }
        onFrame?(observation)
    }

    private func configure(uniqueID: String, preset: VisionCapturePreset) {
        acceptingFrames = false
        guard let device = AVCaptureDevice(uniqueID: uniqueID), device.hasMediaType(.video) else {
            onFailed?("device_missing")
            return
        }
        guard let input = try? AVCaptureDeviceInput(device: device) else {
            onFailed?("摄像头打开失败")
            return
        }
        if session.isRunning {
            session.stopRunning()
        }
        session.beginConfiguration()
        if session.canSetSessionPreset(preset.sessionPreset) {
            session.sessionPreset = preset.sessionPreset
        }
        for existing in session.inputs {
            session.removeInput(existing)
        }
        guard session.canAddInput(input) else {
            session.commitConfiguration()
            onFailed?("摄像头打开失败")
            return
        }
        let hasAudio = device.hasMediaType(.audio)
        if hasAudio {
            session.addInputWithNoConnections(input)
        } else {
            session.addInput(input)
        }
        installVideoOutputIfNeeded()
        if hasAudio {
            let videoPorts = input.ports.filter { $0.mediaType == .video }
            let connection = AVCaptureConnection(inputPorts: videoPorts, output: videoOutput)
            guard !videoPorts.isEmpty, session.canAddConnection(connection) else {
                session.removeInput(input)
                session.commitConfiguration()
                onFailed?("摄像头打开失败")
                return
            }
            session.addConnection(connection)
        }
        removeAudioConnections()
        guard session.outputs.allSatisfy({ $0 === videoOutput }) else {
            for output in session.outputs where output !== videoOutput {
                session.removeOutput(output)
            }
            session.commitConfiguration()
            onFailed?("摄像头打开失败")
            return
        }
        session.commitConfiguration()
        currentID = uniqueID
        currentPreset = preset
        acceptingFrames = true
        if !session.isRunning {
            session.startRunning()
        }
        onRunning?(session.isRunning)
    }

    private func installVideoOutputIfNeeded() {
        guard !outputInstalled else { return }
        videoOutput.alwaysDiscardsLateVideoFrames = true
        videoOutput.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
        ]
        videoOutput.setSampleBufferDelegate(self, queue: queue)
        if session.canAddOutput(videoOutput) {
            session.addOutput(videoOutput)
            outputInstalled = true
        }
    }

    private func removeAudioConnections() {
        for connection in session.connections where connection.inputPorts.contains(where: { $0.mediaType == .audio }) {
            session.removeConnection(connection)
        }
    }
}

private enum VisionFrameAnalyzer {
    static func observation(from sampleBuffer: CMSampleBuffer, detailed: Bool) -> VisionFrameObservation? {
        guard let pixel = CMSampleBufferGetImageBuffer(sampleBuffer) else { return nil }
        let luma = lumaStatistics(pixel) ?? (mean: 0.5, stdDev: 0.2)
        let at = Date()
        if VisionOcclusionTracker.isDark(mean: luma.mean, stdDev: luma.stdDev) {
            return VisionFrameObservation(
                at: at,
                lumaMean: luma.mean,
                lumaStdDev: luma.stdDev,
                personDetected: false,
                posture: nil
            )
        }
        let personRequest = VNDetectHumanRectanglesRequest()
        let poseRequest = VNDetectHumanBodyPoseRequest()
        let faceRequest = VNDetectFaceRectanglesRequest()
        var requests: [VNRequest] = [personRequest]
        if detailed {
            requests.append(poseRequest)
            requests.append(faceRequest)
        }
        let handler = VNImageRequestHandler(cmSampleBuffer: sampleBuffer, orientation: .up, options: [:])
        try? handler.perform(requests)
        var personDetected = !(personRequest.results?.isEmpty ?? true)
        var posture: VisionPostureFrameSample?
        if detailed, let pose = poseRequest.results?.first {
            let input = VisionPoseMetricsInput(
                nose: joint(.nose, pose),
                leftEye: joint(.leftEye, pose),
                rightEye: joint(.rightEye, pose),
                leftEar: joint(.leftEar, pose),
                rightEar: joint(.rightEar, pose),
                neck: joint(.neck, pose),
                leftShoulder: joint(.leftShoulder, pose),
                rightShoulder: joint(.rightShoulder, pose),
                faceWidth: faceRequest.results?.first.map { Double($0.boundingBox.width) }
            )
            posture = VisionPoseMetrics.sample(from: input)
            if posture != nil { personDetected = true }
        }
        return VisionFrameObservation(
            at: at,
            lumaMean: luma.mean,
            lumaStdDev: luma.stdDev,
            personDetected: personDetected,
            posture: posture
        )
    }

    private static func joint(
        _ name: VNHumanBodyPoseObservation.JointName,
        _ pose: VNHumanBodyPoseObservation
    ) -> VisionJoint? {
        guard let point = try? pose.recognizedPoint(name), point.confidence > 0 else { return nil }
        return VisionJoint(x: Double(point.location.x), y: Double(point.location.y), confidence: Double(point.confidence))
    }

    private static func lumaStatistics(_ buffer: CVPixelBuffer) -> (mean: Double, stdDev: Double)? {
        guard CVPixelBufferGetPixelFormatType(buffer) == kCVPixelFormatType_32BGRA else { return nil }
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        guard width > 0, height > 0, bytesPerRow >= width * 4 else { return nil }
        let step = 8
        var count = 0
        var sum = 0.0
        var sumSquares = 0.0
        for y in stride(from: 0, to: height, by: step) {
            let row = base.advanced(by: y * bytesPerRow).assumingMemoryBound(to: UInt8.self)
            for x in stride(from: 0, to: width, by: step) {
                let offset = x * 4
                let blue = Double(row[offset])
                let green = Double(row[offset + 1])
                let red = Double(row[offset + 2])
                let luma = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255.0
                sum += luma
                sumSquares += luma * luma
                count += 1
            }
        }
        guard count > 0 else { return nil }
        let mean = sum / Double(count)
        let variance = max(0, sumSquares / Double(count) - mean * mean)
        return (mean, variance.squareRoot())
    }
}

@MainActor
final class VisionController {
    private let origin: LoopbackOrigin
    private let tokenURL: URL
    private let session: URLSession
    private let sessionDelegate = VisionNoRedirectDelegate()
    private let capture = VisionCaptureSession()
    private var engine = VisionEngine()
    private var deduper = VisionCommandDeduper()
    private var mutationEpoch: UInt64 = 0
    private var publishedEpoch: UInt64 = 0
    private var sleepHeld = false
    private var isShutDown = false
    private var lastMute: Bool?
    private var syncingCapture = false
    private var pollTask: Task<Void, Never>?
    private var clockTask: Task<Void, Never>?
    private var permissionTask: Task<Void, Never>?
    private var reportTask: Task<Void, Never>?
    private var pendingReport = false
    private var lastReportAt = Date.distantPast

    var onStateChanged: (() -> Void)?
    var onVoicePrompt: ((String) -> Void)?
    var onWorkVoiceMuteChanged: ((Bool) -> Void)?

    var mode: VisionMode { engine.mode }
    var runtimeState: VisionRuntimeState { engine.runtimeState }
    var isPaused: Bool { engine.isPaused }
    var statusMenuTitle: String {
        VisionStatusCopy.menuTitle(mode: engine.mode, runtimeState: engine.runtimeState)
    }

    init(origin: LoopbackOrigin, tokenURL: URL = VoiceBridgeToken.defaultURL) {
        self.origin = origin
        self.tokenURL = tokenURL
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        self.session = URLSession(configuration: config, delegate: sessionDelegate, delegateQueue: nil)
    }

    func start() {
        guard !isShutDown else { return }
        capture.onFrame = { [weak self] frame in
            Task { @MainActor [weak self] in
                self?.ingest(frame)
            }
        }
        capture.onRunning = { [weak self] running in
            Task { @MainActor [weak self] in
                guard let self, running else { return }
                self.engine.noteCaptureRunning()
                self.publish(forceReport: true)
            }
        }
        capture.onFailed = { [weak self] message in
            Task { @MainActor [weak self] in
                guard let self, self.engine.mode != .off else { return }
                if message == "device_missing" {
                    self.engine.noteDeviceMissing()
                } else {
                    self.engine.noteCaptureFailed(message)
                }
                self.publish(forceReport: true)
            }
        }
        refreshPermission()
        publish(forceReport: false)
        startClock()
        startPolling()
    }

    func shutdown() {
        guard !isShutDown else { return }
        isShutDown = true
        pollTask?.cancel()
        clockTask?.cancel()
        permissionTask?.cancel()
        reportTask?.cancel()
        capture.stopAndRemoveInputs()
        if engine.mode != .off {
            _ = engine.setMode(.off, at: Date())
        }
        session.invalidateAndCancel()
    }

    func prepareForSleep() {
        guard !isShutDown else { return }
        sleepHeld = true
        engine.forgetClockGap(at: Date())
        capture.stopAndRemoveInputs()
    }

    func resumeAfterWake() {
        guard !isShutDown else { return }
        sleepHeld = false
        engine.forgetClockGap(at: Date())
        syncCapture()
    }

    @discardableResult
    func setMode(_ mode: VisionMode, source: String = "shell") -> String {
        let speech = engine.setMode(mode, at: Date())
        publish(forceReport: true)
        postMode(mode, source: source)
        return speech
    }

    @discardableResult
    func pause(minutes: Int, source: String = "shell") -> String {
        let speech = engine.pause(minutes: minutes, at: Date())
        publish(forceReport: true)
        postPause(minutes: min(60, max(1, minutes)), source: source)
        return speech
    }

    @discardableResult
    func resume(source: String = "shell") -> String {
        let speech = engine.resume(at: Date())
        publish(forceReport: true)
        postResume(source: source)
        return speech
    }

    @discardableResult
    func beginCalibration(target: VisionActiveMode?, source: String = "shell") -> String {
        let speech = engine.beginCalibration(target: target, at: Date())
        publish(forceReport: true)
        postCalibrate(target, source: source)
        return speech
    }

    func apply(_ command: VisionCommandEvent) {
        guard deduper.accept(command.id) else { return }
        mutationEpoch += 1
        publishedEpoch = mutationEpoch
        _ = engine.apply(command, at: Date())
        publish(forceReport: true)
    }

    @discardableResult
    func applyOffline(_ action: VisionOfflineAction) -> String {
        let now = Date()
        let speech: String
        switch action {
        case .setMode(let mode):
            speech = engine.setMode(mode, at: now)
            publish(forceReport: true)
            postMode(mode, source: "voice")
        case .pause(let minutes):
            speech = engine.pause(minutes: minutes, at: now)
            publish(forceReport: true)
            postPause(minutes: minutes, source: "voice")
        case .resume:
            speech = engine.resume(at: now)
            publish(forceReport: true)
            postResume(source: "voice")
        case .calibrate(let target):
            speech = engine.beginCalibration(target: target, at: now)
            publish(forceReport: true)
            postCalibrate(target, source: "voice")
        case .queryStatus:
            speech = engine.statusSpeech()
        }
        return speech
    }

    private func ingest(_ frame: VisionFrameObservation) {
        guard !isShutDown else { return }
        let intervalBefore = engine.samplingInterval
        let runtimeBefore = engine.runtimeState
        let effect = engine.ingest(frame)
        if let prompt = effect.voicePrompt {
            onVoicePrompt?(prompt)
        }
        if effect.changed || engine.samplingInterval != intervalBefore || engine.runtimeState != runtimeBefore {
            publish(forceReport: effect.changed || engine.runtimeState != runtimeBefore)
        }
    }

    private func publish(forceReport: Bool) {
        syncCapture()
        let mute = engine.mutesWorkVoice
        if mute != lastMute {
            lastMute = mute
            onWorkVoiceMuteChanged?(mute)
        }
        onStateChanged?()
        scheduleReport(force: forceReport)
    }

    private func syncCapture() {
        guard !syncingCapture else { return }
        syncingCapture = true
        defer { syncingCapture = false }
        let plan = engine.capturePlan
        if sleepHeld || !plan.running || !plan.videoInputOnly || plan.audioInputPermitted {
            capture.stopAndRemoveInputs()
            return
        }
        guard engine.permission == .granted else {
            capture.stopAndRemoveInputs()
            if engine.permission == .notDetermined, engine.mode != .off {
                requestPermission()
            }
            return
        }
        let camera = VisionCameraSelector.preferred(VisionDeviceCatalog.candidates())
        guard let camera else {
            engine.noteDeviceMissing()
            capture.stopAndRemoveInputs()
            return
        }
        engine.noteDevice(name: camera.localizedName)
        let interval = engine.samplingInterval
        capture.start(
            uniqueID: camera.uniqueID,
            preset: VisionCapturePreset.resolve(interval: interval),
            interval: interval
        )
    }

    private func refreshPermission() {
        engine.notePermission(Self.map(AVCaptureDevice.authorizationStatus(for: .video)))
    }

    private func requestPermission() {
        guard permissionTask == nil else { return }
        permissionTask = Task { [weak self] in
            let granted = await AVCaptureDevice.requestAccess(for: .video)
            guard let self else { return }
            self.permissionTask = nil
            guard !self.isShutDown else { return }
            self.engine.notePermission(granted ? .granted : .denied)
            self.publish(forceReport: true)
        }
    }

    private static func map(_ status: AVAuthorizationStatus) -> VisionPermissionState {
        switch status {
        case .authorized: return .granted
        case .denied: return .denied
        case .restricted: return .restricted
        case .notDetermined: return .notDetermined
        @unknown default: return .unavailable
        }
    }

    private func startClock() {
        clockTask?.cancel()
        clockTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self, !self.isShutDown else { return }
                let effect = self.engine.tick(at: Date())
                if let prompt = effect.voicePrompt {
                    self.onVoicePrompt?(prompt)
                }
                if effect.changed {
                    self.publish(forceReport: true)
                } else if self.engine.mode != .off {
                    self.scheduleReport(force: false)
                }
            }
        }
    }

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, !self.isShutDown else { return }
                await self.pullSnapshot()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func pullSnapshot() async {
        guard let request = try? VisionAPIRequestBuilder.snapshotRequest(origin: origin) else { return }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            let snapshot = try JSONDecoder().decode(VisionSnapshot.self, from: data)
            applyRemote(snapshot)
        } catch {
            return
        }
    }

    private func applyRemote(_ snapshot: VisionSnapshot) {
        guard mutationEpoch == publishedEpoch, !isShutDown else { return }
        var changed = false
        if snapshot.settings != engine.settings {
            engine.replaceSettings(snapshot.settings)
            changed = true
        }
        engine.replaceCalibrations(snapshot.calibrations)
        if snapshot.mode != engine.mode {
            _ = engine.setMode(snapshot.mode, at: Date())
            changed = true
        }
        if let until = snapshot.pauseUntil, let date = VisionTime.date(from: until), date > Date() {
            if !engine.isPaused {
                let minutes = max(1, min(60, Int((date.timeIntervalSinceNow / 60).rounded(.up))))
                _ = engine.pause(minutes: minutes, at: Date())
                changed = true
            }
        } else if snapshot.pauseUntil == nil, engine.isPaused, snapshot.mode == engine.mode {
            _ = engine.resume(at: Date())
            changed = true
        }
        if changed {
            publish(forceReport: true)
        }
    }

    private func scheduleReport(force: Bool) {
        if !force, Date().timeIntervalSince(lastReportAt) < 5 { return }
        lastReportAt = Date()
        pendingReport = true
        guard reportTask == nil else { return }
        reportTask = Task { [weak self] in
            guard let self else { return }
            while self.pendingReport {
                self.pendingReport = false
                guard !self.isShutDown else { break }
                await self.sendReport()
            }
            self.reportTask = nil
        }
    }

    private func sendReport() async {
        let payload = engine.consumeReport()
        await send { token in
            try VisionAPIRequestBuilder.stateRequest(origin: self.origin, token: token, payload: payload)
        }
    }

    private func postMode(_ mode: VisionMode, source: String) {
        let epoch = beginMutation()
        Task { [weak self] in
            guard let self else { return }
            await self.send { token in
                try VisionAPIRequestBuilder.modeRequest(
                    origin: self.origin, token: token, mode: mode, source: source
                )
            }
            self.finishMutation(epoch)
        }
    }

    private func postPause(minutes: Int, source: String) {
        let epoch = beginMutation()
        Task { [weak self] in
            guard let self else { return }
            await self.send { token in
                try VisionAPIRequestBuilder.pauseRequest(
                    origin: self.origin, token: token, minutes: minutes, source: source
                )
            }
            self.finishMutation(epoch)
        }
    }

    private func postResume(source: String) {
        let epoch = beginMutation()
        Task { [weak self] in
            guard let self else { return }
            await self.send { token in
                try VisionAPIRequestBuilder.resumeRequest(origin: self.origin, token: token, source: source)
            }
            self.finishMutation(epoch)
        }
    }

    private func postCalibrate(_ mode: VisionActiveMode?, source: String) {
        let epoch = beginMutation()
        Task { [weak self] in
            guard let self else { return }
            await self.send { token in
                try VisionAPIRequestBuilder.calibrateRequest(
                    origin: self.origin, token: token, mode: mode, source: source
                )
            }
            self.finishMutation(epoch)
        }
    }

    private func beginMutation() -> UInt64 {
        mutationEpoch += 1
        return mutationEpoch
    }

    private func finishMutation(_ epoch: UInt64) {
        if mutationEpoch == epoch { publishedEpoch = epoch }
    }

    private func send(_ make: (String) throws -> URLRequest) async {
        guard let token = VoiceBridgeToken.load(from: tokenURL) else { return }
        guard let request = try? make(token) else { return }
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            if let action = try? JSONDecoder().decode(VisionActionResponse.self, from: data),
               let command = action.command {
                _ = deduper.accept(command.id)
            }
        } catch {
            return
        }
    }
}
