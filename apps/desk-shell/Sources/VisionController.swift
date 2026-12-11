import AppKit
import AVFoundation
import CoreImage
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import Vision

// Video-only capture. This type never opens an audio device, never adds an audio
// output, and never writes image or video files. `off` stops the session and
// removes inputs so the hardware indicator can turn off.

final class LoopbackNoRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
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
    private let sessionQueue = DispatchQueue(label: "com.mofu-wxg.ai-desk.vision.capture")
    private let inferenceQueue = DispatchQueue(label: "com.mofu-wxg.ai-desk.vision.inference")
    private let session = AVCaptureSession()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let lock = NSLock()
    private var generation: UInt64 = 0
    private var minimumInterval: TimeInterval = .greatestFiniteMagnitude
    private var detailedAnalysis = false
    private var runHandPose = false
    private var previewEnabled = false
    private var rotate180 = false
    private var lastPreviewEmit = Date.distantPast
    private let previewCIContext = CIContext(options: [.useSoftwareRenderer: false])
    private var lastBodyPoseAt = Date.distantPast
    private var lastEmit = Date.distantPast
    private var acceptingFrames = false
    private var startPending = false
    private var currentID: String?
    private var currentPreset: VisionCapturePreset?
    private var outputInstalled = false
    private var observersInstalled = false

    var onFrame: (@Sendable (UInt64, VisionFrameObservation) -> Void)?
    var onPreviewFrame: (@Sendable (UInt64, Data) -> Void)?
    var onRunning: (@Sendable (UInt64, Bool) -> Void)?
    var onFailed: (@Sendable (UInt64, String) -> Void)?
    var onInterrupted: (@Sendable (UInt64) -> Void)?
    var onInterruptionEnded: (@Sendable (UInt64) -> Void)?
    var onDisconnected: (@Sendable (UInt64) -> Void)?
    var onDeviceConnected: (@Sendable () -> Void)?

    override init() {
        super.init()
        installObserversIfNeeded()
    }

    func setInterval(
        _ interval: TimeInterval?,
        runHandPose: Bool = false,
        previewEnabled: Bool = false,
        rotate180: Bool = false,
        trackSeat: Bool = false
    ) {
        lock.lock()
        let previous = minimumInterval
        if let interval {
            minimumInterval = interval
            detailedAnalysis = trackSeat || interval < VisionSampling.awayInterval
            if interval + 0.000_001 < previous {
                lastEmit = .distantPast
            }
        } else {
            minimumInterval = .greatestFiniteMagnitude
            detailedAnalysis = false
            lastBodyPoseAt = .distantPast
        }
        self.runHandPose = interval != nil && runHandPose
        self.previewEnabled = previewEnabled
        self.rotate180 = rotate180
        if !previewEnabled {
            lastPreviewEmit = .distantPast
        }
        lock.unlock()
    }

    @discardableResult
    func start(
        uniqueID: String,
        preset: VisionCapturePreset,
        interval: TimeInterval?,
        runHandPose: Bool = false,
        previewEnabled: Bool = false,
        rotate180: Bool = false,
        trackSeat: Bool = false
    ) -> UInt64 {
        setInterval(interval, runHandPose: runHandPose, previewEnabled: previewEnabled,
                    rotate180: rotate180, trackSeat: trackSeat)
        lock.lock()
        let sameCamera = currentID == uniqueID && currentPreset == preset && acceptingFrames
        let current = generation
        if sameCamera, session.isRunning {
            lock.unlock()
            return current
        }
        startPending = true
        generation += 1
        let token = generation
        lock.unlock()
        sessionQueue.async {
            self.installObserversIfNeeded()
            guard self.isCurrent(token) else {
                self.clearStartPendingIfCurrent(token)
                return
            }
            self.lock.lock()
            let stillSame = self.currentID == uniqueID && self.currentPreset == preset && self.acceptingFrames
            self.lock.unlock()
            if stillSame, self.session.isRunning {
                self.clearStartPendingIfCurrent(token)
                return
            }
            self.configure(uniqueID: uniqueID, preset: preset, token: token)
        }
        return token
    }

    @discardableResult
    func stopAndRemoveInputs() -> UInt64 {
        stopAndRemoveInputs(completion: nil)
    }

    @discardableResult
    func stopAndRemoveInputsAndWait() -> UInt64 {
        let semaphore = DispatchSemaphore(value: 0)
        let token = stopAndRemoveInputs {
            semaphore.signal()
        }
        _ = semaphore.wait(timeout: .now() + VisionShutdown.stopWaitSeconds)
        return token
    }

    func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        lock.lock()
        let token = generation
        let interval = minimumInterval
        let detailed = detailedAnalysis
        let accepting = acceptingFrames
        let now = Date()
        let elapsed = now.timeIntervalSince(lastEmit)
        let due = accepting && elapsed >= interval
        if due { lastEmit = now }
        let previewDue = accepting && previewEnabled && now.timeIntervalSince(lastPreviewEmit) >= 0.25
        if previewDue { lastPreviewEmit = now }
        let rotated = rotate180
        let handPose = runHandPose
        var bodyPose = true
        if due && handPose {
            bodyPose = now.timeIntervalSince(lastBodyPoseAt) >= 0.5
            if bodyPose { lastBodyPoseAt = now }
        }
        lock.unlock()
        guard due || previewDue else { return }
        guard VisionCaptureRace.shouldAcceptFrame(token: token, generation: currentGeneration()) else { return }
        if previewDue, let jpeg = VisionFrameAnalyzer.previewJpeg(
            from: sampleBuffer,
            context: previewCIContext,
            rotate180: rotated
        ) {
            if VisionCaptureRace.shouldAcceptFrame(token: token, generation: currentGeneration()) {
                onPreviewFrame?(token, jpeg)
            }
        }
        guard due else { return }
        guard let observation = VisionFrameAnalyzer.observation(
            from: sampleBuffer,
            detailed: detailed,
            runHandPose: handPose,
            runBodyPose: bodyPose,
            rotate180: rotated
        ) else { return }
        guard VisionCaptureRace.shouldAcceptFrame(token: token, generation: currentGeneration()) else { return }
        onFrame?(token, observation)
    }

    @discardableResult
    private func stopAndRemoveInputs(completion: (@Sendable () -> Void)?) -> UInt64 {
        setInterval(nil)
        lock.lock()
        let hadLogicalSession = acceptingFrames || startPending || currentID != nil || currentPreset != nil
        let current = generation
        if !hadLogicalSession && !session.isRunning && session.inputs.isEmpty {
            lock.unlock()
            completion?()
            return current
        }
        acceptingFrames = false
        startPending = false
        currentID = nil
        currentPreset = nil
        generation += 1
        let token = generation
        lock.unlock()
        sessionQueue.async {
            let sessionRunning = self.session.isRunning
            let hadInputs = !self.session.inputs.isEmpty
            let wasRunning = sessionRunning || hadInputs || hadLogicalSession
            if sessionRunning || hadInputs {
                self.removeHardware()
            }
            guard VisionCaptureTeardown.shouldEmitStopped(wasRunning: wasRunning), self.isCurrent(token) else {
                completion?()
                return
            }
            self.onRunning?(token, false)
            completion?()
        }
        return token
    }

    private func clearStartPendingIfCurrent(_ token: UInt64) {
        lock.lock()
        if generation == token {
            startPending = false
        }
        lock.unlock()
    }

    private func bumpGeneration() -> UInt64 {
        lock.lock()
        generation += 1
        let token = generation
        lock.unlock()
        return token
    }

    private func isCurrent(_ token: UInt64) -> Bool {
        lock.lock()
        let current = generation
        lock.unlock()
        return VisionCaptureRace.shouldRunStart(token: token, generation: current)
    }

    private func configure(uniqueID: String, preset: VisionCapturePreset, token: UInt64) {
        defer { clearStartPendingIfCurrent(token) }
        guard isCurrent(token) else { return }
        lock.lock()
        acceptingFrames = false
        lock.unlock()
        guard let device = AVCaptureDevice(uniqueID: uniqueID), device.hasMediaType(.video) else {
            onFailed?(token, "device_missing")
            return
        }
        guard let input = try? AVCaptureDeviceInput(device: device) else {
            onFailed?(token, "摄像头打开失败")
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
            guard isCurrent(token) else { return }
            onFailed?(token, "摄像头打开失败")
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
                guard isCurrent(token) else { return }
                onFailed?(token, "摄像头打开失败")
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
            guard isCurrent(token) else { return }
            onFailed?(token, "摄像头打开失败")
            return
        }
        session.commitConfiguration()
        guard isCurrent(token) else {
            removeHardware()
            return
        }
        if !session.isRunning {
            guard VisionCaptureRace.shouldRunStart(token: token, generation: currentGeneration()) else {
                removeHardware()
                return
            }
            session.startRunning()
        }
        lock.lock()
        let stillCurrent = VisionCaptureRace.shouldRunStart(token: token, generation: generation) && session.isRunning
        if stillCurrent {
            currentID = uniqueID
            currentPreset = preset
            acceptingFrames = true
        }
        lock.unlock()
        guard stillCurrent else {
            removeHardware()
            return
        }
        onRunning?(token, true)
    }

    private func currentGeneration() -> UInt64 {
        lock.lock()
        let current = generation
        lock.unlock()
        return current
    }

    private func removeHardware() {
        lock.lock()
        acceptingFrames = false
        currentID = nil
        currentPreset = nil
        lock.unlock()
        if session.isRunning {
            session.stopRunning()
        }
        session.beginConfiguration()
        for input in session.inputs {
            session.removeInput(input)
        }
        removeAudioConnections()
        session.commitConfiguration()
    }

    private func installVideoOutputIfNeeded() {
        guard !outputInstalled else { return }
        videoOutput.alwaysDiscardsLateVideoFrames = true
        videoOutput.videoSettings = [
            kCVPixelBufferPixelFormatTypeKey as String: Int(kCVPixelFormatType_32BGRA),
        ]
        videoOutput.setSampleBufferDelegate(self, queue: inferenceQueue)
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

    private func installObserversIfNeeded() {
        guard !observersInstalled else { return }
        observersInstalled = true
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(sessionWasInterrupted), name: .AVCaptureSessionWasInterrupted, object: session)
        center.addObserver(self, selector: #selector(sessionInterruptionEnded), name: .AVCaptureSessionInterruptionEnded, object: session)
        center.addObserver(self, selector: #selector(sessionRuntimeError), name: .AVCaptureSessionRuntimeError, object: session)
        center.addObserver(self, selector: #selector(deviceDisconnected), name: AVCaptureDevice.wasDisconnectedNotification, object: nil)
        center.addObserver(self, selector: #selector(deviceConnected), name: AVCaptureDevice.wasConnectedNotification, object: nil)
    }

    @objc private func sessionWasInterrupted() {
        onInterrupted?(currentGeneration())
    }

    @objc private func sessionInterruptionEnded() {
        onInterruptionEnded?(currentGeneration())
    }

    @objc private func sessionRuntimeError(_ notification: Notification) {
        let message = (notification.userInfo?[AVCaptureSessionErrorKey] as? NSError)?.localizedDescription ?? "摄像头打开失败"
        onFailed?(currentGeneration(), message)
    }

    @objc private func deviceDisconnected(_ notification: Notification) {
        guard let device = notification.object as? AVCaptureDevice else { return }
        lock.lock()
        let current = currentID
        let token = generation
        lock.unlock()
        guard let current, device.uniqueID == current else { return }
        onDisconnected?(token)
    }

    @objc private func deviceConnected() {
        onDeviceConnected?()
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }
}

private enum VisionFrameAnalyzer {
    static let maximumPadJpegBytes = 163_840

    static func observation(
        from sampleBuffer: CMSampleBuffer,
        detailed: Bool,
        runHandPose: Bool = false,
        runBodyPose: Bool = true,
        rotate180: Bool = false
    ) -> VisionFrameObservation? {
        guard let pixel = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return VisionFrameAnalysis.failed(at: Date())
        }
        guard let luma = lumaStatistics(pixel) else {
            return VisionFrameAnalysis.failed(at: Date())
        }
        return analyze(luma: luma, pixelWidth: CVPixelBufferGetWidth(pixel), pixelHeight: CVPixelBufferGetHeight(pixel),
                       detailed: detailed, runHandPose: runHandPose, runBodyPose: runBodyPose, rotate180: rotate180) {
            VNImageRequestHandler(cmSampleBuffer: sampleBuffer, orientation: $0, options: [:])
        }
    }

    static func observation(
        fromJpegData data: Data, detailed: Bool, runHandPose: Bool, runBodyPose: Bool, rotate180: Bool
    ) -> VisionFrameObservation? {
        guard data.count <= maximumPadJpegBytes,
              let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetType(source) == "public.jpeg" as CFString,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...8192).contains(width),
              let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...8192).contains(height) else { return nil }
        let image: CGImage?
        if max(width, height) > 2048 {
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true,
                                           kCGImageSourceThumbnailMaxPixelSize: 2048]
            image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
        } else {
            image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        }
        guard let image, let luma = lumaStatistics(image) else { return nil }
        return analyze(luma: luma, pixelWidth: width, pixelHeight: height,
                       detailed: detailed, runHandPose: runHandPose, runBodyPose: runBodyPose, rotate180: rotate180) {
            VNImageRequestHandler(cgImage: image, orientation: $0, options: [:])
        }
    }

    private static func analyze(
        luma: (mean: Double, stdDev: Double), pixelWidth: Int, pixelHeight: Int, detailed: Bool,
        runHandPose: Bool, runBodyPose: Bool, rotate180: Bool,
        makeHandler: (CGImagePropertyOrientation) -> VNImageRequestHandler
    ) -> VisionFrameObservation {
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
        let plan = VisionFramePlan.resolve(detailed: detailed, runHandPose: runHandPose, runBodyPose: runBodyPose)
        let personRequest = VNDetectHumanRectanglesRequest()
        var requests: [VNRequest] = []
        if plan.person { requests.append(personRequest) }
        let poseRequest = plan.body ? VNDetectHumanBodyPoseRequest() : nil
        let faceRequest = plan.face ? VNDetectFaceRectanglesRequest() : nil
        if let poseRequest { requests.append(poseRequest) }
        if let faceRequest { requests.append(faceRequest) }
        // The hand request exists only while gestures or sign recording asked for it.
        let handRequest: VNDetectHumanHandPoseRequest? = {
            guard plan.hand else { return nil }
            let request = VNDetectHumanHandPoseRequest()
            request.maximumHandCount = 1
            return request
        }()
        if let handRequest { requests.append(handRequest) }
        let orientation = CGImagePropertyOrientation(
            rawValue: VisionFrameOrientation.resolve(rotate180: rotate180).rawValue
        ) ?? .up
        let handler = makeHandler(orientation)
        do {
            try handler.perform(requests)
        } catch {
            return VisionFrameAnalysis.failed(at: at)
        }
        let frameAspectRatio = pixelHeight > 0 ? Double(pixelWidth) / Double(pixelHeight) : 1.0
        let poseInputs = (poseRequest?.results ?? []).map { pose in
            VisionPoseMetricsInput(
                nose: joint(.nose, pose),
                leftEye: joint(.leftEye, pose),
                rightEye: joint(.rightEye, pose),
                leftEar: joint(.leftEar, pose),
                rightEar: joint(.rightEar, pose),
                neck: joint(.neck, pose),
                leftShoulder: joint(.leftShoulder, pose),
                rightShoulder: joint(.rightShoulder, pose),
                faceWidth: faceRequest?.results?.first.map { Double($0.boundingBox.width) },
                frameAspectRatio: frameAspectRatio
            )
        }
        let poses = poseInputs.map { input in (input, VisionPoseMetrics.sample(from: input)) }
        let postures = poses.compactMap { $0.1 }
        let partialPoses = poses.compactMap { input, full in
            full == nil ? VisionPoseMetrics.partialSample(from: input) : nil
        }
        let posture = postures.first
        let personDetected = !(personRequest.results?.isEmpty ?? true) || posture != nil || !partialPoses.isEmpty
        let missingKeypoints = posture == nil
            ? VisionPoseMetrics.missingKeypoints(from: poseInputs.first, personDetected: personDetected)
            : []
        return VisionFrameObservation(
            at: at,
            lumaMean: luma.mean,
            lumaStdDev: luma.stdDev,
            personDetected: personDetected,
            posture: posture,
            hand: VisionHandPoseReader.sample(from: handRequest?.results?.first),
            bodyPoseEvaluated: plan.body || !runHandPose,
            missingKeypoints: missingKeypoints,
            regions: (personRequest.results ?? []).map {
                let rect = $0.boundingBox
                return VisionPersonRegion(minX: rect.minX, maxX: rect.maxX, minY: rect.minY, maxY: rect.maxY)
            },
            otherPostures: Array(postures.dropFirst()),
            partialPoses: partialPoses,
            cameraRotate180: rotate180
        )
    }

    /// Encodes a downscaled in-memory JPEG (max 640px wide, zero disk I/O) only while opt-in calibration preview is active.
    static func previewJpeg(
        from sampleBuffer: CMSampleBuffer,
        context: CIContext,
        rotate180: Bool = false
    ) -> Data? {
        guard let pixel = CMSampleBufferGetImageBuffer(sampleBuffer) else { return nil }
        let width = CVPixelBufferGetWidth(pixel)
        let height = CVPixelBufferGetHeight(pixel)
        guard width > 0, height > 0 else { return nil }
        let raw = CIImage(cvPixelBuffer: pixel)
        let source: CIImage
        if rotate180 {
            let orientation = CGImagePropertyOrientation(
                rawValue: VisionFrameOrientation.resolve(rotate180: true).rawValue
            ) ?? .down
            source = raw.oriented(orientation)
        } else {
            source = raw
        }
        let maxWidth: CGFloat = 640
        let scale = min(1.0, maxWidth / CGFloat(width))
        let scaled = scale < 1.0
            ? source.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            : source
        guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        let rep = NSBitmapImageRep(cgImage: cgImage)
        guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.60]),
              data.count <= 163_840 else {
            return nil
        }
        return data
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
        guard CVPixelBufferLockBaseAddress(buffer, .readOnly) == kCVReturnSuccess else { return nil }
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(buffer) else { return nil }
        let width = CVPixelBufferGetWidth(buffer)
        let height = CVPixelBufferGetHeight(buffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(buffer)
        return lumaStatistics(base: base, width: width, height: height, bytesPerRow: bytesPerRow, step: 8)
    }

    private static func lumaStatistics(_ image: CGImage) -> (mean: Double, stdDev: Double)? {
        let width = min(160, image.width)
        let height = min(160, image.height)
        let layout = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
        guard let bitmap = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                     space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: layout) else { return nil }
        bitmap.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let base = bitmap.data else { return nil }
        return lumaStatistics(base: base, width: width, height: height, bytesPerRow: bitmap.bytesPerRow, step: 2)
    }

    private static func lumaStatistics(
        base: UnsafeRawPointer, width: Int, height: Int, bytesPerRow: Int, step: Int
    ) -> (mean: Double, stdDev: Double)? {
        guard width > 0, height > 0, bytesPerRow >= width * 4 else { return nil }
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

private enum VisionHandPoseReader {
    static func sample(from observation: VNHumanHandPoseObservation?) -> VisionHandSample? {
        guard let observation else { return nil }
        let names: [VNHumanHandPoseObservation.JointName] = [
            .wrist,
            .thumbCMC, .thumbMP, .thumbIP, .thumbTip,
            .indexMCP, .indexPIP, .indexDIP, .indexTip,
            .middleMCP, .middlePIP, .middleDIP, .middleTip,
            .ringMCP, .ringPIP, .ringDIP, .ringTip,
            .littleMCP, .littlePIP, .littleDIP, .littleTip,
        ]
        var points: [VisionHandLandmark] = []
        points.reserveCapacity(names.count)
        for name in names {
            guard let point = try? observation.recognizedPoint(name) else { return nil }
            points.append(VisionHandLandmark(
                x: Double(point.location.x),
                y: Double(point.location.y),
                confidence: Double(point.confidence)
            ))
        }
        return VisionHandSample(points: points)
    }
}

@MainActor
final class VisionController {
    private let origin: LoopbackOrigin
    private let tokenURL: URL
    private let session: URLSession
    private let sessionDelegate = LoopbackNoRedirectDelegate()
    private let capture = VisionCaptureSession()
    private let inferenceQueue = DispatchQueue(label: "com.mofu-wxg.ai-desk.vision.pad-inference")
    private var engine = VisionEngine(settings: .current)
    private let gate = VisionControlGate()
    private var nativePadSource: VisionSensorSource?
    private var padInferenceInFlight = false
    private var lastPadBodyPoseAt = Date.distantPast
    private var padCalibrationPrompt: VisionCalibrationProgress?
    private var previewUploadInFlight = false
    private var sleepHeld = false
    private var isShutDown = false
    private var lastMute: Bool?
    private var syncingCapture = false
    private var pollTask: Task<Void, Never>?
    private var clockTask: Task<Void, Never>?
    private var permissionTask: Task<Void, Never>?
    private var streamTask: Task<Void, Never>?
    private var mutationChain: Task<Void, Never>?
    private var pendingReport = false
    private var reportQueued = false
    private var lastReportAt = Date.distantPast
    private var webSocket: URLSessionWebSocketTask?
    private var streamGeneration: UInt64 = 0
    private var currentCaptureGeneration: UInt64 = 0
    private var lastDeviceReconcile = Date.distantPast

    var onStateChanged: (() -> Void)?
    var onVoicePrompt: ((String) -> Void)?
    var onReminder: ((String, @escaping (Bool) -> Void) -> Bool)?
    var onPadSpeech: ((String, String, String) -> Void)?
    var onWorkVoiceMuteChanged: ((Bool) -> Void)?
    var onGestureEffect: ((VisionGestureSideEffect) -> Void)?
    var shouldHoldVoiceCalibration: (() -> Bool)?

    var mode: VisionMode { engine.mode }
    var runtimeState: VisionRuntimeState { engine.runtimeState }
    var isPaused: Bool { engine.isPaused }
    var gesturesEnabled: Bool { engine.settings.gesturesEnabled }
    var usesPadSensor: Bool { engine.activeSensorSource == .pad }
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
        capture.onFrame = { [weak self] generation, frame in
            self?.deliverCapture(generation: generation) { controller in
                controller.ingest(frame)
            }
        }
        capture.onPreviewFrame = { [weak self] generation, jpegData in
            self?.deliverCapture(generation: generation) { controller in
                controller.uploadPreviewFrame(jpegData)
            }
        }
        capture.onRunning = { [weak self] generation, running in
            self?.deliverCapture(generation: generation) { controller in
                if running {
                    controller.engine.noteCaptureRunning(true)
                    controller.publish(forceReport: true)
                } else {
                    let before = controller.engine.runtimeState
                    controller.engine.noteCaptureStopped(at: Date())
                    guard controller.engine.runtimeState != before else { return }
                    controller.publish(forceReport: true)
                }
            }
        }
        capture.onFailed = { [weak self] generation, message in
            self?.deliverCapture(generation: generation) { controller in
                guard controller.engine.mode != .off else { return }
                if message == "device_missing" {
                    controller.noteDeviceMissingNow()
                } else {
                    controller.engine.noteCaptureFailed(message)
                }
                controller.publish(forceReport: true)
            }
        }
        capture.onInterrupted = { [weak self] generation in
            self?.deliverCapture(generation: generation) { controller in
                guard controller.engine.mode != .off else { return }
                controller.engine.noteSessionInterrupted(at: Date())
                controller.publish(forceReport: true)
            }
        }
        capture.onInterruptionEnded = { [weak self] generation in
            self?.deliverCapture(generation: generation) { controller in
                guard controller.engine.mode != .off else { return }
                controller.refreshPermission()
                controller.engine.noteSessionInterruptionEnded(at: Date())
                controller.publish(forceReport: true)
            }
        }
        capture.onDisconnected = { [weak self] generation in
            self?.deliverCapture(generation: generation) { controller in
                guard controller.engine.mode != .off else { return }
                controller.noteDeviceMissingNow()
                controller.publish(forceReport: true)
            }
        }
        capture.onDeviceConnected = { [weak self] in
            DispatchQueue.main.async { [weak self] in
                Task { @MainActor [weak self] in
                    guard let self, !self.isShutDown, self.engine.mode != .off else { return }
                    self.syncCapture(deviceConnected: true)
                }
            }
        }
        refreshPermission()
        publish(forceReport: false)
        startClock()
        startPolling()
        startStream()
    }

    func shutdown() {
        shutdownAndWait()
    }

    /// Blocks the caller until capture inputs are removed, or until the 450ms stop budget expires.
    func shutdownAndWait() {
        guard !isShutDown else { return }
        isShutDown = true
        pollTask?.cancel()
        clockTask?.cancel()
        permissionTask?.cancel()
        streamTask?.cancel()
        mutationChain?.cancel()
        streamGeneration += 1
        webSocket?.cancel(with: .goingAway, reason: nil)
        webSocket = nil
        currentCaptureGeneration = capture.stopAndRemoveInputsAndWait()
        if engine.mode != .off {
            let now = Date()
            _ = gate.begin(.setMode(.off), at: now)
            _ = engine.setMode(.off, at: now)
        }
        session.invalidateAndCancel()
    }

    func prepareForSleep() {
        guard !isShutDown else { return }
        sleepHeld = true
        if usesPadSensor { engine.notePadSuspended(at: Date()) } else { engine.forgetClockGap(at: Date()) }
        currentCaptureGeneration = capture.stopAndRemoveInputs()
    }

    func resumeAfterWake() {
        guard !isShutDown else { return }
        sleepHeld = false
        engine.forgetClockGap(at: Date())
        refreshPermission()
        syncCapture()
    }

    @discardableResult
    func setMode(_ mode: VisionMode, source: String = "shell") -> String {
        refreshPermission()
        let now = Date()
        let previous = engine.mode
        let epoch = gate.begin(.setMode(mode), at: now)
        let speech = engine.setMode(mode, at: now)
        enqueueMutation { [weak self] in
            guard let self else { return }
            if previous != mode {
                await self.flushStashedReport(for: previous)
            }
            let ok = await self.send { token in
                try VisionAPIRequestBuilder.modeRequest(
                    origin: self.origin, token: token, mode: mode, source: source
                )
            }
            self.gate.complete(epoch: epoch, kind: .setMode(mode), succeeded: ok)
            if ok { await self.sendReport() }
        }
        publish(forceReport: false)
        return speech
    }

    @discardableResult
    func pause(minutes: Int, source: String = "shell") -> String {
        refreshPermission()
        let now = Date()
        let epoch = gate.begin(.pause(minutes: minutes), at: now)
        let speech = engine.pause(minutes: minutes, at: now)
        let posted = min(60, max(1, minutes))
        enqueueMutation { [weak self] in
            guard let self else { return }
            let ok = await self.send { token in
                try VisionAPIRequestBuilder.pauseRequest(
                    origin: self.origin, token: token, minutes: posted, source: source
                )
            }
            self.gate.complete(epoch: epoch, kind: .pause(minutes: posted), succeeded: ok)
        }
        publish(forceReport: true)
        return speech
    }

    @discardableResult
    func resume(source: String = "shell") -> String {
        refreshPermission()
        let now = Date()
        let epoch = gate.begin(.resume, at: now)
        let speech = engine.resume(at: now)
        enqueueMutation { [weak self] in
            guard let self else { return }
            let ok = await self.send { token in
                try VisionAPIRequestBuilder.resumeRequest(origin: self.origin, token: token, source: source)
            }
            self.gate.complete(epoch: epoch, kind: .resume, succeeded: ok)
        }
        publish(forceReport: true)
        return speech
    }

    @discardableResult
    func beginCalibration(target: VisionActiveMode?, source: String = "shell") -> String {
        guard let target = target ?? engine.activeMode else {
            let message = "请先打开电脑模式或写作业模式。"
            if usesPadSensor {
                speak(message, kind: .calibration)
                return ""
            }
            return message
        }
        let sensor = engine.activeSensorSource
        let padLeaseId = engine.activePadLeaseId
        guard sensor == .local || padLeaseId != nil else { return "" }
        refreshPermission()
        let now = Date()
        let calibrationId = UUID().uuidString
        let epoch = gate.begin(.calibrate(target), at: now)
        enqueueMutation { [weak self] in
            guard let self else { return }
            guard self.gate.epoch == epoch, self.engine.activeSensorSource == sensor,
                  self.engine.activePadLeaseId == padLeaseId else {
                self.gate.complete(epoch: epoch, kind: .calibrate(target), succeeded: false)
                return
            }
            var reply: VisionActionResponse?
            let delivery = await self.deliver(onAction: { reply = $0 }) { token in
                try VisionAPIRequestBuilder.calibrateRequest(
                    origin: self.origin, token: token, mode: target, source: source, calibrationId: calibrationId
                )
            }
            let ok = delivery == .accepted && reply?.ok == true
            self.gate.complete(epoch: epoch, kind: .calibrate(target), succeeded: ok)
            guard self.gate.epoch == epoch, self.engine.activeSensorSource == sensor,
                  self.engine.activePadLeaseId == padLeaseId else { return }
            if ok, let snapshot = reply?.snapshot {
                if self.applySnapshot(snapshot, requestedAt: epoch, at: Date()) {
                    self.publish(forceReport: true)
                }
            } else {
                self.speak("暂时无法开始校准，请再试一次。", kind: .calibration)
            }
        }
        return sensor == .pad ? "" : VisionSpeech.confirmation(for: .calibrate(target), engine: engine)
    }

    @discardableResult
    func setGesturesEnabled(_ enabled: Bool) -> String {
        let result = engine.setGesturesEnabled(enabled)
        guard result.changed else { return result.speech }
        enqueueMutation { [weak self] in
            guard let self else { return }
            _ = await self.send { token in
                try VisionAPIRequestBuilder.settingsRequest(
                    origin: self.origin,
                    token: token,
                    gesturesEnabled: enabled
                )
            }
        }
        publish(forceReport: false)
        return result.speech
    }

    @discardableResult
    func toggleGestures() -> String {
        setGesturesEnabled(!engine.settings.gesturesEnabled)
    }

    func prepareOfflineCalibration(target: VisionActiveMode?) -> (speech: String, resolvedTarget: VisionActiveMode?, gateEpoch: UInt64) {
        guard let resolved = target ?? engine.activeMode else {
            return ("请先打开电脑模式或写作业模式。", nil, gate.epoch)
        }
        return (VisionSpeech.confirmation(for: .calibrate(resolved), engine: engine), resolved, gate.epoch)
    }

    func beginDeferredCalibration(target: VisionActiveMode, preparedEpoch: UInt64, source: String = "voice") {
        // Abort if any vision control action (turn off, mode switch, pause, newer calibration) intervened during speech.
        guard !isShutDown, gate.epoch == preparedEpoch, !gate.localOffGuard else { return }
        _ = beginCalibration(target: target, source: source)
    }

    func notifyVoiceSpeechFinished() {
        guard !isShutDown else { return }
        if engine.releaseCalibrationHold(at: Date()) {
            publish(forceReport: true)
        }
    }

    func apply(_ incoming: VisionCommandEvent) {
        guard !isShutDown else { return }
        var command = incoming
        if let nativePadSource, command.settings != nil {
            command.settings?.activeSensorSource = nativePadSource
        }
        refreshPermission()
        let now = Date()
        let holdUntil: Date? = (!usesPadSensor && command.action == .calibrate && shouldHoldVoiceCalibration?() == true)
            ? now.addingTimeInterval(6.0)
            : nil
        let changed = gate.apply(command: command, holdSamplingUntil: holdUntil, to: &engine, at: now)
        if changed {
            if command.action == .testVoice {
                speak("坐姿语音提醒测试正常，如果姿势偏移，我会这样提醒你。", kind: .posture)
            }
            publish(forceReport: command.action != .testVoice)
        }
    }

    @discardableResult
    func applyOffline(_ action: VisionOfflineAction) -> String {
        switch action {
        case .setMode(let mode):
            return setMode(mode, source: "voice")
        case .pause(let minutes):
            return pause(minutes: minutes, source: "voice")
        case .resume:
            return resume(source: "voice")
        case .calibrate(let target):
            return beginCalibration(target: target, source: "voice")
        case .queryStatus:
            return engine.statusSpeech()
        case .setGestures(let enabled):
            return setGesturesEnabled(enabled)
        case .startBreak:
            let speech = engine.startStudyBreak()
            publish(forceReport: true)
            return speech
        }
    }

    func applyPadLeaseState(_ lease: PadLeaseSnapshot?, activeSensorSource: VisionSensorSource) {
        guard !isShutDown else { return }
        nativePadSource = activeSensorSource
        let sourceChanged = engine.activeSensorSource != activeSensorSource
        let previousLease = engine.padLease
        let now = Date()
        if sourceChanged {
            var settings = engine.settings
            settings.activeSensorSource = activeSensorSource
            engine.replaceSettings(settings, at: now)
        }
        engine.notePadLease(lease, at: now)
        if sourceChanged || previousLease?.status != lease?.status || previousLease?.leaseId != lease?.leaseId
            || previousLease?.deviceLabel != lease?.deviceLabel {
            lastPadBodyPoseAt = .distantPast
            publish(forceReport: true)
        }
    }

    func padBridgeDisconnected() {
        nativePadSource = nil
        guard !isShutDown, usesPadSensor, engine.padLease != nil else { return }
        engine.notePadLease(nil, at: Date())
        publish(forceReport: true)
    }

    func ingestPadJpegFrame(_ frame: PadVisionFrame) {
        let arrival = Date()
        guard !isShutDown, !sleepHeld, !padInferenceInFlight, !engine.isPaused,
              nativePadSource == .pad, engine.activePadLeaseId == frame.leaseId,
              let interval = engine.samplingInterval, frame.jpeg.count <= VisionFrameAnalyzer.maximumPadJpegBytes else { return }
        if let capturedAt = VisionTime.date(from: frame.capturedAt),
           arrival.timeIntervalSince(capturedAt) >= VisionSampling.staleFloor { return }
        let epoch = engine.captureEpoch
        let runHandPose = engine.shouldRunHandPose
        let runBodyPose = !runHandPose || arrival.timeIntervalSince(lastPadBodyPoseAt) >= 0.5
        if runBodyPose { lastPadBodyPoseAt = arrival }
        let detailed = interval <= VisionSampling.presentInterval || engine.usesReminderLevels
        let rotate180 = engine.settings.padCameraRotate180 ?? false
        padInferenceInFlight = true
        inferenceQueue.async { [weak self, jpeg = frame.jpeg, leaseId = frame.leaseId] in
            var result = VisionFrameAnalyzer.observation(fromJpegData: jpeg, detailed: detailed, runHandPose: runHandPose,
                                                         runBodyPose: runBodyPose, rotate180: rotate180)
            // Measure observed time at native ingress, before inference.
            result?.at = arrival
            Task { @MainActor [weak self, result] in
                guard let self else { return }
                self.padInferenceInFlight = false
                guard !self.sleepHeld, self.engine.captureEpoch == epoch, self.engine.activePadLeaseId == leaseId,
                      Date().timeIntervalSince(arrival) < VisionSampling.staleFloor, let result else { return }
                self.ingest(result, source: .pad)
            }
        }
    }

    private func ingest(_ frame: VisionFrameObservation, source: VisionSensorSource = .local) {
        let rotate180 = source == .pad ? (engine.settings.padCameraRotate180 ?? false) : engine.settings.cameraRotate180
        guard !isShutDown,
              engine.activeSensorSource == source,
              frame.cameraRotate180 == nil || frame.cameraRotate180 == rotate180 else { return }
        let intervalBefore = engine.samplingInterval
        let runtimeBefore = engine.runtimeState
        let effect = engine.ingest(frame, monotonicAt: ProcessInfo.processInfo.systemUptime)
        handleEngineEffect(effect)
        if effect.changed || engine.samplingInterval != intervalBefore || engine.runtimeState != runtimeBefore {
            publish(forceReport: effect.changed || engine.runtimeState != runtimeBefore)
        }
    }

    private func handleEngineEffect(_ effect: VisionEngineEffect) {
        if let prompt = effect.voicePrompt {
            speak(prompt, kind: effect.speechKind)
        }
        if effect.gesture?.kind != .okSign && effect.gesture?.kind != .openPalm { deliverReminderIfReady() }
        guard let side = effect.gestureSideEffect else { return }
        switch side {
        case .syncPause(let minutes):
            let posted = min(60, max(1, minutes))
            let epoch = gate.begin(.pause(minutes: posted))
            enqueueMutation { [weak self] in
                guard let self else { return }
                let ok = await self.send { token in
                    try VisionAPIRequestBuilder.pauseRequest(
                        origin: self.origin,
                        token: token,
                        minutes: posted,
                        source: "gesture"
                    )
                }
                self.gate.complete(epoch: epoch, kind: .pause(minutes: posted), succeeded: ok)
            }
        case .speak(let text) where usesPadSensor:
            speak(text, kind: .voicePrompt)
        case .stopAlarmAndSpeech, .toggleVoiceMute, .speak:
            onGestureEffect?(side)
        }
    }

    private func speak(_ text: String, kind: PadSpeechKind) {
        if usesPadSensor {
            if let leaseId = engine.activePadLeaseId { onPadSpeech?(leaseId, kind.rawValue, text) }
        } else {
            onVoicePrompt?(text)
        }
    }

    private func deliverReminderIfReady() {
        let now = ProcessInfo.processInfo.systemUptime
        guard !sleepHeld, let intent = engine.nextReminder(at: now) else { return }
        if usesPadSensor {
            guard let leaseId = engine.activePadLeaseId, let onPadSpeech else { return }
            let kind: PadSpeechKind
            switch intent.kind {
            case .away: kind = .away
            case .study: kind = .studyBreak
            case .posture: kind = .posture
            case .sedentary: kind = .sedentary
            }
            let token = engine.reserveReminder(intent)
            engine.reminderStarted(intent, at: Date())
            onPadSpeech(leaseId, kind.rawValue, intent.message)
            engine.reminderFinished(token, played: true, at: now)
            publish(forceReport: true)
            return
        }
        guard let onReminder else { return }
        let token = engine.reserveReminder(intent)
        let accepted = onReminder(intent.message) { [weak self] played in
            guard let self, !self.isShutDown else { return }
            self.engine.reminderFinished(token, played: played, at: ProcessInfo.processInfo.systemUptime)
            self.publish(forceReport: true)
        }
        guard accepted else {
            engine.cancelReminderReservation(token)
            return
        }
        engine.reminderStarted(intent, at: Date())
        publish(forceReport: true)
    }

    private func publish(forceReport: Bool) {
        syncCapture()
        if let calibration = engine.calibration, usesPadSensor, engine.activePadLeaseId != nil {
            if padCalibrationPrompt?.calibrationId != calibration.calibrationId || padCalibrationPrompt?.mode != calibration.mode {
                padCalibrationPrompt = calibration
                speak(VisionSpeech.confirmation(for: .calibrate(calibration.mode), engine: engine), kind: .calibration)
            }
        } else {
            padCalibrationPrompt = nil
        }
        let mute = engine.mutesWorkVoice
        if mute != lastMute {
            lastMute = mute
            onWorkVoiceMuteChanged?(mute)
        }
        onStateChanged?()
        scheduleReport(force: forceReport)
    }

    private func syncCapture(deviceConnected: Bool = false) {
        guard !syncingCapture else { return }
        syncingCapture = true
        defer { syncingCapture = false }
        if usesPadSensor {
            currentCaptureGeneration = capture.stopAndRemoveInputs()
            return
        }
        refreshPermission()
        let recovering = VisionDeviceRecovery.shouldReconcile(
            mode: engine.mode,
            runtimeState: engine.runtimeState,
            secondsSinceLastAttempt: Date().timeIntervalSince(lastDeviceReconcile),
            deviceConnected: deviceConnected
        )
        if recovering {
            lastDeviceReconcile = Date()
        }
        let plan = engine.capturePlan
        if sleepHeld || !plan.videoInputOnly || plan.audioInputPermitted || (!plan.running && !recovering) {
            currentCaptureGeneration = capture.stopAndRemoveInputs()
            return
        }
        guard engine.permission == .granted else {
            currentCaptureGeneration = capture.stopAndRemoveInputs()
            if engine.permission == .notDetermined, (engine.mode != .off || engine.isPreviewActive) {
                requestPermission()
            }
            return
        }
        let camera = VisionCameraSelector.preferred(VisionDeviceCatalog.candidates())
        guard let camera else {
            if engine.runtimeState != .deviceMissing {
                noteDeviceMissingNow()
            }
            currentCaptureGeneration = capture.stopAndRemoveInputs()
            return
        }
        engine.noteDevice(name: camera.localizedName)
        let interval = engine.samplingInterval
        currentCaptureGeneration = capture.start(
            uniqueID: camera.uniqueID,
            preset: engine.isPreviewActive || engine.usesReminderLevels ? .desk : VisionCapturePreset.resolve(interval: interval),
            interval: interval,
            runHandPose: engine.shouldRunHandPose,
            previewEnabled: engine.isPreviewActive,
            rotate180: engine.settings.cameraRotate180,
            trackSeat: engine.usesReminderLevels
        )
    }

    private func uploadPreviewFrame(_ jpegData: Data) {
        guard !isShutDown, engine.isPreviewActive, !previewUploadInFlight else { return }
        previewUploadInFlight = true
        Task { @MainActor [weak self] in
            defer { self?.previewUploadInFlight = false }
            guard let self, !self.isShutDown, self.engine.isPreviewActive else { return }
            guard let token = VoiceBridgeToken.load(from: self.tokenURL) else { return }
            guard let request = try? VisionAPIRequestBuilder.previewIngestRequest(
                origin: self.origin,
                token: token,
                jpegData: jpegData
            ) else { return }
            do {
                let (_, response) = try await self.session.data(for: request)
                if let http = response as? HTTPURLResponse, http.statusCode == 409 {
                    self.engine.stopPreview()
                    self.syncCapture()
                }
            } catch {
                // Drop transient preview upload failures; next frame will retry cleanly.
            }
        }
    }

    private func noteDeviceMissingNow() {
        lastDeviceReconcile = Date()
        engine.noteDeviceDisconnected(at: Date())
    }

    /// Hop to the main queue, then ignore the callback unless its generation is still current.
    private nonisolated func deliverCapture(generation: UInt64, _ body: @escaping @MainActor (VisionController) -> Void) {
        DispatchQueue.main.async { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, !self.isShutDown else { return }
                guard !self.usesPadSensor else { return }
                guard VisionCaptureRace.shouldAcceptFrame(token: generation, generation: self.currentCaptureGeneration) else { return }
                body(self)
            }
        }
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
                if let epoch = self.gate.beginRetryIfNeeded(mode: self.engine.mode) {
                    let mode = self.engine.mode
                    self.enqueueMutation { [weak self] in
                        guard let self else { return }
                        let ok = await self.send { token in
                            try VisionAPIRequestBuilder.modeRequest(
                                origin: self.origin, token: token, mode: mode, source: "shell"
                            )
                        }
                        self.gate.complete(epoch: epoch, kind: .setMode(mode), succeeded: ok)
                        if ok { await self.sendReport() }
                    }
                }
                self.handleEngineEffect(effect)
                if effect.changed, self.engine.runtimeState == .deviceMissing {
                    self.lastDeviceReconcile = Date()
                }
                if effect.changed {
                    self.publish(forceReport: true)
                } else if VisionDeviceRecovery.shouldReconcile(
                    mode: self.engine.mode,
                    runtimeState: self.engine.runtimeState,
                    secondsSinceLastAttempt: Date().timeIntervalSince(self.lastDeviceReconcile),
                    deviceConnected: false
                ) {
                    self.syncCapture()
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
        guard !isShutDown else { return }
        let requestedAt = gate.epoch
        guard let request = try? VisionAPIRequestBuilder.snapshotRequest(origin: origin) else { return }
        do {
            let (data, response) = try await session.data(for: request)
            guard !isShutDown else { return }
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return }
            let snapshot = try JSONDecoder().decode(VisionSnapshot.self, from: data)
            refreshPermission()
            if applySnapshot(snapshot, requestedAt: requestedAt, at: Date()) { publish(forceReport: true) }
        } catch {
            return
        }
    }

    private func applySnapshot(_ incoming: VisionSnapshot, requestedAt: UInt64, at now: Date) -> Bool {
        var snapshot = incoming
        if let nativePadSource {
            let source = incoming.activeSensorSource ?? incoming.settings.activeSensorSource ?? .local
            if source != nativePadSource || (source == .pad && incoming.padLease?.leaseId != engine.padLease?.leaseId) {
                snapshot.calibration = nil
            }
            snapshot.activeSensorSource = nativePadSource
            snapshot.settings.activeSensorSource = nativePadSource
        }
        // A polled lease cannot make buffered frames admissible after the native socket disconnects.
        snapshot.padLease = nativePadSource == nil ? nil : engine.padLease
        let source = snapshot.activeSensorSource ?? snapshot.settings.activeSensorSource
        let holdUntil = source != .pad && snapshot.calibration?.active == true && shouldHoldVoiceCalibration?() == true
            ? now.addingTimeInterval(6.0) : nil
        return gate.apply(snapshot: snapshot, requestedAt: requestedAt, holdSamplingUntil: holdUntil, to: &engine, at: now)
    }

    private func startStream() {
        streamTask?.cancel()
        streamGeneration += 1
        let generation = streamGeneration
        streamTask = Task { [weak self] in
            await self?.runStream(generation: generation)
        }
    }

    private func runStream(generation: UInt64) async {
        var attempt = 0
        while !Task.isCancelled, !isShutDown, generation == streamGeneration {
            guard let url = VisionAPIRequestBuilder.streamURL(origin: origin) else { return }
            let socket = session.webSocketTask(with: url)
            webSocket = socket
            socket.resume()
            let received = await receiveStream(socket, generation: generation)
            socket.cancel(with: .goingAway, reason: nil)
            if webSocket === socket { webSocket = nil }
            guard !Task.isCancelled, !isShutDown, generation == streamGeneration else { return }
            if received { attempt = 0 }
            let delay = VisionStreamReconnect.delay(afterFailure: attempt)
            attempt += 1
            try? await Task.sleep(for: .seconds(delay))
        }
    }

    private func receiveStream(_ socket: URLSessionWebSocketTask, generation: UInt64) async -> Bool {
        var received = false
        while !Task.isCancelled, !isShutDown, generation == streamGeneration {
            do {
                let message = try await socket.receive()
                received = true
                let data: Data
                switch message {
                case .data(let payload):
                    data = payload
                case .string(let text):
                    data = Data(text.utf8)
                @unknown default:
                    continue
                }
                handleStream(data)
            } catch {
                break
            }
        }
        return received
    }

    private func handleStream(_ data: Data) {
        guard !isShutDown else { return }
        switch VisionStreamDecoder.decode(data) {
        case .command(let command):
            apply(command)
        case .snapshot(let snapshot):
            refreshPermission()
            if applySnapshot(snapshot, requestedAt: gate.epoch, at: Date()) { publish(forceReport: true) }
        case .ignored:
            break
        }
    }

    private func scheduleReport(force: Bool) {
        guard gate.canReport(engineMode: engine.mode) else { return }
        let cadence: TimeInterval = (engine.runtimeState == .active && engine.presence == .present) ? 1.0 : 5.0
        if !force, Date().timeIntervalSince(lastReportAt) < cadence { return }
        lastReportAt = Date()
        pendingReport = true
        guard !reportQueued else { return }
        reportQueued = true
        enqueueMutation { [weak self] in
            guard let self else { return }
            self.reportQueued = false
            while self.pendingReport {
                self.pendingReport = false
                guard !self.isShutDown, self.gate.canReport(engineMode: self.engine.mode) else { return }
                await self.sendReport()
            }
        }
    }

    private func sendReport() async {
        guard gate.canReport(engineMode: engine.mode), !usesPadSensor || engine.activePadLeaseId != nil else { return }
        let payload = engine.peekReport()
        await finishStatePost(payload, rejectStaleReason: true)
    }

    private func flushStashedReport(for mode: VisionMode) async {
        guard gate.serverMode == mode, let payload = engine.stashedReport(for: mode), payload.hasUnsentContent else { return }
        await finishStatePost(payload, rejectStaleReason: true)
    }

    private func finishStatePost(_ payload: VisionStateReportRequest, rejectStaleReason: Bool) async {
        guard (payload.sensorSource ?? .local) == engine.activeSensorSource,
              payload.padLeaseId == engine.activePadLeaseId else { return }
        var saved: VisionCalibrationStore?
        switch await deliver(rejectStaleReason: rejectStaleReason, onAction: {
            saved = payload.sensorSource == .pad ? $0.snapshot?.padCalibrations : $0.snapshot?.calibrations
        }, { token in
            try VisionAPIRequestBuilder.stateRequest(origin: self.origin, token: token, payload: payload)
        }) {
        case .accepted:
            if let prompt = engine.confirmCalibrationPersistence(payload, saved: saved) { speak(prompt, kind: .calibration) }
            engine.acknowledge(payload)
        case .permanentRejection:
            if let prompt = engine.confirmCalibrationPersistence(payload, saved: nil) { speak(prompt, kind: .calibration) }
            engine.dropRejectedOneShot(payload)
        case .retryable:
            break
        }
    }

    private func enqueueMutation(_ work: @escaping @MainActor () async -> Void) {
        let previous = mutationChain
        mutationChain = Task { @MainActor [weak self] in
            if let previous { _ = await previous.result }
            guard let self, !self.isShutDown else { return }
            await work()
        }
    }

    private func send(rejectStaleReason: Bool = false, _ make: (String) throws -> URLRequest) async -> Bool {
        await deliver(rejectStaleReason: rejectStaleReason, make) == .accepted
    }

    private func deliver(
        rejectStaleReason: Bool = false,
        onAction: (VisionActionResponse) -> Void = { _ in },
        _ make: (String) throws -> URLRequest
    ) async -> VisionStateDelivery {
        guard !isShutDown else { return .retryable }
        guard let token = VoiceBridgeToken.load(from: tokenURL) else { return .retryable }
        guard let request = try? make(token) else { return .retryable }
        do {
            let (data, response) = try await session.data(for: request)
            guard !isShutDown else { return .retryable }
            guard let http = response as? HTTPURLResponse else { return .retryable }
            if !(200..<300).contains(http.statusCode) {
                return VisionStateDelivery.classify(statusCode: http.statusCode, reason: nil)
            }
            if let action = try? JSONDecoder().decode(VisionActionResponse.self, from: data) {
                onAction(action)
                if let command = action.command {
                    gate.noteEchoedCommand(id: command.id)
                }
                if rejectStaleReason {
                    return VisionStateDelivery.classify(statusCode: http.statusCode, reason: action.reason)
                }
            }
            return .accepted
        } catch {
            return .retryable
        }
    }
}
