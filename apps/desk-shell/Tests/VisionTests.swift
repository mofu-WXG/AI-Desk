import Foundation

private func postureSample(
    confidence: Double = 0.9,
    shoulder: Double = 0,
    tilt: Double = 0,
    ratio: Double = 0.62,
    scale: Double = 1,
    lean: Double = 0
) -> VisionPostureFrameSample {
    VisionPostureFrameSample(
        confidence: confidence,
        shoulderAngleDeg: shoulder,
        headTiltDeg: tilt,
        headToShoulderRatio: ratio,
        scaleMetric: scale,
        forwardLeanOffset: lean
    )
}

private func visionFrame(
    at date: Date,
    mean: Double = 0.45,
    stdDev: Double = 0.12,
    person: Bool = true,
    posture: VisionPostureFrameSample? = nil,
    hand: VisionHandSample? = nil,
    bodyPoseEvaluated: Bool = true
) -> VisionFrameObservation {
    VisionFrameObservation(
        at: date,
        lumaMean: mean,
        lumaStdDev: stdDev,
        personDetected: person,
        posture: posture ?? (person ? postureSample() : nil),
        hand: hand,
        bodyPoseEvaluated: bodyPoseEvaluated
    )
}

@MainActor
func runPadBridgeLogicTests() async throws {
    let start = checks
    func wav(rate: UInt32 = 16_000, channels: UInt16 = 1, frames: Int = 1_600, extraChunk: Bool = false) -> Data {
        let blockAlign = channels * 2
        let dataBytes = frames * Int(blockAlign)
        let extraBytes = extraChunk ? 12 : 0
        var wav = Data()
        func appendLE<T: FixedWidthInteger>(_ value: T) {
            var value = value.littleEndian
            withUnsafeBytes(of: &value) { wav.append(contentsOf: $0) }
        }
        wav.append(contentsOf: "RIFF".utf8)
        appendLE(UInt32(36 + extraBytes + dataBytes))
        wav.append(contentsOf: "WAVEfmt ".utf8)
        appendLE(UInt32(16))
        appendLE(UInt16(1))
        appendLE(channels)
        appendLE(rate)
        appendLE(rate * UInt32(blockAlign))
        appendLE(blockAlign)
        appendLE(UInt16(16))
        if extraChunk {
            wav.append(contentsOf: "JUNK".utf8)
            appendLE(UInt32(3))
            wav.append(contentsOf: [1, 2, 3, 0])
        }
        wav.append(contentsOf: "data".utf8)
        appendLE(UInt32(dataBytes))
        appendLE(Int16.min)
        appendLE(Int16.max)
        wav.append(Data(count: dataBytes - 4))
        return wav
    }

    let decoded = PadWavDecoder.decodePcm16Mono16k(wav(extraChunk: true))
    expect(decoded?.count == 1_600, "Pad WAV decodes 100ms of PCM and skips a padded metadata chunk")
    expect(decoded?[0] == -1 && decoded?[1] == Float(Int16.max) / 32_768 && decoded?[2] == 0,
           "Pad WAV decodes signed little-endian samples into normalized floats")
    expect(PadWavDecoder.decodePcm16Mono16k(wav(rate: 48_000)) == nil, "Pad WAV rejects a non-16kHz sample rate")
    expect(PadWavDecoder.decodePcm16Mono16k(wav(channels: 2)) == nil, "Pad WAV rejects stereo")
    expect(PadWavDecoder.decodePcm16Mono16k(wav(frames: 1_599)) == nil, "Pad WAV rejects less than 100ms")
    expect(PadWavDecoder.decodePcm16Mono16k(wav(frames: 240_000))?.count == 240_000, "Pad WAV accepts exactly 15s")
    expect(PadWavDecoder.decodePcm16Mono16k(wav(frames: 240_001)) == nil, "Pad WAV rejects more than 15s")
    expect(PadWavDecoder.decodePcm16Mono16k(wav(frames: 524_288)) == nil, "Pad WAV rejects a payload over 1 MiB")
    expect(PadWavDecoder.decodePcm16Mono16k(Data(wav().dropLast())) == nil, "Pad WAV rejects a truncated RIFF")
    var invalidWav = wav()
    invalidWav.replaceSubrange(40..<44, with: [0xFF, 0xFF, 0xFF, 0xFF])
    expect(PadWavDecoder.decodePcm16Mono16k(invalidWav) == nil, "Pad WAV rejects an out-of-bounds chunk length")
    invalidWav = wav()
    invalidWav[0] = 0
    expect(PadWavDecoder.decodePcm16Mono16k(invalidWav) == nil, "Pad WAV rejects an invalid RIFF signature")

    let settingsJSON = try JSONEncoder().encode(VisionSettings.defaults)
    var legacySettings = try JSONSerialization.jsonObject(with: settingsJSON) as? [String: Any] ?? [:]
    legacySettings.removeValue(forKey: "activeSensorSource")
    legacySettings.removeValue(forKey: "padCameraRotate180")
    let decodedLegacy = try JSONDecoder().decode(VisionSettings.self, from: JSONSerialization.data(withJSONObject: legacySettings))
    expect(decodedLegacy.activeSensorSource == .local && decodedLegacy.padCameraRotate180 == false,
           "older vision settings use the local sensor with unrotated Pad capture")

    let epoch = Date(timeIntervalSince1970: 1_700_000_000)
    func now(_ seconds: Int) -> Date { epoch.addingTimeInterval(Double(seconds)) }
    var engine = VisionEngine(settings: .current)
    engine.notePermission(.denied)
    _ = engine.setMode(.homework, at: now(0))
    var padSettings = engine.settings
    padSettings.activeSensorSource = .pad
    engine.replaceSettings(padSettings, at: now(0))
    var lease = PadLeaseSnapshot(status: .active, leaseId: "lease-test", deviceLabel: "Pad", claimedAt: nil,
                                lastHeartbeatAt: nil, expiresAt: nil, recommendedIntervalMs: 500)
    engine.notePadLease(lease, at: now(0))
    expect(!engine.capturePlan.running && engine.permission == .granted, "Pad capture is independent of local camera permission")
    expect(!VisionCapturePlan.resolve(mode: .homework, runtimeState: .active, previewActive: true,
                                      activeSensorSource: .pad).running, "preview cannot start the UVC camera under Pad capture")
    var posture = postureSample()
    posture.seat = VisionSeatAnchor(centerX: 0.5, centerY: 0.5, shoulderWidth: 0.2)
    let localBaseline = VisionCalibrationBaseline(mode: .homework, shoulderAngleDeg: 0, headTiltDeg: 0,
                                                  headToShoulderRatio: 0.62, scaleMetric: 1, forwardLeanOffset: 0,
                                                  calibratedAt: VisionTime.string(from: epoch), deviceName: "Brio",
                                                  seat: VisionSeatAnchor(centerX: 0.1, centerY: 0.1, shoulderWidth: 0.2))
    engine.replaceCalibrations(VisionCalibrationStore(homework: localBaseline))
    _ = engine.beginCalibration(target: .homework, calibrationId: "pad-calibration", at: now(0))
    for seconds in 0...3 {
        _ = engine.ingest(visionFrame(at: now(seconds), posture: posture), monotonicAt: Double(seconds))
    }
    let report = engine.peekReport()
    expect(report.sensorSource == .pad && report.padLeaseId == "lease-test" && report.completedCalibration?.source == .pad,
           "Pad calibration reports carry the lease and source")
    let roundTrip = try JSONDecoder().decode(VisionStateReportRequest.self, from: JSONEncoder().encode(report))
    expect(roundTrip == report, "Pad calibration report preserves the lease and source through JSON")
    let savedPad = VisionCalibrationStore(homework: report.completedCalibration)
    expect(engine.confirmCalibrationPersistence(report, saved: savedPad) == "坐姿校准完成。",
           "the engine confirms calibration after the Pad baseline is saved")
    engine.acknowledge(report)
    expect(engine.calibrations.homework == localBaseline && engine.padCalibrations == savedPad,
           "Pad calibration persistence preserves the legacy local baseline")

    for seconds in 4...12 {
        _ = engine.ingest(visionFrame(at: now(seconds), posture: posture), monotonicAt: Double(seconds))
    }
    let before = engine.snapshot(at: now(12))
    expect(before.presence == .present && before.seatedSeconds > 0 && (before.study?.focusedSeconds ?? 0) > 0,
           "Pad observations use the Pad seat baseline and build confirmed focus time")
    let unacknowledgedTiming = engine.peekReport()
    expect(engine.tick(at: now(18)).changed, "six seconds without a usable Pad frame triggers suspension")
    engine.notePadSuspended(at: now(18))
    lease.status = .suspended
    engine.notePadLease(lease, at: now(18))
    _ = engine.tick(at: now(180))
    _ = engine.ingest(visionFrame(at: now(181), posture: posture), monotonicAt: 181)
    let suspended = engine.snapshot(at: now(181))
    expect(suspended.presence == .unknown && suspended.postureState == .unknown && suspended.activeIssue == nil,
           "suspension clears posture evidence and ignores frames with no active lease")
    expect(suspended.seatedSeconds == before.seatedSeconds && suspended.awaySeconds == before.awaySeconds
           && suspended.study?.focusedSeconds == before.study?.focusedSeconds,
           "Pad suspension freezes seat, away, and study time")
    expect(engine.nextReminder(at: 181) == nil, "suspension does not manufacture an away reminder")

    lease.status = .active
    engine.notePadLease(lease, at: now(182))
    _ = engine.ingest(visionFrame(at: now(183), posture: posture), monotonicAt: 183)
    let retriedTiming = engine.peekReport()
    expect(unacknowledgedTiming.reportId == retriedTiming.reportId && retriedTiming.deltaPresentSec == unacknowledgedTiming.deltaPresentSec,
           "a lost timing acknowledgement can be retried across suspension without double-counting")
    expect(engine.seatedSeconds == before.seatedSeconds, "resuming a Pad lease does not credit the unobserved gap")
    var localSettings = engine.settings
    localSettings.activeSensorSource = .local
    engine.replaceSettings(localSettings, at: now(184))
    engine.notePermission(.granted)
    expect(engine.capturePlan.running && engine.activePadLeaseId == nil && engine.calibrations.homework == localBaseline
           && engine.padCalibrations == savedPad, "switching back to local capture preserves both calibration stores")
    try await runRemoteTerminalVisionTests()
    await runPadASRQueueTests(wav: wav().base64EncodedString())
    print("PadBridgeLogic: \(checks - start) checks passed (total \(checks))")
}

private func handSample(
    originX: Double,
    originY: Double,
    scale: Double,
    relative: [(Double, Double)],
    confidence: Double = 0.95
) -> VisionHandSample {
    let points = relative.map { item in
        VisionHandLandmark(
            x: originX + item.0 * scale,
            y: originY + item.1 * scale,
            confidence: confidence
        )
    }
    return VisionHandSample(points: points, confidence: confidence)!
}

private let openPalmRelative: [(Double, Double)] = [
    (0, 0),
    (-0.35, 0.25), (-0.55, 0.55), (-0.75, 0.85), (-1.05, 1.15),
    (-0.35, 0.85), (-0.42, 1.45), (-0.48, 1.85), (-0.55, 2.25),
    (0, 1), (0, 1.70), (0, 2.20), (0, 2.70),
    (0.35, 0.90), (0.42, 1.50), (0.48, 1.90), (0.55, 2.30),
    (0.70, 0.75), (0.85, 1.20), (0.95, 1.55), (1.10, 1.90),
]

private let okSignRelative: [(Double, Double)] = [
    (0, 0),
    (-0.30, 0.20), (-0.15, 0.55), (0.05, 0.95), (0.12, 1.32),
    (0.15, 0.90), (0.20, 1.15), (0.16, 1.28), (0.14, 1.34),
    (0, 1), (0, 1.70), (0, 2.20), (0, 2.70),
    (0.35, 0.90), (0.42, 1.50), (0.48, 1.90), (0.55, 2.30),
    (0.70, 0.75), (0.85, 1.20), (0.95, 1.55), (1.10, 1.90),
]

private let quietFingerRelative: [(Double, Double)] = [
    (0, 0),
    (-0.25, 0.20), (-0.20, 0.40), (-0.05, 0.50), (0.02, 0.48),
    (0, 0.95), (0, 1.60), (0, 2.05), (0, 2.50),
    (0.28, 0.95), (0.32, 1.10), (0.26, 0.95), (0.22, 0.82),
    (0.48, 0.85), (0.52, 0.98), (0.46, 0.86), (0.42, 0.74),
    (0.65, 0.70), (0.68, 0.82), (0.62, 0.72), (0.58, 0.62),
]

private let victoryRelative: [(Double, Double)] = [
    (0, 0),
    (-0.25, 0.20), (-0.20, 0.40), (-0.05, 0.50), (0.02, 0.48),
    (-0.22, 0.95), (-0.28, 1.55), (-0.32, 2.00), (-0.38, 2.45),
    (0.18, 1.00), (0.22, 1.60), (0.26, 2.05), (0.32, 2.50),
    (0.42, 0.85), (0.48, 1.05), (0.40, 0.95), (0.36, 0.80),
    (0.62, 0.70), (0.66, 0.85), (0.60, 0.78), (0.58, 0.68),
]

private let fistRelative: [(Double, Double)] = [
    (0, 0),
    (-0.30, 0.15), (-0.20, 0.35), (-0.05, 0.40), (0.05, 0.35),
    (-0.25, 0.85), (-0.20, 1.00), (-0.15, 0.90), (-0.10, 0.75),
    (0, 1), (0.05, 1.10), (0.02, 0.95), (0, 0.80),
    (0.28, 0.90), (0.30, 1.00), (0.25, 0.88), (0.22, 0.75),
    (0.50, 0.75), (0.52, 0.85), (0.48, 0.75), (0.45, 0.65),
]

private func pose(
    _ relative: [(Double, Double)],
    x: Double = 0.42,
    y: Double = 0.48,
    scale: Double = 0.12
) -> VisionHandSample {
    handSample(originX: x, originY: y, scale: scale, relative: relative)
}

private func presentGestureEngine(_ mode: VisionMode, at date: Date, gestures: Bool) -> (VisionEngine, Date) {
    var engine = activeEngine(mode, at: date)
    if gestures { _ = engine.setGesturesEnabled(true) }
    var at = date
    for _ in 0..<3 {
        at = at.addingTimeInterval(0.5)
        _ = engine.ingest(visionFrame(at: at))
    }
    return (engine, at)
}

private func visionSnapshot(
    mode: VisionMode,
    runtimeState: VisionRuntimeState = .active,
    calibration: VisionCalibrationProgress? = nil,
    pauseUntil: String? = nil,
    lastUpdatedAt: String? = "2026-12-06T00:00:00.000Z"
) -> VisionSnapshot {
    VisionSnapshot(
        mode: mode,
        runtimeState: runtimeState,
        permission: .granted,
        deviceName: nil,
        presence: .unknown,
        seatedSeconds: 0,
        awaySeconds: 0,
        postureState: .unknown,
        activeIssue: nil,
        activeAlert: nil,
        calibration: calibration,
        calibrations: VisionCalibrationStore(computer: nil, homework: nil),
        pauseUntil: pauseUntil,
        settings: .defaults,
        todayStats: VisionDailyStatStore(computer: nil, homework: nil),
        lastUpdatedAt: lastUpdatedAt,
        reason: nil
    )
}

private func visionCommand(
    id: String,
    mode: VisionMode? = nil,
    action: VisionCommandAction = .setMode,
    targetMode: VisionActiveMode? = nil,
    pauseMinutes: Int? = nil,
    issuedAt: String = "2026-12-06T00:00:00.000Z"
) -> VisionCommandEvent {
    VisionCommandEvent(
        id: id,
        action: action,
        mode: mode,
        targetMode: targetMode,
        pauseMinutes: pauseMinutes,
        settings: nil,
        calibrations: nil,
        issuedAt: issuedAt
    )
}

private func activeEngine(_ mode: VisionMode, at date: Date) -> VisionEngine {
    var engine = VisionEngine()
    _ = engine.setMode(mode, at: date)
    engine.notePermission(.granted)
    engine.noteDevice(name: "Logitech BRIO 505")
    engine.noteCaptureRunning()
    return engine
}

@MainActor
private func verifyObscuredPostureReporting(at origin: Date) {
    let region = VisionPersonRegion(minX: 0.35, maxX: 0.65, minY: 0.35, maxY: 0.65)
    let seat = VisionSeatAnchor(centerX: 0.5, centerY: 0.5, shoulderWidth: 0.2)
    let computerShoulderMessage = "摄像头没看清你的肩膀，可能侧身或偏出画面了，请坐正一点哦。"
    let cases: [(VisionActiveMode, [String], VisionSeatState, String)] = [
        (.computer, ["right_shoulder"], .present, computerShoulderMessage),
        (.computer, ["right_shoulder"], .unknown, computerShoulderMessage),
        (.homework, ["left_shoulder", "right_shoulder", "nose"], .unknown, "摄像头没看清你的肩膀，可能趴低或侧身了，请坐正露出双肩哦。"),
        (.computer, ["nose", "neck"], .unknown, "摄像头没看清你的头部，请坐正进入画面哦。"),
        (.homework, ["nose", "neck"], .unknown, "摄像头没看清你的头部和坐姿，请抬抬头坐正一点哦。"),
    ]
    for (mode, missing, expectedSeat, message) in cases {
        var engine = VisionEngine(settings: .current)
        engine.notePermission(.granted)
        _ = engine.setMode(mode == .computer ? .computer : .homework, at: origin)
        var baseline = VisionPostureDefaults.baseline(for: mode, deviceName: nil)
        baseline.seat = seat
        engine.replaceCalibrations(mode == .computer ? VisionCalibrationStore(computer: baseline)
                                                      : VisionCalibrationStore(homework: baseline))
        if expectedSeat == .present {
            let full = VisionPostureFrameSample(confidence: 0.9, shoulderAngleDeg: baseline.shoulderAngleDeg,
                headTiltDeg: baseline.headTiltDeg, headToShoulderRatio: baseline.headToShoulderRatio,
                scaleMetric: baseline.scaleMetric, forwardLeanOffset: baseline.forwardLeanOffset, seat: seat)
            for second in -4 ... -1 {
                let time = Double(second)
                _ = engine.ingest(VisionFrameObservation(at: origin.addingTimeInterval(time), lumaMean: 0.5,
                    lumaStdDev: 0.2, personDetected: true, posture: full), monotonicAt: time)
            }
        }
        let partial = VisionPartialPose(anchor: VisionJoint(x: 0.5, y: 0.5, confidence: 0.9),
            missingKeypoints: missing, headForward: nil, headTilt: nil, shoulderAngle: nil)
        // The shoulderless pose has a person region only. The other cases exercise the
        // unconfirmed local partial pose and the frame-level telemetry fallback.
        let hasPartial = missing.count < 3
        func ingest(_ time: TimeInterval) -> VisionEngineEffect {
            engine.ingest(VisionFrameObservation(at: origin.addingTimeInterval(time), lumaMean: 0.5,
                lumaStdDev: 0.2, personDetected: true, posture: nil, missingKeypoints: missing,
                regions: hasPartial ? [] : [region], partialPoses: hasPartial ? [partial] : []), monotonicAt: time)
        }

        for second in 0...9 { _ = ingest(Double(second)) }
        let initial = engine.consumeReport()
        expect(initial.seatState == expectedSeat && initial.postureState == .unknown && initial.activeIssue == nil
               && initial.liveMetrics?.missingKeypoints == missing, "short occlusion still publishes the missing landmarks without a warning")
        let confirmation = ingest(10)
        let warning = engine.consumeReport()
        expect(confirmation.changed && warning.seatState == expectedSeat && warning.presence == expectedSeat.presence
               && warning.postureState == .warning && warning.activeIssue == .postureObscured,
               "confirmed occlusion publishes a visual warning with seat state \(expectedSeat)")
        expect(warning.liveMetrics?.activeIssues == [.postureObscured] && warning.liveMetrics?.missingKeypoints == missing
               && warning.liveMetrics?.issueDurationSec == 10 && warning.liveMetrics?.visualThresholdSec == 10
               && warning.liveMetrics?.voiceThresholdSec == 30 && warning.liveMetrics?.cooldownRemainingSec == 0
               && warning.liveMetrics?.stage == .warning, "the warning publishes native escalation telemetry")

        for second in 11...29 { _ = ingest(Double(second)) }
        expect(engine.nextReminder(at: 29) == nil, "posture obscuration waits for the full voice threshold")
        _ = ingest(30)
        expect(engine.consumeReport().liveMetrics?.stage == .visual && engine.nextReminder(at: 33.1) == nil,
               "due speech requires an observation no older than three seconds")
        guard let intent = engine.nextReminder(at: 30) else {
            expect(false, "confirmed obscuration can speak with seat state \(expectedSeat) in \(mode)")
            continue
        }
        expect(intent.kind == .posture(.postureObscured) && intent.message == message,
               "the reminder identifies the missing body area in \(mode)")
        let token = engine.reserveReminder(intent)
        engine.reminderStarted(intent, at: origin.addingTimeInterval(30))
        expect(engine.peekReport().alertEvent?.issue == .postureObscured,
               "voice playback emits a posture alert with the shared issue kind")
        engine.reminderFinished(token, played: true, at: 30)
        _ = ingest(31)
        let cooldown = engine.peekReport()
        expect(cooldown.postureState == .alert && cooldown.liveMetrics?.stage == .cooldown
               && cooldown.liveMetrics?.cooldownRemainingSec == 299 && engine.nextReminder(at: 31) == nil,
               "ongoing occlusion preserves the active alert and reports its cooldown")
    }
}

@MainActor
func runVisionLogicTests() {
    let start = checks
    let origin = LoopbackOrigin.target(from: "http://127.0.0.1:4170/desk")!.origin
    let t0 = Date(timeIntervalSince1970: 1_700_000_000)
    verifyObscuredPostureReporting(at: t0)

    expect(VisionSettings.defaults.computer.alertDelaySec == 12, "computer visual delay is 12s")
    expect(VisionSettings.defaults.computer.voiceEscalationSec == 12, "computer voice delay is 12s")
    expect(VisionSettings.defaults.computer.cooldownSec == 180, "computer cooldown is 180s")
    expect(VisionSettings.defaults.homework.alertDelaySec == 10, "homework visual delay is 10s")
    expect(VisionSettings.defaults.homework.cooldownSec == 150, "homework cooldown is 150s")
    expect(VisionSettings.defaults.muteWorkVoiceInHomework, "homework mutes work voice by default")
    expect(!VisionSettings.defaults.gesturesEnabled, "gestures stay off until phase 3")
    let settingsData = try! JSONEncoder().encode(VisionSettings.defaults)
    let settings = try! JSONDecoder().decode(VisionSettings.self, from: settingsData)
    expect(settings == VisionSettings.defaults, "vision settings round-trip")
    expect(String(data: settingsData, encoding: .utf8)?.contains("\"gesturesEnabled\":false") == true, "settings keep gesturesEnabled")

    var occlusion = VisionOcclusionTracker()
    expect(!occlusion.observe(mean: 0.039, stdDev: 0.014), "one dark frame is not occluded")
    expect(!occlusion.observe(mean: 0.01, stdDev: 0.001), "two dark frames are not occluded")
    expect(occlusion.observe(mean: 0, stdDev: 0), "three dark frames occlude the shutter")
    expect(!occlusion.observe(mean: 0.04, stdDev: 0.001), "mean at the limit is not dark")
    expect(!VisionOcclusionTracker.isDark(mean: 0.01, stdDev: 0.015), "stdDev at the limit is not dark")

    var presence = VisionPresenceDebouncer()
    expect(presence.observe(person: true, at: t0) == .unknown, "one person frame stays unknown")
    expect(presence.observe(person: true, at: t0.addingTimeInterval(0.5)) == .unknown, "two person frames stay unknown")
    let presentAt = t0.addingTimeInterval(1)
    expect(presence.observe(person: true, at: presentAt) == .present, "three person frames become present")
    let left = presentAt.addingTimeInterval(1)
    expect(presence.observe(person: false, at: left) == .present, "absence starts the away clock")
    expect(presence.observe(person: false, at: left.addingTimeInterval(24.9)) == .present, "24.9s absence stays present")
    expect(presence.observe(person: false, at: left.addingTimeInterval(25)) == .away, "25s continuous absence becomes away")
    expect(presence.observe(person: true, at: left.addingTimeInterval(26)) == .away, "one return frame does not restore presence")
    expect(presence.observe(person: true, at: left.addingTimeInterval(27)) == .away, "two return frames do not restore presence")
    expect(presence.observe(person: true, at: left.addingTimeInterval(28)) == .present, "three return frames restore presence")

    expect(VisionSampling.interval(runtimeState: .off, presence: .present) == nil, "off captures nothing")
    expect(VisionSampling.interval(runtimeState: .paused, presence: .present) == nil, "paused captures nothing")
    expect(VisionSampling.interval(runtimeState: .calibrating, presence: .unknown) == 0.2, "calibration samples at 5 fps")
    expect(VisionSampling.interval(runtimeState: .active, presence: .away) == 2, "away samples at 0.5 fps")
    expect(VisionSampling.interval(runtimeState: .active, presence: .present) == 0.5, "present samples at 2 fps")
    expect(
        VisionSampling.interval(runtimeState: .active, presence: .present, gesturesEnabled: true) == 0.125,
        "present gestures sample at 8 fps"
    )
    expect(
        VisionSampling.interval(runtimeState: .active, presence: .present, gesturesEnabled: false, signRecording: true) == 0.125,
        "sign recording samples at 8 fps while a person is present"
    )
    expect(
        VisionSampling.interval(runtimeState: .active, presence: .away, gesturesEnabled: true) == 2,
        "away stays at 0.5 fps while gestures are on"
    )
    expect(
        VisionSampling.interval(runtimeState: .active, presence: .unknown, gesturesEnabled: true) == 0.5,
        "unknown presence stays at 2 fps"
    )
    expect(
        VisionSampling.interval(runtimeState: .active, presence: .present, gesturesEnabled: false) == 0.5,
        "gestures off keeps the 2 fps posture rate"
    )

    expect(VisionStats.median([1, 3, 2]) == 2, "odd median")
    expect(VisionStats.median([1, 2, 3, 4]) == 2.5, "even median")
    expect(VisionStats.median([]) == nil, "empty median")
    var calibration = VisionCalibrationSession(mode: .homework, startedAt: t0, deviceName: "Logitech BRIO 500")
    let shoulders = [1.0, 100.0, 2.0, 4.0, 3.0]
    let ratios = [0.50, 0.40, 0.70, 0.60, 0.55]
    let tilts = [2.0, 8.0, 4.0, 6.0, 10.0]
    for index in shoulders.indices {
        calibration.add(postureSample(shoulder: shoulders[index], tilt: tilts[index], ratio: ratios[index], scale: 1.2, lean: 0.1))
    }
    calibration.add(postureSample(confidence: 0.29, shoulder: 1000, ratio: 9))
    expect(calibration.acceptedCount == 5, "calibration drops frames under 0.30 confidence")
    expect(calibration.progress(at: t0).totalSec == 3, "calibration lasts 3 seconds")
    expect(calibration.finalize(at: t0.addingTimeInterval(2.999)) == .pending, "calibration waits for 3 seconds")
    if case .completed(let baseline) = calibration.finalize(at: t0.addingTimeInterval(3)) {
        expect(baseline.mode == .homework, "calibration records the requested mode")
        expect(baseline.shoulderAngleDeg == 3, "shoulder median")
        expect(baseline.headTiltDeg == 6, "tilt median")
        expect(baseline.headToShoulderRatio == 0.55, "ratio median")
        expect(baseline.scaleMetric == 1.2, "scale median")
        expect(baseline.forwardLeanOffset == 0.1, "lean median")
        expect(baseline.deviceName == "Logitech BRIO 500", "calibration keeps the camera name")
    } else {
        expect(false, "3 second calibration emits a baseline")
    }

    let computerBase = VisionCalibrationBaseline(
        mode: .computer, shoulderAngleDeg: 0, headTiltDeg: 0, headToShoulderRatio: 1,
        scaleMetric: 1, forwardLeanOffset: 0, calibratedAt: "1970-01-01T00:00:00Z", deviceName: nil
    )
    let homeworkBase = VisionCalibrationBaseline(
        mode: .homework, shoulderAngleDeg: 0, headTiltDeg: 0, headToShoulderRatio: 1,
        scaleMetric: 1, forwardLeanOffset: 0, calibratedAt: "1970-01-01T00:00:00Z", deviceName: nil
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 0.7), baseline: computerBase, mode: .computer).isEmpty,
        "computer allows a 30% ratio drop"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 0.69), baseline: computerBase, mode: .computer) == [.headLow],
        "computer flags a ratio drop over 30%"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 0.75), baseline: homeworkBase, mode: .homework).isEmpty,
        "homework allows a 25% ratio drop below its own baseline"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 0.74), baseline: homeworkBase, mode: .homework) == [.headLow],
        "homework flags a ratio drop over 25%"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(tilt: 15, ratio: 1), baseline: computerBase, mode: .computer).isEmpty,
        "15 degrees of tilt is still level"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(tilt: 15.1, ratio: 1), baseline: computerBase, mode: .computer) == [.headTilt],
        "tilt over 15 degrees is flagged"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(shoulder: 10, ratio: 1), baseline: homeworkBase, mode: .homework).isEmpty,
        "10 degrees of shoulder tilt is allowed"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(shoulder: -10.1, ratio: 1), baseline: homeworkBase, mode: .homework) == [.shoulderUneven],
        "shoulder imbalance over 10 degrees is flagged"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, scale: 1.2), baseline: computerBase, mode: .computer).isEmpty,
        "computer allows a 20% scale increase"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, scale: 1.21), baseline: computerBase, mode: .computer) == [.tooClose],
        "computer flags moving more than 20% closer"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, scale: 1.18), baseline: homeworkBase, mode: .homework).isEmpty,
        "homework allows an 18% scale increase"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, scale: 1.19), baseline: homeworkBase, mode: .homework) == [.tooClose],
        "homework flags moving more than 18% closer"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, lean: 0.22), baseline: computerBase, mode: .computer).isEmpty,
        "computer allows 0.22 forward lean"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, lean: -0.23), baseline: computerBase, mode: .computer) == [.slouch],
        "computer flags forward lean over 0.22"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, lean: 0.2), baseline: homeworkBase, mode: .homework).isEmpty,
        "homework allows 0.20 forward lean"
    )
    expect(
        VisionPostureEvaluator.issues(sample: postureSample(ratio: 1, lean: 0.21), baseline: homeworkBase, mode: .homework) == [.slouch],
        "homework flags forward lean over 0.20"
    )
    let combined = VisionPostureEvaluator.issues(
        sample: postureSample(shoulder: 20, tilt: 20, ratio: 0.4, scale: 1.4, lean: 0.4),
        baseline: computerBase,
        mode: .computer
    )
    expect(combined.first == .headLow, "head_low wins when several posture issues overlap")

    let upright = postureSample(ratio: 0.40, lean: 0.06)
    expect(
        VisionPostureEvaluator.issues(
            sample: upright,
            baseline: VisionPostureDefaults.baseline(for: .computer),
            mode: .computer
        ).contains(.headLow),
        "an uncalibrated computer baseline treats a writing gaze as head_low"
    )
    expect(
        VisionPostureEvaluator.issues(
            sample: upright,
            baseline: VisionPostureDefaults.baseline(for: .homework),
            mode: .homework
        ).isEmpty,
        "an uncalibrated homework baseline allows the same downward gaze"
    )

    var escalator = VisionAlertEscalator()
    let computerConfig = VisionSettings.defaults.computer
    expect(escalator.observe(issue: .headLow, at: t0, config: computerConfig, mode: .computer) == nil, "a new issue waits")
    expect(
        escalator.observe(issue: .headLow, at: t0.addingTimeInterval(11.9), config: computerConfig, mode: .computer) == nil,
        "visual alert waits for the full delay"
    )
    let visual = escalator.observe(issue: .headLow, at: t0.addingTimeInterval(12), config: computerConfig, mode: .computer)
    expect(visual?.severity == .visual && visual?.message == "头有点低了", "continuous issue emits a visual banner")
    expect(
        escalator.observe(issue: .headLow, at: t0.addingTimeInterval(23.9), config: computerConfig, mode: .computer) == nil,
        "voice waits for a second delay"
    )
    let voice = escalator.observe(issue: .headLow, at: t0.addingTimeInterval(24), config: computerConfig, mode: .computer)
    expect(voice?.severity == .voice && voice?.message.contains("抬") == true, "uncorrected issue escalates to a gentle voice prompt")
    expect(
        escalator.observe(issue: .slouch, at: t0.addingTimeInterval(24 + 179), config: computerConfig, mode: .computer) == nil,
        "cooldown suppresses another alert"
    )
    expect(
        escalator.observe(issue: .headLow, at: t0.addingTimeInterval(24 + 180), config: computerConfig, mode: .computer) == nil,
        "cooldown expiry starts a fresh delay"
    )
    expect(
        escalator.observe(issue: .headLow, at: t0.addingTimeInterval(24 + 192), config: computerConfig, mode: .computer)?.severity == .visual,
        "the next visual alert waits out another delay"
    )

    var cleared = VisionAlertEscalator()
    _ = cleared.observe(issue: .slouch, at: t0, config: computerConfig, mode: .computer)
    expect(cleared.observe(issue: .slouch, at: t0.addingTimeInterval(12), config: computerConfig, mode: .computer)?.severity == .visual, "visual still fires")
    expect(cleared.observe(issue: nil, at: t0.addingTimeInterval(13), config: computerConfig, mode: .computer) == nil, "correction clears the timer")
    expect(cleared.observe(issue: .slouch, at: t0.addingTimeInterval(30), config: computerConfig, mode: .computer) == nil, "a new occurrence starts over")
    expect(cleared.observe(issue: .headTilt, at: t0.addingTimeInterval(41), config: computerConfig, mode: .computer) == nil, "changing issue resets the delay")

    var homeworkEscalator = VisionAlertEscalator()
    let homeworkConfig = VisionSettings.defaults.homework
    _ = homeworkEscalator.observe(issue: .tooClose, at: t0, config: homeworkConfig, mode: .homework)
    expect(
        homeworkEscalator.observe(issue: .tooClose, at: t0.addingTimeInterval(10), config: homeworkConfig, mode: .homework)?.severity == .visual,
        "homework visual uses its own delay"
    )
    let homeworkVoice = homeworkEscalator.observe(
        issue: .tooClose, at: t0.addingTimeInterval(20), config: homeworkConfig, mode: .homework
    )
    expect(homeworkVoice?.message == "坐直一点、眼睛离书本远一点哦", "homework voice prompt is gentle")

    let metrics = VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
        nose: VisionJoint(x: 0.5, y: 0.8, confidence: 0.9),
        leftEye: VisionJoint(x: 0.45, y: 0.82, confidence: 0.9),
        rightEye: VisionJoint(x: 0.55, y: 0.82, confidence: 0.9),
        leftEar: VisionJoint(x: 0.42, y: 0.78, confidence: 0.8),
        rightEar: VisionJoint(x: 0.58, y: 0.78, confidence: 0.8),
        neck: VisionJoint(x: 0.5, y: 0.7, confidence: 0.8),
        leftShoulder: VisionJoint(x: 0.3, y: 0.5, confidence: 0.95),
        rightShoulder: VisionJoint(x: 0.7, y: 0.5, confidence: 0.95),
        faceWidth: 0.2
    ))
    expect(metrics != nil, "pose metrics accept a full skeleton")
    expect(abs((metrics?.shoulderAngleDeg ?? 99)) < 0.001, "level shoulders are 0 degrees")
    expect(abs((metrics?.headTiltDeg ?? 99)) < 0.001, "level eyes are 0 degrees")
    expect(abs((metrics?.headToShoulderRatio ?? 0) - 0.75) < 0.001, "head-to-shoulder ratio uses shoulder width")
    expect(abs((metrics?.forwardLeanOffset ?? 99)) < 0.001, "centered ears have no forward lean")
    expect(abs((metrics?.scaleMetric ?? 0) - 0.3) < 0.001, "scale mixes shoulder width and face width")
    expect(
        VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
            nose: VisionJoint(x: 0.5, y: 0.8, confidence: 0.9),
            leftShoulder: VisionJoint(x: 0.3, y: 0.5, confidence: 0.2),
            rightShoulder: VisionJoint(x: 0.7, y: 0.5, confidence: 0.9)
        )) == nil,
        "low-confidence shoulders produce no sample"
    )

    var engine = activeEngine(.computer, at: t0)
    var cursor = t0
    for _ in 0..<3 {
        cursor = cursor.addingTimeInterval(0.5)
        _ = engine.ingest(visionFrame(at: cursor, posture: postureSample(ratio: 0.40, lean: 0.06)))
    }
    expect(engine.presence == .present, "engine presence follows the debouncer")
    expect(engine.runtimeState == .active, "granted capture becomes active")
    expect(engine.activeIssue == .headLow, "computer mode flags the writing gaze before calibration")
    cursor = cursor.addingTimeInterval(0.5)
    _ = engine.ingest(visionFrame(at: cursor, mean: 0.01, stdDev: 0.001, person: false, posture: postureSample(ratio: 0.1)))
    cursor = cursor.addingTimeInterval(0.5)
    _ = engine.ingest(visionFrame(at: cursor, mean: 0.02, stdDev: 0.01, person: false, posture: postureSample(ratio: 0.1)))
    expect(engine.runtimeState == .active, "two dark frames do not occlude")
    expect(engine.presence == .present, "dark frames do not start an away timer")
    cursor = cursor.addingTimeInterval(30)
    let covered = engine.ingest(visionFrame(at: cursor, mean: 0, stdDev: 0, person: false, posture: postureSample(ratio: 0.1, lean: 1)))
    expect(engine.runtimeState == .occluded, "the third dark frame covers the lens")
    expect(engine.presence == .present, "occlusion is not reported as away")
    expect(engine.activeIssue == nil && engine.postureState == .unknown, "occlusion is not reported as bad posture")
    expect(covered.voicePrompt == nil, "occlusion does not speak a posture warning")
    expect(VisionStatusCopy.runtimeLabel(.occluded) == "镜头已遮挡", "occluded copy is explicit")
    expect(
        VisionStatusCopy.menuTitle(mode: engine.mode, runtimeState: engine.runtimeState).contains("状态提示"),
        "menu shows a status hint"
    )
    cursor = cursor.addingTimeInterval(0.5)
    _ = engine.ingest(visionFrame(at: cursor))
    expect(engine.runtimeState == .active, "a bright frame clears occlusion")

    let absent = cursor.addingTimeInterval(1)
    _ = engine.ingest(visionFrame(at: absent, person: false, posture: nil))
    _ = engine.ingest(visionFrame(at: absent.addingTimeInterval(25), person: false, posture: nil))
    expect(engine.presence == .away, "engine away follows 25 seconds")
    expect(engine.samplingInterval == 2, "away slows the sampler")

    _ = engine.setMode(.homework, at: absent.addingTimeInterval(26))
    expect(engine.calibrations.computer == nil, "mode switch keeps an empty computer baseline")
    var calibrated = engine
    let calibrationStart = absent.addingTimeInterval(27)
    expect(calibrated.beginCalibration(target: .homework, at: calibrationStart).contains("3 秒"), "calibration asks the sitter to hold still")
    expect(calibrated.runtimeState == .calibrating, "calibration changes runtime")
    expect(calibrated.samplingInterval == 0.2, "calibration uses the fast sampler")
    for index in 0..<5 {
        _ = calibrated.ingest(visionFrame(
            at: calibrationStart.addingTimeInterval(Double(index) * 0.5),
            posture: postureSample(shoulder: Double(index + 1), ratio: 0.4)
        ))
    }
    let finished = calibrated.ingest(visionFrame(
        at: calibrationStart.addingTimeInterval(3),
        posture: postureSample(shoulder: 9, ratio: 0.4)
    ))
    expect(finished.voicePrompt == nil, "collecting samples does not announce a successful save")
    expect(calibrated.runtimeState == .active, "calibration returns to active")
    expect(calibrated.calibrations.homework == nil, "an unconfirmed baseline is not used")
    expect(calibrated.calibrations.computer == nil, "homework calibration does not replace computer")
    let report = calibrated.peekReport()
    expect(report.completedCalibration?.mode == .homework, "state report includes the new baseline once")
    expect(calibrated.confirmCalibrationPersistence(report, saved: nil) != "坐姿校准完成。",
           "an HTTP response without the new baseline cannot confirm the calibration")
    let saved = VisionCalibrationStore(computer: nil, homework: report.completedCalibration)
    expect(calibrated.confirmCalibrationPersistence(report, saved: saved) == "坐姿校准完成。",
           "the stored baseline confirms the calibration")
    calibrated.acknowledge(report)
    expect(calibrated.consumeReport().completedCalibration == nil, "the baseline is not reported twice")

    _ = calibrated.setMode(.off, at: calibrationStart.addingTimeInterval(4))
    expect(calibrated.runtimeState == .off, "off is a real runtime state")
    expect(!calibrated.capturePlan.running, "off stops capture")
    expect(calibrated.capturePlan.removeInputsOnStop, "off removes camera inputs")
    expect(calibrated.capturePlan.videoInputOnly && !calibrated.capturePlan.audioInputPermitted, "capture never permits audio")
    expect(calibrated.capturePlan.stopDeadlineMilliseconds == 500, "off stops within 500ms")
    expect(calibrated.samplingInterval == nil, "off has no sampling interval")
    expect(calibrated.calibrations.homework != nil, "off keeps saved baselines")
    let ignored = calibrated.ingest(visionFrame(at: calibrationStart.addingTimeInterval(40), person: false, posture: nil))
    expect(!ignored.changed && calibrated.presence != .away, "frames after off do not become away")

    let pausedPlan = VisionCapturePlan.resolve(mode: .computer, runtimeState: .paused)
    expect(pausedPlan.running && !pausedPlan.audioInputPermitted, "pause keeps the video session without audio")
    expect(!VisionPrivacy.writesImageOrVideoFiles && !VisionPrivacy.uploadsImages && !VisionPrivacy.opensAudioInput, "privacy invariants stay closed")
    expect(VisionPrivacy.connects(mediaType: "vide"), "only the video media type is connected")
    expect(!VisionPrivacy.connects(mediaType: "soun") && !VisionPrivacy.connects(mediaType: "muxx"), "audio media types are refused")

    let brio505 = VisionCameraCandidate(uniqueID: "b505", localizedName: "Logitech BRIO 505", transport: .external, media: .both)
    let brio500 = VisionCameraCandidate(uniqueID: "b500", localizedName: "Logitech BRIO500", transport: .external, media: .video)
    let uvc = VisionCameraCandidate(uniqueID: "uvc", localizedName: "USB Video Device", transport: .external, media: .video)
    let faceTime = VisionCameraCandidate(uniqueID: "ft", localizedName: "FaceTime HD Camera", transport: .builtIn, media: .video)
    let continuity = VisionCameraCandidate(uniqueID: "iphone", localizedName: "iPhone Camera", transport: .continuity, media: .video)
    let obs = VisionCameraCandidate(uniqueID: "obs", localizedName: "OBS Virtual Camera", transport: .external, media: .video)
    let mic = VisionCameraCandidate(uniqueID: "ugreen", localizedName: "UGREEN USB MIC-CM769", transport: .external, media: .audio)
    expect(
        VisionCameraSelector.preferred([mic, faceTime, continuity, obs, uvc, brio500, brio505])?.uniqueID == "b505",
        "Brio 505 outranks Brio 500, UVC, built-in, continuity, and virtual cameras"
    )
    expect(VisionCameraSelector.preferred([faceTime, uvc, brio500, continuity])?.uniqueID == "b500", "Brio 500 outranks a generic UVC camera")
    expect(VisionCameraSelector.preferred([continuity, obs, faceTime, uvc])?.uniqueID == "uvc", "external UVC outranks built-in and continuity")
    expect(VisionCameraSelector.preferred([continuity, obs, faceTime])?.uniqueID == "ft", "built-in outranks continuity and virtual cameras")
    expect(VisionCameraSelector.preferred([obs, continuity])?.uniqueID == "iphone", "continuity is ahead of a virtual camera")
    expect(VisionCameraSelector.preferred([mic]) == nil, "the UGREEN microphone is never selected")
    expect(VisionCameraSelector.preferred([]) == nil, "no camera yields no selection")

    let phrases: [(String, VisionOfflineAction)] = [
        ("打开电脑模式", .setMode(.computer)),
        ("开启感知", .setMode(.computer)),
        ("打开视觉感知", .setMode(.computer)),
        ("打开视觉", .setMode(.computer)),
        ("开启视觉", .setMode(.computer)),
        ("打开视觉感知功能", .setMode(.computer)),
        ("小桌，开启视觉感知功能呀", .setMode(.computer)),
        ("帮我打开感知模式吧", .setMode(.computer)),
        ("开启电脑坐姿检测", .setMode(.computer)),
        ("切到电脑模式", .setMode(.computer)),
        ("我要办公了", .setMode(.computer)),
        ("请打开电脑模式吧", .setMode(.computer)),
        ("打开写作业模式", .setMode(.homework)),
        ("开启学生坐姿检测", .setMode(.homework)),
        ("切到写作业模式", .setMode(.homework)),
        ("开始写作业了", .setMode(.homework)),
        ("孩子要写作业了", .setMode(.homework)),
        ("关闭坐姿检测", .setMode(.off)),
        ("关闭摄像头监控", .setMode(.off)),
        ("关掉视觉感知", .setMode(.off)),
        ("帮我关闭视觉感知", .setMode(.off)),
        ("关闭视觉感知功能", .setMode(.off)),
        ("关掉视觉感知功能", .setMode(.off)),
        ("停止视觉感知", .setMode(.off)),
        ("关闭视觉", .setMode(.off)),
        ("关掉视觉", .setMode(.off)),
        ("把视觉感知关掉", .setMode(.off)),
        ("把视觉感知关了", .setMode(.off)),
        ("你好小桌，请帮我把视觉感知关闭一下吧。", .setMode(.off)),
        ("把坐姿检测关掉啊", .setMode(.off)),
        ("把摄像头关掉呢", .setMode(.off)),
        ("停止监控", .setMode(.off)),
        ("关掉监控", .setMode(.off)),
        ("关闭感知模式", .setMode(.off)),
        ("结束写作业", .setMode(.off)),
        ("暂停检测十分钟", .pause(minutes: 10)),
        ("先休息五分钟", .pause(minutes: 5)),
        ("暂停检测", .pause(minutes: 10)),
        ("暂停监控15分钟", .pause(minutes: 15)),
        ("恢复坐姿检测", .resume),
        ("校准坐姿", .calibrate(nil)),
        ("重新校准电脑坐姿", .calibrate(.computer)),
        ("重新校准写作业坐姿", .calibrate(.homework)),
        ("现在是什么检测模式", .queryStatus),
        ("摄像头", .queryStatus),
        ("今天坐姿怎么样", .queryStatus),
        ("今天学了多久", .queryStatus),
        ("打开手势控制", .setGestures(true)),
        ("开启手势控制", .setGestures(true)),
        ("关闭手势控制", .setGestures(false)),
        ("关掉手势控制", .setGestures(false)),
    ]
    for (phrase, action) in phrases {
        expect(parseOfflineVisionCommand(phrase) == action, "parses offline vision command \(phrase)")
    }
    for phrase in ["暂停播报", "小桌停止说话", "继续说", "你好小桌", "打开电脑模式是什么意思",
                   "打开感知模式是什么意思", "暂停检测六十一分钟", "先休息",
                   "把客厅灯关掉", "把空调关闭", "把窗帘关了", "别把视觉感知关掉", "把摄像头关掉能省电吗"] {
        expect(parseOfflineVisionCommand(phrase) == nil, "does not steal \(phrase)")
    }
    expect(parseOfflineVisionCommand("结束写作业") != .setMode(.homework), "ending homework turns monitoring off")
    expect(parseOfflineVisionCommand("关闭手势控制") != .setMode(.off), "closing gestures does not turn monitoring off")

    var captureSpeech = VisionEngine()
    captureSpeech.notePermission(.granted)
    expect(captureSpeech.setMode(.computer, at: t0).contains("摄像头正在启动"),
           "offline mode selection does not claim capture has started")
    captureSpeech.noteCaptureRunning()
    expect(captureSpeech.statusSpeech().contains("摄像头正在检测"), "capture status follows the running session")
    var deniedCapture = VisionEngine()
    deniedCapture.notePermission(.denied)
    expect(deniedCapture.setMode(.computer, at: t0).contains("没有摄像头权限"),
           "offline mode selection reports denied camera permission")

    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: false, role: .work, hasVisionCommand: false), "computer mode keeps a work-role reply")
    expect(VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: .work, hasVisionCommand: false), "homework mutes a work-role reply")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: .work, hasVisionCommand: true), "vision replies still speak")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: .home, hasVisionCommand: false), "a home-role reply speaks during homework")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: .resources, hasVisionCommand: false), "a resources reply speaks during homework")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: nil, hasVisionCommand: false), "untagged replies still speak")
    expect(parseOfflineVisionCommand("暂停检测1.5分钟") == nil, "a fractional pause is rejected")
    expect(parseOfflineVisionCommand("暂停检测-5分钟") == nil, "a negative pause is rejected")
    expect(parseOfflineVisionCommand("暂停检测1．5分钟") == nil, "a full-width fractional pause is rejected")
    expect(parseOfflineVisionCommand("暂停检测－5分钟") == nil, "a full-width negative pause is rejected")
    expect(parseOfflineVisionCommand("暂停检测10分钟") == .pause(minutes: 10), "an integer pause still parses")
    expect(parseOfflineVisionCommand("关闭摄像头.") == .setMode(.off), "a trailing period still closes the camera")
    expect(parseOfflineVisionCommand("暂停检测10分钟.") == .pause(minutes: 10), "a trailing period still pauses for 10 minutes")
    expect(parseOfflineVisionCommand("打开写作业模式。") == .setMode(.homework), "a full-width period still opens homework mode")
    expect(parseOfflineVisionCommand("暂停检测1.5分钟。") == nil, "punctuation stripping keeps a fractional minute rejected")
    expect(parseOfflineVisionCommand("暂停检测-5分钟。") == nil, "punctuation stripping keeps a negative minute rejected")

    var deduper = VisionCommandDeduper()
    expect(deduper.accept("cmd-1"), "first command id is new")
    expect(!deduper.accept("cmd-1"), "duplicate command id is ignored")
    expect(deduper.accept(" cmd-2 "), "a different command id is accepted")
    expect(!deduper.accept(""), "blank command id is ignored")

    let legacy = try! JSONDecoder().decode(VoiceTurnResponse.self, from: Data(#"{"ok":true,"replyText":"好","speechText":"好"}"#.utf8))
    expect(legacy.ok && legacy.visionCommand == nil && legacy.speechText == "好", "old voice turns still decode")
    let commanded = try! JSONDecoder().decode(
        VoiceTurnResponse.self,
        from: Data(#"{"ok":true,"replyText":"已打开","speechText":"已打开写作业模式","visionCommand":{"id":"v1","action":"set_mode","mode":"homework","issuedAt":"2026-12-06T00:00:00Z"}}"#.utf8)
    )
    expect(commanded.visionCommand?.id == "v1" && commanded.visionCommand?.action == .setMode, "voice turns carry vision commands")
    expect(commanded.visionCommand?.mode == .homework, "vision command mode decodes")

    let token = String(repeating: "ab", count: 32)
    let statePayload = VisionStateReportRequest(
        reportId: "rpt-1",
        reportSeq: 4,
        captureEpoch: 2,
        calibrationId: "2026-12-06T00:00:00.000Z",
        mode: .computer,
        runtimeState: .occluded,
        permission: .granted,
        deviceName: "Logitech BRIO 505",
        presence: .present,
        postureState: .unknown,
        activeIssue: nil,
        calibration: nil,
        completedCalibration: nil,
        alertEvent: nil,
        pauseUntil: nil,
        deltaPresentSec: nil,
        deltaGoodPostureSec: nil,
        reason: "镜头已遮挡"
    )
    let stateRequest = try! VisionAPIRequestBuilder.stateRequest(origin: origin, token: token, payload: statePayload)
    expect(stateRequest.url?.path == "/api/v1/vision/state", "state reports use the vision state route")
    expect(stateRequest.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)", "state reports use the bridge token")
    expect(stateRequest.value(forHTTPHeaderField: "Origin") == nil, "native vision requests omit Origin")
    let stateBody = String(data: stateRequest.httpBody ?? Data(), encoding: .utf8) ?? ""
    expect(stateBody.contains("\"runtimeState\":\"occluded\""), "occluded state is encoded")
    expect(stateBody.contains("\"activeIssue\":null"), "no posture issue is encoded while occluded")
    expect(stateBody.contains("\"reportId\":\"rpt-1\""), "state reports encode reportId")
    expect(stateBody.contains("\"reportSeq\":4"), "state reports encode reportSeq")
    expect(stateBody.contains("\"captureEpoch\":2"), "state reports encode captureEpoch")
    expect(stateBody.contains("\"calibrationId\":\"2026-12-06T00:00:00.000Z\""), "state reports encode calibrationId")
    expect(!stateBody.contains("\"image\"") && !stateBody.contains("pixel"), "state reports contain no image payload")
    expect(
        (try! VisionAPIRequestBuilder.snapshotRequest(origin: origin)).url?.path == "/api/v1/vision",
        "snapshot sync uses GET /api/v1/vision"
    )
    expect(
        (try! VisionAPIRequestBuilder.modeRequest(origin: origin, token: token, mode: .homework, source: "shell")).url?.path
            == "/api/v1/vision/mode",
        "mode changes post to /api/v1/vision/mode"
    )
    expect(
        (try! VisionAPIRequestBuilder.calibrateRequest(origin: origin, token: token, mode: .computer, source: "voice")).url?.path
            == "/api/v1/vision/calibrate",
        "calibration posts to /api/v1/vision/calibrate"
    )
    expect(
        (try! VisionAPIRequestBuilder.pauseRequest(origin: origin, token: token, minutes: 10, source: "shell")).url?.path
            == "/api/v1/vision/pause",
        "pause posts to /api/v1/vision/pause"
    )
    expect(
        (try! VisionAPIRequestBuilder.resumeRequest(origin: origin, token: token, source: "shell")).url?.path
            == "/api/v1/vision/resume",
        "resume posts to /api/v1/vision/resume"
    )
    let gestureSettings = try! VisionAPIRequestBuilder.settingsRequest(origin: origin, token: token, gesturesEnabled: true)
    let gestureSettingsBody = String(data: gestureSettings.httpBody ?? Data(), encoding: .utf8) ?? ""
    expect(gestureSettings.url?.path == "/api/v1/vision/settings", "gesture toggles post to /api/v1/vision/settings")
    expect(gestureSettingsBody.contains("\"gesturesEnabled\":true"), "settings update sends gesturesEnabled")
    expect(!gestureSettingsBody.contains("computer"), "settings update does not resend the whole settings object")
    var rejected = false
    do {
        _ = try VisionAPIRequestBuilder.stateRequest(origin: origin, token: "nope", payload: statePayload)
    } catch {
        rejected = true
    }
    expect(rejected, "vision requests reject a bridge token that is not 64 hex characters")

    expect(VisionTime.string(from: Date(timeIntervalSince1970: 0)) == "1970-01-01T00:00:00.000Z", "epoch formats with millisecond precision")
    expect(VisionTime.string(from: Date(timeIntervalSince1970: 1.5)) == "1970-01-01T00:00:01.500Z", "half seconds format as .500Z")
    let exactStamp = "2026-12-06T00:01:30.500Z"
    expect(VisionTime.string(from: VisionTime.date(from: exactStamp)!) == exactStamp, "fractional timestamps round-trip with 3 digits")
    expect(VisionShutdown.stopWaitMilliseconds == 450, "terminate waits up to 450ms for capture teardown")

    let bareBaseline = VisionCalibrationBaseline(
        mode: .computer,
        shoulderAngleDeg: 0,
        headTiltDeg: 0,
        headToShoulderRatio: 0.62,
        scaleMetric: 1,
        forwardLeanOffset: 0,
        calibratedAt: "1970-01-01T00:00:00.000Z",
        deviceName: nil
    )
    let baselineJSON = String(data: try! JSONEncoder().encode(bareBaseline), encoding: .utf8) ?? ""
    expect(baselineJSON.contains("\"deviceName\":null"), "a missing camera encodes deviceName as null")
    var namedBaseline = bareBaseline
    namedBaseline.deviceName = "Logitech BRIO 505"
    let namedJSON = String(data: try! JSONEncoder().encode(namedBaseline), encoding: .utf8) ?? ""
    expect(namedJSON.contains("\"deviceName\":\"Logitech BRIO 505\""), "a known camera keeps its deviceName")

    let fractionalProgress = try! JSONDecoder().decode(
        VisionCalibrationProgress.self,
        from: Data(#"{"active":true,"mode":"homework","remainingSec":2.2,"totalSec":3,"startedAt":"2026-12-06T00:00:00.000Z"}"#.utf8)
    )
    expect(fractionalProgress.remainingSec == 3, "fractional remaining seconds ceil to an integer")
    var calibrating = activeEngine(.homework, at: t0)
    _ = calibrating.beginCalibration(target: .homework, at: t0)
    expect(calibrating.calibration?.remainingSec == 3, "calibration starts with 3 integer seconds")
    _ = calibrating.tick(at: t0.addingTimeInterval(0.1))
    expect(calibrating.calibration?.remainingSec == 3, "0.1s still has 3 seconds left")
    _ = calibrating.tick(at: t0.addingTimeInterval(2.1))
    expect(calibrating.calibration?.remainingSec == 1, "2.1s leaves 1 second")
    let progressJSON = String(data: try! JSONEncoder().encode(calibrating.calibration!), encoding: .utf8) ?? ""
    expect(progressJSON.contains("\"remainingSec\":1"), "remainingSec is encoded as an integer")
    expect(!progressJSON.contains("remainingSec\":1."), "remainingSec is not a fractional JSON number")

    let levelLeft = VisionJoint(x: 0.3, y: 0.48, confidence: 0.95)
    let levelRight = VisionJoint(x: 0.7, y: 0.55, confidence: 0.95)
    let shoulderForward = VisionAngle.undirectedLine(from: levelLeft, to: levelRight)
    let shoulderReversed = VisionAngle.undirectedLine(from: levelRight, to: levelLeft)
    expect(abs(shoulderForward - shoulderReversed) < 0.001, "swapping shoulder endpoints keeps the undirected angle")
    expect(abs(VisionAngle.undirectedDelta(89, -89) - 2) < 0.001, "angles across the undirected boundary differ by 2 degrees")
    expect(VisionAngle.undirectedDelta(89, -89) <= 90, "undirected delta stays within 90 degrees")
    var wrapBaseline = VisionPostureDefaults.baseline(for: .computer)
    wrapBaseline.headTiltDeg = 89
    wrapBaseline.shoulderAngleDeg = 89
    let wrapped = postureSample(shoulder: -89, tilt: -89, ratio: 1)
    let wrapIssues = VisionPostureEvaluator.issues(sample: wrapped, baseline: wrapBaseline, mode: .computer)
    expect(!wrapIssues.contains(.headTilt), "crossing the head-tilt boundary is not a tilt alert")
    expect(!wrapIssues.contains(.shoulderUneven), "crossing the shoulder boundary is not a tilt alert")
    let nose = VisionJoint(x: 0.5, y: 0.8, confidence: 0.9)
    let forwardMetrics = VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
        nose: nose,
        leftEye: VisionJoint(x: 0.46, y: 0.80, confidence: 0.9),
        rightEye: VisionJoint(x: 0.56, y: 0.86, confidence: 0.9),
        leftShoulder: levelLeft,
        rightShoulder: levelRight
    ))
    let reversedMetrics = VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
        nose: nose,
        leftEye: VisionJoint(x: 0.56, y: 0.86, confidence: 0.9),
        rightEye: VisionJoint(x: 0.46, y: 0.80, confidence: 0.9),
        leftShoulder: levelRight,
        rightShoulder: levelLeft
    ))
    expect(forwardMetrics != nil && reversedMetrics != nil, "both shoulder orders produce a pose")
    expect(abs((forwardMetrics?.shoulderAngleDeg ?? 9) - (reversedMetrics?.shoulderAngleDeg ?? 0)) < 0.001, "pose metrics ignore shoulder order")
    expect(abs((forwardMetrics?.headTiltDeg ?? 9) - (reversedMetrics?.headTiltDeg ?? 0)) < 0.001, "pose metrics ignore eye order")

    let staleGate = VisionControlGate()
    var guarded = VisionEngine()
    guarded.notePermission(.granted)
    expect(staleGate.apply(snapshot: visionSnapshot(mode: .computer), requestedAt: staleGate.epoch, to: &guarded, at: t0), "a current snapshot opens computer mode")
    expect(staleGate.serverMode == .computer, "the admitted snapshot becomes the server mode")
    let staleEpoch = staleGate.epoch
    let offEpoch = staleGate.begin(.setMode(.off), at: t0)
    _ = guarded.setMode(.off, at: t0)
    expect(staleGate.localOffRequestedAt == t0, "local off records the request time")
    expect(!staleGate.admitsSnapshot(requestedAt: staleEpoch), "a GET tagged before local off is stale")
    expect(!staleGate.apply(snapshot: visionSnapshot(mode: .computer), requestedAt: staleEpoch, to: &guarded, at: t0), "a stale GET does not reopen the camera")
    expect(guarded.mode == .off, "local off survives the stale GET")
    let olderOn = visionCommand(id: "cmd-old-on", mode: .computer, issuedAt: "2020-01-01T00:00:00.000Z")
    expect(!staleGate.apply(command: olderOn, to: &guarded, at: t0), "an older set_mode does not apply after local off")
    expect(staleGate.localOffGuard && guarded.mode == .off, "an older command keeps the camera off")
    expect(staleGate.inflight == 1, "an older command does not clear the in-flight off epoch")
    let guardedCalibrate = visionCommand(
        id: "cmd-calibrate",
        action: .calibrate,
        targetMode: .computer,
        issuedAt: "2026-12-06T00:00:00.000Z"
    )
    expect(!staleGate.apply(command: guardedCalibrate, to: &guarded, at: t0), "targeted calibrate does not start while local off is guarded")
    expect(guarded.mode == .off && guarded.runtimeState != .calibrating, "guarded calibrate does not open the camera")
    expect(staleGate.localOffGuard && staleGate.inflight == 1, "guarded calibrate leaves the off POST in flight")
    staleGate.complete(epoch: offEpoch, kind: .setMode(.off), succeeded: false)
    expect(staleGate.localOffGuard, "a failed off POST keeps the local-off guard")
    expect(!staleGate.admitsSnapshot(requestedAt: staleGate.epoch), "a failed off POST still blocks snapshots")
    expect(!staleGate.apply(snapshot: visionSnapshot(mode: .computer), requestedAt: staleGate.epoch, to: &guarded, at: t0), "a snapshot after a failed off POST stays closed")
    expect(guarded.mode == .off, "the camera stays off when the off POST fails")
    let retryOff = staleGate.beginRetryIfNeeded(mode: .off)!
    staleGate.complete(epoch: retryOff, kind: .setMode(.off), succeeded: true)
    expect(staleGate.localOffGuard && staleGate.serverMode == .off, "a successful off POST keeps the guard")
    expect(!staleGate.admitsSnapshot(requestedAt: staleGate.epoch), "success does not let an older view reopen the camera")
    expect(staleGate.apply(command: visionCommand(id: "cmd-computer", mode: .computer, issuedAt: "2026-12-06T00:00:02.000Z"), to: &guarded, at: t0), "a newer set_mode command clears local off")
    expect(!staleGate.localOffGuard && guarded.mode == .computer, "the command reopens computer mode")
    let superseded = staleGate.begin(.setMode(.off), at: t0.addingTimeInterval(1))
    _ = guarded.setMode(.off, at: t0.addingTimeInterval(1))
    expect(staleGate.apply(command: visionCommand(id: "cmd-computer-2", mode: .computer, issuedAt: "2026-12-06T00:00:03.000Z"), to: &guarded, at: t0.addingTimeInterval(1)), "a later command supersedes local off")
    staleGate.complete(epoch: superseded, kind: .setMode(.off), succeeded: false)
    expect(!staleGate.localOffGuard && guarded.mode == .computer, "a late failed off POST does not restore the guard")
    expect(!staleGate.apply(command: visionCommand(id: "cmd-computer-2", mode: .homework), to: &guarded, at: t0), "a repeated command id is ignored")
    expect(guarded.mode == .computer, "a duplicate command does not change mode")

    let startedRaw = "2026-12-06T00:00:00.000Z"
    let started = VisionTime.date(from: startedRaw)!
    var console = VisionEngine()
    console.notePermission(.granted)
    let consoleGate = VisionControlGate()
    let consoleProgress = VisionCalibrationProgress(
        active: true, mode: .homework, remainingSec: 3, totalSec: 3, startedAt: startedRaw
    )
    let consoleSnapshot = visionSnapshot(mode: .homework, runtimeState: .calibrating, calibration: consoleProgress, pauseUntil: exactStamp)
    expect(consoleGate.apply(snapshot: consoleSnapshot, requestedAt: consoleGate.epoch, to: &console, at: started), "console calibration is adopted")
    expect(console.runtimeState == .calibrating && console.calibration?.startedAt == startedRaw, "calibration uses the server start time")
    expect(!console.isPaused, "an active calibration is not turned into a pause")
    _ = console.ingest(visionFrame(at: started.addingTimeInterval(0.2)))
    expect(!consoleGate.apply(snapshot: consoleSnapshot, requestedAt: consoleGate.epoch, to: &console, at: started.addingTimeInterval(0.4)), "the same calibration is not restarted")
    let consoleDone = console.ingest(visionFrame(at: started.addingTimeInterval(3), person: false, posture: nil))
    expect(consoleDone.changed && consoleDone.voicePrompt == nil, "a synced calibration waits for save confirmation")
    let consoleReport = console.peekReport()
    let newBaseline = consoleReport.completedCalibration!
    _ = console.confirmCalibrationPersistence(consoleReport, saved: VisionCalibrationStore(computer: nil, homework: newBaseline))
    var delayedProgress = consoleSnapshot
    var olderBaseline = newBaseline
    olderBaseline.calibratedAt = startedRaw
    olderBaseline.shoulderAngleDeg = 15
    delayedProgress.calibrations.homework = olderBaseline
    expect(!consoleGate.apply(snapshot: delayedProgress, requestedAt: consoleGate.epoch, to: &console,
                              at: started.addingTimeInterval(3.1)), "delayed polling does not reopen a completed calibration")
    expect(console.calibrations.homework == newBaseline && console.peekReport().completedCalibration == newBaseline,
           "the new baseline remains active and available to upload when an older snapshot arrives")

    var noPose = VisionEngine(settings: .current)
    noPose.notePermission(.granted)
    let failedGate = VisionControlGate()
    var bound = consoleSnapshot
    bound.settings = .current
    bound.calibration?.calibrationId = "cal-no-pose"
    expect(failedGate.apply(snapshot: bound, requestedAt: failedGate.epoch, to: &noPose, at: started.addingTimeInterval(1)),
           "snapshot-only calibration starts when the camera process receives the request")
    _ = noPose.ingest(visionFrame(at: started.addingTimeInterval(3.9)))
    expect(noPose.tick(at: started.addingTimeInterval(3.9)).voicePrompt == nil,
           "delivery time does not consume the observation window")
    expect(noPose.tick(at: started.addingTimeInterval(4)).voicePrompt == nil,
           "camera warm-up does not consume the sampling window")
    _ = noPose.tick(at: started.addingTimeInterval(7))
    let failure = noPose.peekReport()
    expect(failure.calibrationId == "cal-no-pose" && failure.reason == "calibration_no_pose"
           && failure.completedCalibration == nil && failure.calibration == nil,
           "insufficient seating samples report failure with the same request ID")
    noPose.acknowledge(failure)
    let heartbeat = noPose.peekReport()
    expect(heartbeat.calibrationId == nil && heartbeat.reason == nil, "a delivered failure does not leak into later reports")
    expect(!failedGate.apply(snapshot: bound, requestedAt: failedGate.epoch, to: &noPose, at: started.addingTimeInterval(7.1)),
           "a delayed snapshot cannot restart the failed calibration")

    for useCommand in [false, true] {
        var offEngine = VisionEngine()
        let offGate = VisionControlGate()
        let offEpoch = offGate.begin(.setMode(.off), at: started.addingTimeInterval(-1))
        let newer = visionCommand(id: "fresh-cal", action: .calibrate, targetMode: .homework, issuedAt: startedRaw)
        expect(!offGate.apply(snapshot: consoleSnapshot, requestedAt: offEpoch, to: &offEngine, at: started),
               "calibration progress cannot override an unacknowledged local off")
        offGate.complete(epoch: offEpoch, kind: .setMode(.off), succeeded: true)
        var legacy = consoleSnapshot
        if useCommand {
            expect(offGate.apply(command: newer, to: &offEngine, at: started),
                   "a new explicit calibration command can restart a closed camera")
            legacy.calibration?.startedAt = VisionTime.string(from: started.addingTimeInterval(-0.01))
            expect(!offGate.apply(snapshot: legacy, requestedAt: offGate.epoch, to: &offEngine, at: started),
                   "legacy progress does not restart its already accepted command")
        } else {
            expect(offGate.apply(snapshot: legacy, requestedAt: offEpoch, to: &offEngine, at: started),
                   "fresh calibration progress can recover a missed command after confirmed off")
        }
        expect(offEngine.mode == .homework && offGate.admitsSnapshot(requestedAt: offGate.epoch),
               "the accepted calibration releases the off guard for later snapshots")
    }
    var lostCamera = VisionEngine()
    _ = lostCamera.beginCalibration(target: .computer, calibrationId: "interrupted-cal", at: started)
    lostCamera.noteSessionInterrupted(at: started.addingTimeInterval(1))
    expect(lostCamera.calibration == nil && lostCamera.tick(at: started.addingTimeInterval(4)).voicePrompt == nil,
           "a camera interruption retires a half-collected calibration")

    var paused = activeEngine(.computer, at: started)
    let pauseGate = VisionControlGate()
    _ = pauseGate.apply(snapshot: visionSnapshot(mode: .computer), requestedAt: pauseGate.epoch, to: &paused, at: started)
    expect(pauseGate.apply(
        snapshot: visionSnapshot(mode: .computer, runtimeState: .paused, pauseUntil: exactStamp),
        requestedAt: pauseGate.epoch,
        to: &paused,
        at: started
    ), "an exact pause deadline is adopted")
    expect(paused.pauseUntil == exactStamp && paused.isPaused, "pauseUntil is stored without rounding")
    let stalePause = visionCommand(
        id: "pause-stale",
        action: .pause,
        pauseMinutes: 15,
        issuedAt: "2026-12-05T00:00:00.000Z"
    )
    expect(!pauseGate.apply(command: stalePause, to: &paused, at: t0), "a buffered pause older than the snapshot is ignored")
    expect(paused.pauseUntil == exactStamp, "an older pause does not replace the snapshot pauseUntil")

    var anchored = activeEngine(.computer, at: t0)
    let anchorGate = VisionControlGate()
    _ = anchorGate.apply(
        snapshot: visionSnapshot(mode: .computer, lastUpdatedAt: "2026-12-06T00:00:00.000Z"),
        requestedAt: anchorGate.epoch,
        to: &anchored,
        at: t0
    )
    let pauseIssued = "2026-12-06T02:00:00.000Z"
    expect(anchorGate.apply(
        command: visionCommand(id: "pause-anchored", action: .pause, pauseMinutes: 10, issuedAt: pauseIssued),
        to: &anchored,
        at: t0
    ), "a fresh pause command is applied")
    expect(anchored.pauseUntil == "2026-12-06T02:10:00.000Z", "pauseUntil is issuedAt plus the pause minutes")
    let calIssued = "2026-12-06T03:00:00.000Z"
    expect(anchorGate.apply(
        command: visionCommand(id: "cal-anchored", action: .calibrate, targetMode: .computer, issuedAt: calIssued),
        to: &anchored,
        at: t0.addingTimeInterval(30)
    ), "a fresh calibrate command is applied")
    expect(anchored.calibration?.startedAt == calIssued, "calibration is anchored to the command issuedAt")
    expect(anchored.peekReport().calibrationId == nil, "calibrationId stays nil instead of sending a timestamp when no server UUID is bound")
    expect(!anchorGate.apply(
        command: visionCommand(id: "cal-replay", action: .calibrate, targetMode: .computer, issuedAt: calIssued),
        to: &anchored,
        at: t0.addingTimeInterval(90)
    ), "a reconnect replay at the same server time is ignored")
    expect(anchored.calibration?.startedAt == calIssued, "a reconnect replay does not move the calibration deadline")
    let pauseDeadline = VisionTime.date(from: exactStamp)!
    _ = paused.tick(at: pauseDeadline.addingTimeInterval(-0.05))
    expect(paused.isPaused, "pause holds until the exact timestamp")
    _ = paused.tick(at: pauseDeadline)
    expect(!paused.isPaused && paused.runtimeState == .active, "pause ends at the exact timestamp")

    let streamCommand = VisionStreamDecoder.decode(Data(
        #"{"kind":"vision_command","command":{"id":"ws1","action":"set_mode","mode":"homework","issuedAt":"2026-12-06T00:00:00.000Z"}}"#.utf8
    ))
    if case .command(let command) = streamCommand {
        expect(command.id == "ws1" && command.mode == .homework, "the vision stream decodes set_mode")
    } else {
        expect(false, "the vision stream decodes a vision_command")
    }
    let wrappedSnapshot = Data("{\"kind\":\"vision\",\"vision\":".utf8)
        + (try! JSONEncoder().encode(visionSnapshot(mode: .computer)))
        + Data("}".utf8)
    if case .snapshot(let streamed) = VisionStreamDecoder.decode(wrappedSnapshot) {
        expect(streamed.mode == .computer, "the vision stream decodes a snapshot")
    } else {
        expect(false, "the vision stream decodes a vision snapshot")
    }
    expect(VisionStreamDecoder.decode(Data("{\"kind\":\"health\"}".utf8)) == .ignored, "unrelated stream events are ignored")
    let streamURL = VisionAPIRequestBuilder.streamURL(origin: origin)
    expect(streamURL?.scheme == "ws" && streamURL?.path == "/api/v1/stream", "the shell subscribes to the loopback vision stream")
    expect(streamURL?.host == origin.host && streamURL?.port == origin.port && streamURL?.query == "after=0", "the stream URL stays on the desk origin")
    expect(VisionStreamReconnect.delay(afterFailure: 0) == 1, "the first stream retry waits 1s")
    expect(VisionStreamReconnect.delay(afterFailure: 1) == 2, "the second stream retry waits 2s")
    expect(VisionStreamReconnect.delay(afterFailure: 4) == 16, "stream retry backs off to 16s")
    expect(VisionStreamReconnect.delay(afterFailure: 9) == 16, "stream retry stays capped")

    var stats = activeEngine(.computer, at: t0)
    stats.seedStatAccumulators(present: 10.5, good: 10.1, ackedPresent: 10, ackedGood: 9)
    let clamped = stats.peekReport()
    expect((clamped.deltaGoodPostureSec ?? 0) <= (clamped.deltaPresentSec ?? 0), "good-posture delta never exceeds presence")
    expect(clamped.deltaPresentSec == nil && clamped.deltaGoodPostureSec == nil, "rounding cannot invent a good-posture delta")
    var ordered = activeEngine(.computer, at: t0)
    ordered.seedStatAccumulators(present: 40.8, good: 39.2, ackedPresent: 10, ackedGood: 10)
    let pendingDeltas = ordered.peekReport()
    expect(pendingDeltas.deltaPresentSec == 30 && pendingDeltas.deltaGoodPostureSec == 29, "stat deltas use floored seconds")
    expect((pendingDeltas.deltaGoodPostureSec ?? 0) <= (pendingDeltas.deltaPresentSec ?? 0), "ordered deltas stay nested")
    let stillPending = ordered.peekReport()
    expect(stillPending.deltaPresentSec == 30 && stillPending.deltaGoodPostureSec == 29, "a failed report keeps the same deltas")
    ordered.acknowledge(stillPending)
    expect(ordered.peekReport().deltaPresentSec == nil && ordered.peekReport().deltaGoodPostureSec == nil, "deltas advance only after acknowledgement")
    let firstReport = ordered.peekReport()
    let retriedReport = ordered.peekReport()
    expect(firstReport.reportId != nil && firstReport.reportId == retriedReport.reportId, "retries of one batch keep the same reportId")
    expect(firstReport.reportSeq == retriedReport.reportSeq && firstReport.captureEpoch == retriedReport.captureEpoch, "retries keep reportSeq and captureEpoch")
    let reportJSON = String(data: try! JSONEncoder().encode(firstReport), encoding: .utf8) ?? ""
    expect(reportJSON.contains("\"reportId\":\"\(firstReport.reportId ?? "")\""), "engine reports encode reportId")
    expect(reportJSON.contains("\"reportSeq\":\(firstReport.reportSeq ?? -1)"), "engine reports encode reportSeq")
    expect(reportJSON.contains("\"captureEpoch\":\(firstReport.captureEpoch ?? -1)"), "engine reports encode captureEpoch")
    let decodedReport = try! JSONDecoder().decode(VisionStateReportRequest.self, from: Data(reportJSON.utf8))
    expect(decodedReport.reportId == firstReport.reportId && decodedReport.reportSeq == firstReport.reportSeq, "report identity round-trips")
    expect(decodedReport.captureEpoch == firstReport.captureEpoch, "captureEpoch round-trips")
    ordered.acknowledge(firstReport)
    let nextBatch = ordered.peekReport()
    expect(nextBatch.reportId != firstReport.reportId, "a 2xx ack starts a new reportId")
    let epochBeforePause = ordered.peekReport().captureEpoch
    _ = ordered.pause(minutes: 10, at: t0.addingTimeInterval(5))
    expect((ordered.peekReport().captureEpoch ?? 0) > (epochBeforePause ?? 0), "pause starts a new capture epoch")
    _ = ordered.resume(at: t0.addingTimeInterval(6))
    let calibrationAnchor = Date(timeIntervalSince1970: 1_700_000_100)
    _ = ordered.beginCalibration(target: .computer, at: calibrationAnchor)
    expect(ordered.peekReport().calibrationId == nil, "calibration leaves calibrationId nil unless server UUID is bound")

    var retained = activeEngine(.homework, at: t0)
    _ = retained.beginCalibration(target: .homework, at: t0)
    for index in 0..<5 {
        _ = retained.ingest(visionFrame(at: t0.addingTimeInterval(Double(index) * 0.5)))
    }
    _ = retained.ingest(visionFrame(at: t0.addingTimeInterval(3)))
    expect(retained.peekReport().completedCalibration?.mode == .homework, "the baseline is waiting to be reported")
    expect(retained.peekReport().completedCalibration?.mode == .homework, "peeking does not drop the baseline")
    _ = retained.setMode(.computer, at: t0.addingTimeInterval(4))
    expect(retained.stashedReport(for: .homework)?.completedCalibration?.mode == .homework, "the baseline moves with the previous mode")
    expect(retained.peekReport().completedCalibration == nil, "the new mode does not steal the previous baseline")
    expect(retained.stashedReport(for: .homework)?.completedCalibration != nil, "the stash survives until a 2xx acknowledgement")
    retained.acknowledge(retained.stashedReport(for: .homework)!)
    expect(retained.stashedReport(for: .homework) == nil, "acknowledgement clears the stashed baseline")
    let modeGate = VisionControlGate()
    let computerEpoch = modeGate.begin(.setMode(.computer))
    expect(!modeGate.canReport(engineMode: .computer), "state reports wait until the mode POST is acknowledged")
    modeGate.complete(epoch: computerEpoch, kind: .setMode(.computer), succeeded: true)
    expect(modeGate.canReport(engineMode: .computer), "a 2xx mode POST releases state reports")
    expect(!modeGate.canReport(engineMode: .homework), "a report for a different mode is still withheld")

    var presentEngine = activeEngine(.computer, at: t0)
    var seatedAt = t0
    for _ in 0..<3 {
        seatedAt = seatedAt.addingTimeInterval(0.5)
        _ = presentEngine.ingest(visionFrame(at: seatedAt, posture: postureSample(ratio: 0.40)))
    }
    expect(presentEngine.presence == .present && presentEngine.activeIssue == .headLow, "the sitter is present with a low head")
    let missingSkeleton = VisionFrameObservation(
        at: seatedAt.addingTimeInterval(0.5),
        lumaMean: 0.45,
        lumaStdDev: 0.12,
        personDetected: true,
        posture: nil
    )
    _ = presentEngine.ingest(missingSkeleton)
    expect(presentEngine.presence == .present && presentEngine.activeIssue == nil && presentEngine.postureState == .unknown, "a missing skeleton clears the posture timer")
    let resumedIssue = seatedAt.addingTimeInterval(12)
    _ = presentEngine.ingest(visionFrame(at: resumedIssue, posture: postureSample(ratio: 0.40)))
    expect(presentEngine.activeAlert == nil, "the posture timer starts over after a missing skeleton")
    _ = presentEngine.ingest(visionFrame(at: resumedIssue.addingTimeInterval(12), posture: postureSample(ratio: 0.40)))
    expect(presentEngine.activeAlert?.issue == .headLow, "the restarted posture timer can still alert")
    expect(presentEngine.peekReport().alertEvent?.issue == .headLow, "the alert is included in the pending report")
    expect(presentEngine.peekReport().alertEvent?.issue == .headLow, "a failed report keeps the alert")

    let failedFrame = VisionFrameAnalysis.failed(at: resumedIssue.addingTimeInterval(13))
    _ = presentEngine.ingest(failedFrame)
    expect(presentEngine.presence == .unknown, "a failed analysis does not stay present")
    expect(presentEngine.runtimeState != .occluded, "a failed analysis is not occlusion")
    _ = presentEngine.ingest(VisionFrameAnalysis.failed(at: resumedIssue.addingTimeInterval(40)))
    expect(presentEngine.presence == .unknown, "repeated analysis failures stay unknown")

    var occludedAlert = activeEngine(.computer, at: t0)
    var occludedAt = t0
    for _ in 0..<3 {
        occludedAt = occludedAt.addingTimeInterval(0.5)
        _ = occludedAlert.ingest(visionFrame(at: occludedAt, posture: postureSample(ratio: 0.40)))
    }
    occludedAt = occludedAt.addingTimeInterval(12)
    _ = occludedAlert.ingest(visionFrame(at: occludedAt, posture: postureSample(ratio: 0.40)))
    let queuedReport = occludedAlert.peekReport()
    let queuedAlert = queuedReport.alertEvent
    expect(queuedAlert?.issue == .headLow, "the posture alert is waiting for acknowledgement")
    for _ in 0..<3 {
        occludedAt = occludedAt.addingTimeInterval(0.2)
        _ = occludedAlert.ingest(visionFrame(at: occludedAt, mean: 0, stdDev: 0, person: false, posture: nil))
    }
    expect(occludedAlert.runtimeState == .occluded, "covering the lens occludes after an alert")
    let occludedPayload = occludedAlert.peekReport()
    expect(occludedPayload.alertEvent == nil && occludedPayload.deltaPresentSec == nil, "occluded report withholds pending alert and deltas so server ack cannot drop them")
    occludedAlert.acknowledge(occludedPayload)
    occludedAt = occludedAt.addingTimeInterval(0.5)
    _ = occludedAlert.ingest(visionFrame(at: occludedAt))
    expect(occludedAlert.runtimeState == .active, "uncovering the lens resumes active state")
    let resumedReport = occludedAlert.peekReport()
    expect(resumedReport.alertEvent == queuedAlert, "occlusion keeps an unacknowledged alert queued until an active report succeeds")
    expect(resumedReport.reportId == queuedReport.reportId, "resumed report preserves reportId for server deduplication")
    expect((resumedReport.reportSeq ?? 0) > (occludedPayload.reportSeq ?? 0), "resumed report advances reportSeq past the occluded report so server never rejects it as stale")

    var darkEngine = activeEngine(.computer, at: t0)
    var darkAt = t0
    for _ in 0..<3 {
        darkAt = darkAt.addingTimeInterval(0.5)
        _ = darkEngine.ingest(visionFrame(at: darkAt))
    }
    let staleAt = darkAt.addingTimeInterval(VisionSampling.staleAfter(0.5))
    expect(darkEngine.tick(at: staleAt).changed, "a silent camera becomes stale")
    expect(darkEngine.runtimeState == .deviceMissing && darkEngine.reason == "摄像头无画面", "stale frames are device_missing")
    expect(darkEngine.presence == .unknown, "stale frames clear presence")
    let frozenSeated = darkEngine.seatedSeconds
    _ = darkEngine.tick(at: staleAt.addingTimeInterval(30))
    expect(darkEngine.seatedSeconds == frozenSeated && darkEngine.presence == .unknown, "stale time does not extend seated or away timers")
    _ = darkEngine.ingest(visionFrame(at: staleAt.addingTimeInterval(31)))
    expect(darkEngine.runtimeState == .active && darkEngine.reason == nil, "a new frame leaves the stale state")

    var removed = activeEngine(.computer, at: t0)
    var removedAt = t0
    for _ in 0..<3 {
        removedAt = removedAt.addingTimeInterval(0.5)
        _ = removed.ingest(visionFrame(at: removedAt))
    }
    let seatedBeforeRemoval = removed.seatedSeconds
    removed.noteDeviceDisconnected(at: removedAt.addingTimeInterval(1))
    expect(removed.runtimeState == .deviceMissing && removed.reason == "未找到摄像头", "unplugging the camera is device_missing")
    expect(removed.presence == .unknown, "a disconnected camera has unknown presence")
    _ = removed.tick(at: removedAt.addingTimeInterval(40))
    expect(removed.seatedSeconds == seatedBeforeRemoval, "disconnect freezes seated time")
    _ = removed.ingest(visionFrame(at: removedAt.addingTimeInterval(41)))
    expect(removed.runtimeState == .deviceMissing && removed.reason == "未找到摄像头", "a late frame does not revive a disconnected camera")
    var awayReset = activeEngine(.computer, at: t0)
    var awayAt = t0
    for _ in 0..<3 {
        awayAt = awayAt.addingTimeInterval(0.5)
        _ = awayReset.ingest(visionFrame(at: awayAt))
    }
    awayAt = awayAt.addingTimeInterval(30)
    _ = awayReset.ingest(visionFrame(at: awayAt))
    expect((awayReset.peekReport().deltaPresentSec ?? 0) > 0, "seated time is waiting to be reported")
    awayAt = awayAt.addingTimeInterval(1)
    _ = awayReset.ingest(visionFrame(at: awayAt, person: false, posture: nil))
    awayAt = awayAt.addingTimeInterval(25)
    _ = awayReset.ingest(visionFrame(at: awayAt, person: false, posture: nil))
    expect(awayReset.presence == .away, "the sitter is away before the reset window")
    let cumulativeBeforeAway = awayReset.cumulativePresentSeconds
    let cumulativeGoodBeforeAway = awayReset.cumulativeGoodPostureSeconds
    let firstUnacked = awayReset.peekReport()
    let unsentBeforeAway = firstUnacked.deltaPresentSec
    for _ in 0..<6 {
        awayAt = awayAt.addingTimeInterval(20)
        _ = awayReset.ingest(visionFrame(at: awayAt, person: false, posture: nil))
    }
    expect(awayReset.seatedSeconds == 0, "two minutes away resets the display timer")
    expect(awayReset.cumulativePresentSeconds == cumulativeBeforeAway, "away reset does not wipe cumulative present seconds")
    expect(awayReset.cumulativeGoodPostureSeconds == cumulativeGoodBeforeAway, "away reset does not wipe cumulative good-posture seconds")
    expect(awayReset.peekReport().deltaPresentSec == unsentBeforeAway, "away reset does not drop unsent deltas")
    for _ in 0..<3 {
        awayAt = awayAt.addingTimeInterval(0.5)
        _ = awayReset.ingest(visionFrame(at: awayAt))
    }
    awayAt = awayAt.addingTimeInterval(10)
    _ = awayReset.ingest(visionFrame(at: awayAt))
    let retriedBatch = awayReset.peekReport()
    expect(retriedBatch.reportId == firstUnacked.reportId && retriedBatch.deltaPresentSec == unsentBeforeAway, "unacknowledged retry keeps stable reportId and frozen delta so lost responses never double-count")
    awayReset.acknowledge(retriedBatch)
    let postAwayBatch = awayReset.peekReport()
    expect(postAwayBatch.reportId != firstUnacked.reportId && (postAwayBatch.deltaPresentSec ?? 0) >= 10, "seconds after an away reset still produce deltas on the next batch")
    removed.noteCaptureStopped(at: removedAt.addingTimeInterval(42))
    expect(removed.reason == "未找到摄像头", "a later stop does not hide the disconnect")

    var denied = VisionEngine()
    denied.notePermission(.denied)
    _ = denied.setMode(.computer, at: t0)
    expect(denied.runtimeState == .permissionDenied, "denied permission does not remain starting")
    _ = denied.resume(at: t0.addingTimeInterval(1))
    expect(denied.runtimeState == .permissionDenied, "resume rechecks a denied camera")
    denied.notePermission(.restricted)
    expect(denied.runtimeState == .permissionDenied, "restricted permission stays denied")
    denied.notePermission(.granted)
    expect(denied.runtimeState == .starting, "granting permission returns to starting")

    var interrupted = activeEngine(.computer, at: t0)
    var interruptedAt = t0
    for _ in 0..<3 {
        interruptedAt = interruptedAt.addingTimeInterval(0.5)
        _ = interrupted.ingest(visionFrame(at: interruptedAt))
    }
    interrupted.noteSessionInterrupted(at: interruptedAt.addingTimeInterval(1))
    expect(interrupted.runtimeState == .error && interrupted.reason == "摄像头被中断", "session interruption is an error")
    expect(interrupted.presence == .unknown, "interruption clears presence")
    let interruptedSeated = interrupted.seatedSeconds
    _ = interrupted.tick(at: interruptedAt.addingTimeInterval(20))
    expect(interrupted.seatedSeconds == interruptedSeated, "interruption freezes seated time")
    interrupted.noteSessionInterruptionEnded(at: interruptedAt.addingTimeInterval(21))
    expect(interrupted.runtimeState == .starting, "the session restarts after interruption")
    interrupted.noteCaptureStopped(at: interruptedAt.addingTimeInterval(22))
    expect(interrupted.runtimeState == .error && interrupted.reason == "摄像头已停止", "a stopped capture is recorded")
    expect(interrupted.presence == .unknown, "a stopped capture clears presence")

    let blockedStart = VisionSessionDouble()
    let blockedToken = blockedStart.enqueueStart()
    blockedStart.enqueueFrame(capturedAt: blockedToken)
    blockedStart.enqueueStop()
    blockedStart.enqueueFrame(capturedAt: blockedToken)
    expect(
        blockedStart.drain() == ["drop-start", "drop-frame", "stop", "drop-frame"],
        "a stop cancels a queued start and its frames"
    )
    let restarted = VisionSessionDouble()
    restarted.enqueueStop()
    let liveToken = restarted.enqueueStart()
    restarted.enqueueFrame(capturedAt: liveToken)
    restarted.enqueueFrame(capturedAt: liveToken &- 1)
    expect(
        restarted.drain() == ["stop", "start", "frame", "drop-frame"],
        "only the generation that is current after stop can start and emit frames"
    )
    let handoff = VisionCaptureDelivery()
    let staleGeneration = handoff.start()
    handoff.enqueue(generation: staleGeneration, name: "onRunning")
    handoff.enqueue(generation: staleGeneration, name: "onFrame")
    handoff.stopOrSwitchMode()
    handoff.drainMain()
    expect(handoff.applied.isEmpty, "a queued main-actor callback from an older generation is ignored after stop")
    let idleCapture = VisionCaptureDelivery()
    idleCapture.reconcileWhileOff()
    idleCapture.reconcileWhileOff()
    idleCapture.reconcileWhileOff()
    expect(idleCapture.stoppedCallbacks == 0 && idleCapture.statePosts == 0, "repeated teardown while off emits no callbacks or state posts")
    _ = idleCapture.start()
    idleCapture.reconcileWhileOff()
    expect(idleCapture.stoppedCallbacks == 1 && idleCapture.statePosts == 1, "the first teardown of a live capture emits one stop")
    idleCapture.reconcileWhileOff()
    idleCapture.reconcileWhileOff()
    expect(idleCapture.stoppedCallbacks == 1 && idleCapture.statePosts == 1, "further reconciles while off add no callbacks or state posts")
    expect(VisionDeviceRecovery.interval == 10, "a missing camera is rediscovered on a 10s bound")
    expect(
        VisionDeviceRecovery.shouldReconcile(mode: .computer, runtimeState: .deviceMissing, secondsSinceLastAttempt: 10, deviceConnected: false),
        "device_missing retries after 10 seconds"
    )
    expect(
        !VisionDeviceRecovery.shouldReconcile(mode: .computer, runtimeState: .deviceMissing, secondsSinceLastAttempt: 9, deviceConnected: false),
        "device_missing does not rediscover early"
    )
    expect(
        VisionDeviceRecovery.shouldReconcile(mode: .computer, runtimeState: .deviceMissing, secondsSinceLastAttempt: 0, deviceConnected: true),
        "plugging a camera back in reconciles immediately"
    )
    expect(
        !VisionDeviceRecovery.shouldReconcile(mode: .off, runtimeState: .deviceMissing, secondsSinceLastAttempt: 30, deviceConnected: true),
        "off does not rediscover a camera"
    )
    expect(!VisionCaptureTeardown.shouldEmitStopped(wasRunning: false), "an idle teardown emits nothing")
    expect(VisionCaptureTeardown.shouldEmitStopped(wasRunning: true), "a live teardown emits one stop")

    let homeYunxi = try! JSONDecoder().decode(
        VoiceTurnResponse.self,
        from: Data(#"{"ok":true,"replyText":"好","speechText":"到家了","roleVoice":"zh-CN-YunxiNeural","turn":{"presentation":{"role":"home"}}}"#.utf8)
    )
    expect(homeYunxi.roleVoice == "zh-CN-YunxiNeural" && homeYunxi.turn?.presentation?.role == .home, "home role decodes beside the Yunxi voice")
    expect(
        !VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: homeYunxi.turn?.presentation?.role, hasVisionCommand: false),
        "homework does not mute Yunxi when the role is home"
    )
    let workXiaoxiao = try! JSONDecoder().decode(
        VoiceTurnResponse.self,
        from: Data(#"{"ok":true,"replyText":"好","speechText":"开始工作","roleVoice":"zh-CN-XiaoxiaoNeural","turn":{"presentation":{"role":"work"}}}"#.utf8)
    )
    expect(
        VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, role: workXiaoxiao.turn?.presentation?.role, hasVisionCommand: false),
        "homework mutes a work-role reply whatever the voice"
    )
    let brokenRole = try! JSONDecoder().decode(
        VoiceTurnResponse.self,
        from: Data(#"{"ok":true,"replyText":"好","speechText":"好","turn":{"presentation":{"role":"nope"}}}"#.utf8)
    )
    expect(brokenRole.ok && brokenRole.speechText == "好" && brokenRole.turn?.presentation == nil, "a bad role does not fail the voice turn")

    let openHand = pose(openPalmRelative)
    let okHand = pose(okSignRelative)
    let quietHand = pose(quietFingerRelative)
    let victoryHand = pose(victoryRelative)
    let fistHand = pose(fistRelative)
    expect(VisionGestureClassifier.classify(openHand, signs: [])?.kind == .openPalm, "open palm is classified from 21 points")
    expect(VisionGestureClassifier.classify(openHand, signs: [])?.label == "✋ 摊掌", "open palm label")
    expect(VisionGestureClassifier.classify(openHand, signs: [])?.action == .stopAlarmOrSpeech, "open palm stops alarm or speech")
    expect(VisionGestureClassifier.classify(okHand, signs: [])?.kind == .okSign, "OK sign is classified from 21 points")
    expect(VisionGestureClassifier.classify(okHand, signs: [])?.label == "👌 OK", "OK label")
    expect(VisionGestureClassifier.classify(okHand, signs: [])?.action == .ackAlert, "OK acknowledges an alert")
    expect(VisionGestureClassifier.classify(quietHand, signs: [])?.kind == .quietFinger, "quiet finger is classified from 21 points")
    expect(VisionGestureClassifier.classify(quietHand, signs: [])?.label == "☝️ 单指", "quiet finger label")
    expect(VisionGestureClassifier.classify(quietHand, signs: [])?.action == .muteOrPause, "quiet finger mutes or pauses")
    expect(VisionGestureClassifier.classify(victoryHand, signs: [])?.kind == .victory, "victory is classified from 21 points")
    expect(VisionGestureClassifier.classify(victoryHand, signs: [])?.label == "✌️ 比耶", "victory label")
    expect(VisionGestureClassifier.classify(victoryHand, signs: [])?.action == .switchPanelOrProgress, "victory switches panel or speaks progress")
    expect(VisionGestureClassifier.classify(fistHand, signs: []) == nil, "a closed fist is not a built-in gesture")

    let near = encodeTemplateVector(pose(openPalmRelative, x: 0.30, y: 0.40, scale: 0.10))
    let far = encodeTemplateVector(pose(openPalmRelative, x: 0.62, y: 0.70, scale: 0.18))
    expect(near?.count == 42 && far?.count == 42, "a hand encodes to 42 floats")
    if let near, let far, let score = VisionCustomSignMatcher.cosine(near, far) {
        expect(score > 0.999, "the template is invariant to translation and scale")
    } else {
        expect(false, "translated hands still encode")
    }
    expect(encodeTemplateVector(pose(openPalmRelative, scale: 0.01)) == nil, "a tiny palm does not encode")
    var brokenPoints = openHand.points
    brokenPoints[4] = VisionHandLandmark(x: .nan, y: 0.5, confidence: 1)
    expect(encodeTemplateVector(VisionHandSample(points: brokenPoints)!) == nil, "a non-finite landmark does not encode")
    let negated = (near ?? []).map { -$0 }
    expect((VisionCustomSignMatcher.cosine(near ?? [], negated) ?? 1) < 0.92, "an inverted vector is below the custom-sign threshold")
    var overflowSeed = 5.0
    var overflowVector: [Double] = []
    overflowVector.reserveCapacity(42)
    for _ in 0..<42 {
        overflowSeed = (overflowSeed * 1.7 + 0.13).truncatingRemainder(dividingBy: 3.5) - 1.2
        overflowVector.append(overflowSeed)
    }
    expect(
        VisionCustomSignMatcher.cosine(overflowVector, overflowVector) == 1,
        "a self-match of 1.0000000000000002 clamps into [-1, 1]"
    )

    let customPhrase = VisionCustomSignPhrase(
        id: "sign-water",
        name: "喝水",
        phrase: "该喝水了",
        action: .speakPhrase,
        templateVector: encodeTemplateVector(fistHand) ?? [],
        enabled: true,
        createdAt: "2026-12-06T00:00:00.000Z",
        updatedAt: "2026-12-06T00:00:00.000Z"
    )
    let matched = VisionCustomSignMatcher.match(vector: encodeTemplateVector(pose(fistRelative, x: 0.2, y: 0.6, scale: 0.16)) ?? [], signs: [customPhrase])
    expect(matched?.sign.id == "sign-water" && (matched?.similarity ?? 0) >= 0.92, "a matching custom sign clears 0.92")
    expect(VisionCustomSignMatcher.match(vector: negated, signs: [customPhrase]) == nil, "a vector under 0.92 does not match")
    var disabled = customPhrase
    disabled.enabled = false
    expect(VisionCustomSignMatcher.match(vector: encodeTemplateVector(fistHand) ?? [], signs: [disabled]) == nil, "a disabled sign is ignored")
    expect(VisionGestureClassifier.classify(openHand, signs: [customPhrase])?.kind == .openPalm, "a built-in pose wins over a custom sign")
    let matchedFist = VisionGestureClassifier.classify(fistHand, signs: [customPhrase])
    expect(matchedFist?.kind == .customSign, "a fist matches its custom-sign template")
    expect(
        (matchedFist?.confidence ?? -1) >= 0 && (matchedFist?.confidence ?? 2) <= 1,
        "custom-sign confidence stays inside [0, 1]"
    )

    let handOff = VisionFramePlan.resolve(detailed: true, runHandPose: false, runBodyPose: true)
    expect(!handOff.hand && handOff.body, "hand pose stays off unless the frame plan asks for it")
    let handOn = VisionFramePlan.resolve(detailed: true, runHandPose: true, runBodyPose: false)
    expect(handOn.hand && !handOn.body && !handOn.face, "a hand frame can skip body pose")
    let awayPlan = VisionFramePlan.resolve(detailed: false, runHandPose: true, runBodyPose: true)
    expect(!awayPlan.hand && !awayPlan.body, "a non-detailed frame does not run hand pose")
    expect(
        !VisionFramePlan.shouldRunHandPose(runtimeState: .active, presence: .present, gesturesEnabled: false, signRecording: false),
        "gestures off does not request hand pose"
    )
    expect(
        VisionFramePlan.shouldRunHandPose(runtimeState: .active, presence: .present, gesturesEnabled: false, signRecording: true),
        "recording a sign requests hand pose"
    )

    func hold(
        _ engine: inout VisionEngine,
        hand: VisionHandSample,
        from start: Date,
        until offset: TimeInterval,
        step: TimeInterval = 0.2
    ) -> VisionEngineEffect {
        var effect = VisionEngineEffect.none
        var cursor = 0.0
        while cursor + 0.000_001 < offset {
            effect = engine.ingest(visionFrame(at: start.addingTimeInterval(cursor), hand: hand))
            if effect.gesture != nil { return effect }
            cursor += step
        }
        return engine.ingest(visionFrame(at: start.addingTimeInterval(offset), hand: hand))
    }

    var (openEngine, openAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    expect(openEngine.presence == .present && openEngine.samplingInterval == 0.125, "a present gesture session samples at 8 fps")
    expect(openEngine.shouldRunHandPose, "hand pose runs while gestures are on and someone is present")
    let openStart = openAt.addingTimeInterval(0.2)
    let openEarly = hold(&openEngine, hand: openHand, from: openStart, until: 0.6)
    expect(openEarly.gesture == nil, "open palm held under 0.7s does not fire")
    let openFire = openEngine.ingest(visionFrame(at: openStart.addingTimeInterval(0.7), hand: openHand))
    expect(openFire.gesture?.kind == .openPalm && openFire.gestureSideEffect == .stopAlarmAndSpeech, "open palm fires once at 0.7s")
    let openID = openFire.gesture?.id
    var openRepeated = false
    for offset in [0.9, 1.3, 1.9, 2.5, 3.2] {
        let later = openEngine.ingest(visionFrame(at: openStart.addingTimeInterval(offset), hand: openHand))
        if later.gesture != nil || openEngine.lastGesture?.id != openID { openRepeated = true }
    }
    expect(!openRepeated, "holding an open palm does not fire again after the cooldown")

    var (victoryEngine, victoryAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let victoryStart = victoryAt.addingTimeInterval(0.2)
    let victoryEarly = hold(&victoryEngine, hand: victoryHand, from: victoryStart, until: 0.7)
    expect(victoryEarly.gesture == nil, "victory held under 0.8s does not fire")
    let victoryFire = victoryEngine.ingest(visionFrame(at: victoryStart.addingTimeInterval(0.8), hand: victoryHand))
    expect(
        victoryFire.gesture?.kind == .victory && victoryFire.gestureSideEffect == nil,
        "computer victory only reports a panel switch"
    )

    var (quietEngine, quietAt) = presentGestureEngine(.homework, at: t0, gestures: true)
    let quietStart = quietAt.addingTimeInterval(0.2)
    let quietEarly = hold(&quietEngine, hand: quietHand, from: quietStart, until: 0.7)
    expect(quietEarly.gesture == nil, "quiet finger held under 0.8s does not fire")
    let quietFire = quietEngine.ingest(visionFrame(at: quietStart.addingTimeInterval(0.8), hand: quietHand))
    expect(quietFire.gesture?.kind == .quietFinger, "homework quiet finger fires at 0.8s")
    expect(quietFire.gestureSideEffect == nil, "homework quiet finger does not emit a separate pause POST")
    expect(quietFire.voicePrompt == "已暂停检测5分钟。", "homework quiet finger confirms the local pause")
    expect(quietEngine.isPaused && quietEngine.pauseUntil != nil, "the pause is stored locally")
    let quietReport = quietEngine.peekReport()
    expect(quietReport.mode == .homework, "homework quiet finger reports homework mode")
    expect(quietReport.runtimeState == .active, "homework quiet finger is reported while runtime is still active")
    expect(quietReport.presence == .present, "homework quiet finger is reported while the student is present")
    expect(quietReport.pauseUntil == nil, "homework quiet finger does not mark the report paused")
    expect(quietReport.gestureEvent?.kind == .quietFinger, "the active report still carries quiet finger")
    let quietRetry = quietEngine.peekReport()
    expect(
        quietRetry.runtimeState == .active && quietRetry.pauseUntil == nil && quietRetry.gestureEvent?.kind == .quietFinger,
        "retrying the quiet-finger report stays active and unpaused"
    )

    var (progressEngine, progressAt) = presentGestureEngine(.homework, at: t0, gestures: true)
    let progressStart = progressAt.addingTimeInterval(0.2)
    _ = hold(&progressEngine, hand: victoryHand, from: progressStart, until: 0.6)
    let progressFire = progressEngine.ingest(visionFrame(at: progressStart.addingTimeInterval(0.8), hand: victoryHand))
    if case .speak(let text) = progressFire.gestureSideEffect {
        expect(text.contains("已学习") && text.contains("休息"), "homework victory speaks study progress")
    } else {
        expect(false, "homework victory speaks study progress")
    }

    var (bottomEngine, bottomAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let lowHand = pose(openPalmRelative, y: 0.02)
    let bottomFire = hold(&bottomEngine, hand: lowHand, from: bottomAt.addingTimeInterval(0.2), until: 1.0, step: 0.2)
    expect(bottomFire.gesture == nil && bottomEngine.lastGesture == nil, "a hand in the writing band does not trigger")

    var (movingEngine, movingAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    var moved = false
    let moveStart = movingAt.addingTimeInterval(0.2)
    for index in 0..<10 {
        let hand = pose(openPalmRelative, x: 0.30 + Double(index) * 0.08, y: 0.50)
        let effect = movingEngine.ingest(visionFrame(at: moveStart.addingTimeInterval(Double(index) * 0.1), hand: hand))
        if effect.gesture != nil { moved = true }
    }
    expect(!moved && movingEngine.lastGesture == nil, "a fast-moving wrist does not trigger")

    var (disabledEngine, disabledAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    let disabledFire = hold(&disabledEngine, hand: openHand, from: disabledAt.addingTimeInterval(0.2), until: 1.0)
    expect(disabledFire.gesture == nil && disabledEngine.lastGesture == nil, "gestures off runs zero gestures")
    expect(!disabledEngine.shouldRunHandPose && disabledEngine.samplingInterval == 0.5, "gestures off keeps posture sampling and skips hand pose")

    var (customEngine, customAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    customEngine.replaceCustomSigns([customPhrase])
    let customStart = customAt.addingTimeInterval(0.2)
    let customEarly = hold(&customEngine, hand: pose(fistRelative, x: 0.25, y: 0.62, scale: 0.16), from: customStart, until: 0.7)
    expect(customEarly.gesture == nil, "a custom sign held under 0.8s does not fire")
    let customFire = customEngine.ingest(visionFrame(
        at: customStart.addingTimeInterval(0.8),
        hand: pose(fistRelative, x: 0.25, y: 0.62, scale: 0.16)
    ))
    expect(customFire.gesture?.kind == .customSign && customFire.gesture?.customSignId == "sign-water", "the custom sign fires at 0.8s")
    expect(customFire.gesture?.phrase == "该喝水了" && customFire.gesture?.action == .speakPhrase, "the custom sign keeps its phrase and action")
    expect(customFire.gestureSideEffect == .speak("该喝水了"), "a speak-phrase sign is spoken locally")
    var disabledPhrase = customPhrase
    disabledPhrase.enabled = false
    disabledPhrase.id = "sign-off"
    customEngine.replaceCustomSigns([disabledPhrase])
    let ignoredFire = hold(&customEngine, hand: fistHand, from: customStart.addingTimeInterval(4), until: 1.0)
    expect(ignoredFire.gesture == nil, "a disabled custom sign does not fire")

    var (bannerEngine, bannerAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    var banner = customPhrase
    banner.action = .showDeskBanner
    banner.id = "sign-banner"
    bannerEngine.replaceCustomSigns([banner])
    let bannerFire = hold(&bannerEngine, hand: fistHand, from: bannerAt.addingTimeInterval(0.2), until: 0.8)
    expect(bannerFire.gesture?.action == .showDeskBanner && bannerFire.gestureSideEffect == nil, "a banner sign is reported without speech")

    var (recordEngine, recordAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    let recordCommand = VisionCommandEvent(
        id: "rec-1",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: recordAt)
    )
    _ = recordEngine.apply(recordCommand, at: recordAt)
    expect(recordEngine.signRecording?.active == true && recordEngine.signRecording?.totalSec == 2, "record_sign opens a 2 second session")
    expect(recordEngine.signRecording?.recordingId == "rec-1", "record_sign binds the session to command.id")
    expect(recordEngine.samplingInterval == 0.125, "recording raises the frame rate even when gestures are off")
    for step in stride(from: 0, through: 2_000, by: 200) {
        _ = recordEngine.ingest(visionFrame(at: recordAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    let recorded = recordEngine.tick(at: recordAt.addingTimeInterval(2))
    expect(recorded.voicePrompt == nil && recordEngine.signRecording == nil, "a continuous 2 second hold completes the recording")
    expect(recordEngine.reason == nil, "a completed recording is not a camera fault")
    let recordedReport = recordEngine.peekReport()
    expect(recordedReport.completedCustomSign?.name == "喝水", "the completed sign keeps its name")
    expect(recordedReport.completedCustomSign?.phrase == "该喝水了", "the completed sign keeps its phrase")
    expect(recordedReport.completedCustomSign?.templateVector.count == 42, "the completed sign stores a 42-float template")
    let recordedAgain = recordEngine.peekReport()
    expect(recordedAgain.reportId == recordedReport.reportId, "retrying the completed sign keeps the report id")
    expect(recordedAgain.completedCustomSign == recordedReport.completedCustomSign, "retrying the completed sign keeps the template")
    expect(recordedReport.recordingId == "rec-1", "the completed sign keeps its recording id")
    recordEngine.acknowledge(recordedReport)
    let ackedSign = recordEngine.peekReport()
    expect(ackedSign.completedCustomSign == nil && ackedSign.recordingId == nil, "acknowledgement clears the completed sign and recordingId")

    var (failedRecord, failedAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = failedRecord.apply(VisionCommandEvent(
        id: "rec-fail",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: failedAt)
    ), at: failedAt)
    _ = failedRecord.ingest(visionFrame(at: failedAt.addingTimeInterval(0.3), hand: fistHand))
    _ = failedRecord.ingest(visionFrame(at: failedAt.addingTimeInterval(0.6), hand: pose(fistRelative, y: 0.02)))
    let failed = failedRecord.tick(at: failedAt.addingTimeInterval(2))
    expect(failed.voicePrompt == "没有看清手势，请再录一次。", "too few steady frames fail the recording")
    expect(failedRecord.signRecording == nil && failedRecord.peekReport().completedCustomSign == nil, "a failed recording queues no sign")
    expect(failedRecord.reason == nil, "a failed recording does not look like a camera fault")

    var (alertEngine, alertAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    alertAt = alertAt.addingTimeInterval(0.5)
    _ = alertEngine.ingest(visionFrame(at: alertAt, posture: postureSample(ratio: 0.40)))
    alertAt = alertAt.addingTimeInterval(12)
    _ = alertEngine.ingest(visionFrame(at: alertAt, posture: postureSample(ratio: 0.40)))
    expect(alertEngine.activeAlert?.issue == .headLow, "the posture alert is showing before OK")
    let okStart = alertAt.addingTimeInterval(0.2)
    _ = hold(&alertEngine, hand: okHand, from: okStart, until: 0.5)
    let okFire = alertEngine.ingest(visionFrame(at: okStart.addingTimeInterval(0.7), hand: okHand))
    expect(okFire.gesture?.kind == .okSign && alertEngine.activeAlert == nil, "OK clears the local posture alert")
    expect(alertEngine.peekReport().alertEvent?.issue == .headLow, "OK does not drop the unsent alert")
    expect(alertEngine.peekReport().gestureEvent?.action == .ackAlert, "OK is queued on the same report")

    var (occludedGesture, occludedGestureAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let occludedGestureStart = occludedGestureAt.addingTimeInterval(0.2)
    _ = hold(&occludedGesture, hand: openHand, from: occludedGestureStart, until: 0.6)
    _ = occludedGesture.ingest(visionFrame(at: occludedGestureStart.addingTimeInterval(0.7), hand: openHand))
    let queuedGesture = occludedGesture.peekReport()
    expect(queuedGesture.gestureEvent?.kind == .openPalm, "the gesture waits for acknowledgement")
    var coverAt = occludedGestureStart.addingTimeInterval(0.7)
    for _ in 0..<3 {
        coverAt = coverAt.addingTimeInterval(0.2)
        _ = occludedGesture.ingest(visionFrame(at: coverAt, mean: 0, stdDev: 0, person: false, posture: nil))
    }
    expect(occludedGesture.runtimeState == .occluded, "covering the lens occludes after a gesture")
    let coveredPayload = occludedGesture.peekReport()
    expect(coveredPayload.gestureEvent == nil && coveredPayload.deltaPresentSec == nil, "an occluded report withholds the pending gesture")
    occludedGesture.acknowledge(coveredPayload)
    coverAt = coverAt.addingTimeInterval(0.5)
    _ = occludedGesture.ingest(visionFrame(at: coverAt))
    let restoredGesture = occludedGesture.peekReport()
    expect(restoredGesture.gestureEvent == queuedGesture.gestureEvent, "occlusion keeps the unacknowledged gesture")
    expect(restoredGesture.reportId == queuedGesture.reportId, "occlusion keeps the gesture report id")
    expect((restoredGesture.reportSeq ?? 0) > (coveredPayload.reportSeq ?? 0), "the restored gesture advances past the occluded report")

    let gestureBody = String(data: try! JSONEncoder().encode(queuedGesture), encoding: .utf8) ?? ""
    let decodedGesture = try! JSONDecoder().decode(VisionStateReportRequest.self, from: Data(gestureBody.utf8))
    expect(decodedGesture.gestureEvent?.kind == .openPalm, "gestureEvent round-trips")
    expect(decodedGesture.gestureEvent?.id == queuedGesture.gestureEvent?.id, "gestureEvent keeps its id")
    expect(decodedGesture.gestureEvent?.action == .stopAlarmOrSpeech, "gestureEvent keeps its action")
    expect(!gestureBody.contains("expiresAt") && !gestureBody.contains("\"image\"") && !gestureBody.contains("pixel"), "a gesture report has no expiry and no image")
    let recordedBody = String(data: try! JSONEncoder().encode(recordedReport), encoding: .utf8) ?? ""
    let decodedRecord = try! JSONDecoder().decode(VisionStateReportRequest.self, from: Data(recordedBody.utf8))
    expect(decodedRecord.completedCustomSign?.templateVector.count == 42, "completedCustomSign round-trips")
    expect(!recordedBody.contains("\"image\""), "a completed sign report has no image")
    let recordJSON = try! JSONDecoder().decode(
        VisionCommandEvent.self,
        from: Data(#"{"id":"r1","action":"record_sign","signRecord":{"name":"喝水","phrase":"该喝水了","action":"speak_phrase"},"issuedAt":"2026-12-06T00:00:00.000Z"}"#.utf8)
    )
    expect(recordJSON.action == .recordSign && recordJSON.signRecord?.phrase == "该喝水了", "record_sign JSON round-trips")

    var (keptSigns, _) = presentGestureEngine(.computer, at: t0, gestures: true)
    keptSigns.replaceCustomSigns([customPhrase])
    let signGate = VisionControlGate()
    let missingSigns = visionSnapshot(mode: .computer, lastUpdatedAt: "2026-12-06T00:00:00.000Z")
    _ = signGate.apply(snapshot: missingSigns, requestedAt: signGate.epoch, to: &keptSigns, at: t0)
    expect(keptSigns.customSigns.count == 1, "a snapshot without customSigns keeps the local phrases")
    var clearedSigns = missingSigns
    clearedSigns.customSigns = []
    _ = signGate.apply(snapshot: clearedSigns, requestedAt: signGate.epoch, to: &keptSigns, at: t0.addingTimeInterval(1))
    expect(keptSigns.customSigns.isEmpty, "an empty customSigns array clears the local phrases")
    let staleRecord = VisionCommandEvent(
        id: "old-record",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: "2026-12-05T00:00:00.000Z"
    )
    expect(signGate.apply(command: staleRecord, to: &keptSigns, at: t0.addingTimeInterval(2)), "record_sign is not dropped for an older issuedAt")
    expect(keptSigns.signRecording?.name == "喝水", "the older record_sign still starts")

    var (postureEngine, postureAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    postureAt = postureAt.addingTimeInterval(0.5)
    _ = postureEngine.ingest(visionFrame(at: postureAt, posture: postureSample(ratio: 0.40)))
    expect(postureEngine.activeIssue == .headLow, "gesture mode still tracks a low head")
    _ = postureEngine.ingest(visionFrame(
        at: postureAt.addingTimeInterval(0.2),
        posture: postureSample(),
        bodyPoseEvaluated: false
    ))
    expect(postureEngine.activeIssue == .headLow, "a skipped body frame does not clear the posture issue")
    _ = postureEngine.ingest(visionFrame(at: postureAt.addingTimeInterval(0.7), posture: postureSample()))
    expect(postureEngine.activeIssue == nil, "the next body frame can clear the posture issue")

    let alreadyOn = openEngine.setGesturesEnabled(true)
    expect(alreadyOn.speech == "手势控制已经开着。" && !alreadyOn.changed, "turning gestures on again is a no-op")
    let turnedOff = openEngine.setGesturesEnabled(false)
    expect(turnedOff.speech == "已关闭手势控制。" && turnedOff.changed, "turning gestures off is announced")
    expect(VisionSpeech.confirmation(for: .setGestures(true), engine: openEngine) == "已打开手势控制。", "the offline confirmation opens gestures")

    expect(!VoiceGestureSilence.postsSeparateReminderAck, "open palm does not POST /api/v1/voice/reminders/ack-all")
    expect(VisionStateDelivery.classify(statusCode: 400, reason: "invalid_vision_state") == .permanentRejection, "HTTP 400 drops the rejected vision payload")
    expect(VisionStateDelivery.classify(statusCode: 409, reason: "mode_mismatch") == .permanentRejection, "HTTP 409 drops the rejected vision payload")
    expect(VisionStateDelivery.classify(statusCode: 422, reason: nil) == .permanentRejection, "HTTP 422 drops the rejected vision payload")
    expect(VisionStateDelivery.classify(statusCode: 401, reason: nil) == .retryable, "HTTP 401 keeps the payload for retry")
    expect(VisionStateDelivery.classify(statusCode: 403, reason: "origin_rejected") == .retryable, "HTTP 403 keeps the payload for retry")
    expect(VisionStateDelivery.classify(statusCode: 429, reason: nil) == .retryable, "HTTP 429 keeps the payload for retry")
    expect(VisionStateDelivery.classify(statusCode: 503, reason: nil) == .retryable, "HTTP 5xx keeps the payload for retry")
    expect(VisionStateDelivery.classify(statusCode: nil, reason: nil) == .retryable, "a network failure keeps the payload for retry")
    expect(VisionStateDelivery.classify(statusCode: 200, reason: "stale_report") == .retryable, "stale_report stays retryable")
    expect(VisionStateDelivery.classify(statusCode: 200, reason: "stale_pause_report") == .retryable, "stale_pause_report stays retryable")
    expect(VisionStateDelivery.classify(statusCode: 200, reason: nil) == .accepted, "HTTP 200 accepts the vision payload")

    var (rejectEngine, rejectAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    rejectAt = rejectAt.addingTimeInterval(2)
    _ = rejectEngine.ingest(visionFrame(at: rejectAt))
    let rejectStart = rejectAt.addingTimeInterval(0.2)
    _ = hold(&rejectEngine, hand: openHand, from: rejectStart, until: 0.6)
    _ = rejectEngine.ingest(visionFrame(at: rejectStart.addingTimeInterval(0.7), hand: openHand))
    let rejectedReport = rejectEngine.peekReport()
    expect(rejectedReport.gestureEvent?.kind == .openPalm && (rejectedReport.deltaPresentSec ?? 0) > 0, "the rejected report carries a gesture and presence time")
    let rejectedPresent = rejectedReport.deltaPresentSec
    rejectEngine.dropRejectedOneShot(rejectedReport)
    let followed = rejectEngine.peekReport()
    expect(followed.gestureEvent == nil, "a permanent rejection drops the one-shot gesture")
    expect(followed.completedCustomSign == nil, "a permanent rejection drops a completed sign")
    expect(followed.deltaPresentSec == rejectedPresent, "a permanent rejection keeps unsent presence time")
    expect(followed.reportId != rejectedReport.reportId, "the follow-up report is not the rejected payload")

    var (carryEngine, carryAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let carryStart = carryAt.addingTimeInterval(0.2)
    _ = hold(&carryEngine, hand: openHand, from: carryStart, until: 0.6)
    _ = carryEngine.ingest(visionFrame(at: carryStart.addingTimeInterval(0.7), hand: openHand))
    expect(carryEngine.peekReport().gestureEvent?.kind == .openPalm, "the open palm is waiting to be sent")
    _ = carryEngine.setMode(.homework, at: carryStart.addingTimeInterval(1))
    expect(carryEngine.stashedReport(for: .computer)?.gestureEvent == nil, "a mode change does not stash the gesture")
    expect(carryEngine.stashedReport(for: .computer)?.completedCustomSign == nil, "a mode change does not stash a completed sign")
    expect(carryEngine.peekReport().gestureEvent == nil, "the new mode does not replay the gesture")

    var (pauseGesture, pauseGestureAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let pauseGestureStart = pauseGestureAt.addingTimeInterval(0.2)
    _ = hold(&pauseGesture, hand: openHand, from: pauseGestureStart, until: 0.6)
    _ = pauseGesture.ingest(visionFrame(at: pauseGestureStart.addingTimeInterval(0.7), hand: openHand))
    _ = pauseGesture.pause(minutes: 5, at: pauseGestureStart.addingTimeInterval(1))
    expect(pauseGesture.peekReport().gestureEvent == nil, "pausing drops an unsent open palm")
    expect(pauseGesture.isPaused, "the manual pause still takes effect")

    var (epochGesture, epochAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let epochStart = epochAt.addingTimeInterval(0.2)
    _ = hold(&epochGesture, hand: openHand, from: epochStart, until: 0.6)
    _ = epochGesture.ingest(visionFrame(at: epochStart.addingTimeInterval(0.7), hand: openHand))
    _ = epochGesture.beginCalibration(target: .computer, at: epochStart.addingTimeInterval(1))
    expect(epochGesture.peekReport().gestureEvent == nil, "a new capture epoch drops an unsent gesture")

    var offRecord = VisionEngine()
    _ = offRecord.apply(VisionCommandEvent(
        id: "rec-off",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: t0)
    ), at: t0)
    expect(offRecord.signRecording == nil, "record_sign is ignored while vision is off")

    var (pausedRecord, pausedRecordAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = pausedRecord.pause(minutes: 5, at: pausedRecordAt)
    _ = pausedRecord.apply(VisionCommandEvent(
        id: "rec-paused",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: pausedRecordAt)
    ), at: pausedRecordAt)
    expect(pausedRecord.signRecording == nil, "record_sign is ignored while paused")

    var (occludedRecord, occludedRecordAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    var occludedCursor = occludedRecordAt
    for _ in 0..<3 {
        occludedCursor = occludedCursor.addingTimeInterval(0.2)
        _ = occludedRecord.ingest(visionFrame(at: occludedCursor, mean: 0, stdDev: 0, person: false, posture: nil))
    }
    expect(occludedRecord.runtimeState == .occluded, "the lens is covered before record_sign")
    _ = occludedRecord.apply(VisionCommandEvent(
        id: "rec-occluded",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: occludedCursor)
    ), at: occludedCursor)
    expect(occludedRecord.signRecording == nil, "record_sign is ignored while the lens is covered")

    var (deniedRecord, deniedAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    deniedRecord.notePermission(.denied)
    _ = deniedRecord.apply(VisionCommandEvent(
        id: "rec-denied",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: deniedAt)
    ), at: deniedAt)
    expect(deniedRecord.signRecording == nil, "record_sign is ignored without camera permission")

    var (missingRecord, missingAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    missingRecord.noteDeviceDisconnected(at: missingAt)
    _ = missingRecord.apply(VisionCommandEvent(
        id: "rec-missing",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: missingAt)
    ), at: missingAt)
    expect(missingRecord.signRecording == nil, "record_sign is ignored when the camera is missing")

    var (errorRecord, errorAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    errorRecord.noteCaptureFailed("摄像头打开失败")
    _ = errorRecord.apply(VisionCommandEvent(
        id: "rec-error",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: errorAt)
    ), at: errorAt)
    expect(errorRecord.signRecording == nil, "record_sign is ignored when the camera errors")

    var (cancelRecord, cancelAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = cancelRecord.apply(VisionCommandEvent(
        id: "rec-cancel",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: cancelAt)
    ), at: cancelAt)
    _ = cancelRecord.ingest(visionFrame(at: cancelAt.addingTimeInterval(0.1), hand: fistHand))
    expect(cancelRecord.signRecording?.recordingId == "rec-cancel", "recording starts before the lens is covered")
    var cancelCursor = cancelAt.addingTimeInterval(0.1)
    for _ in 0..<3 {
        cancelCursor = cancelCursor.addingTimeInterval(0.2)
        _ = cancelRecord.ingest(visionFrame(at: cancelCursor, mean: 0, stdDev: 0, person: false, posture: nil))
    }
    expect(cancelRecord.runtimeState == .occluded && cancelRecord.signRecording == nil, "covering the lens cancels the recording")
    let cancelTick = cancelRecord.tick(at: cancelCursor.addingTimeInterval(2))
    expect(cancelTick.voicePrompt == nil && cancelRecord.peekReport().completedCustomSign == nil, "an occluded recording does not finish or save a template")
    expect(cancelRecord.peekReport().recordingId == nil, "cancelling a recording clears its recording id")

    var (earlyRecord, earlyAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = earlyRecord.apply(VisionCommandEvent(
        id: "rec-early",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: earlyAt)
    ), at: earlyAt)
    var earlyFailed = false
    for offset in [0.2, 0.6, 1.0, 1.5] {
        let effect = earlyRecord.ingest(visionFrame(at: earlyAt.addingTimeInterval(offset), hand: fistHand))
        if effect.voicePrompt != nil { earlyFailed = true }
    }
    expect(earlyFailed && earlyRecord.signRecording == nil, "four early frames with a gap over 0.4s fail the hold")
    expect(earlyRecord.peekReport().completedCustomSign == nil, "an interrupted hold does not save a template")

    var (shiftRecord, shiftAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = shiftRecord.apply(VisionCommandEvent(
        id: "rec-shift",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: shiftAt)
    ), at: shiftAt)
    let invertedFist = pose(fistRelative.map { (-$0.0, -$0.1) })
    let fistVector = encodeTemplateVector(fistHand)
    let invertedVector = encodeTemplateVector(invertedFist)
    expect((VisionCustomSignMatcher.cosine(fistVector ?? [], invertedVector ?? []) ?? 1) < VisionSignRecordingSession.minPoseCosine, "an inverted fist is a different pose from the recorded fist")
    for step in [0, 200, 400] {
        _ = shiftRecord.ingest(visionFrame(at: shiftAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    var shifted = false
    for step in [800, 1_000] {
        let effect = shiftRecord.ingest(visionFrame(at: shiftAt.addingTimeInterval(Double(step) / 1_000), hand: invertedFist))
        if effect.voicePrompt != nil { shifted = true }
    }
    expect(shifted && shiftRecord.peekReport().completedCustomSign == nil, "a changed pose cannot complete a custom-sign template")

    var (replacedRecord, replacedAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    for step in stride(from: 0, through: 2_000, by: 200) {
        if step == 0 {
            _ = replacedRecord.apply(VisionCommandEvent(
                id: "rec-old",
                action: .recordSign,
                signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
                issuedAt: VisionTime.string(from: replacedAt)
            ), at: replacedAt)
        }
        _ = replacedRecord.ingest(visionFrame(at: replacedAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    expect(replacedRecord.peekReport().completedCustomSign != nil && replacedRecord.peekReport().recordingId == "rec-old", "the first recording is waiting to be sent")
    _ = replacedRecord.apply(VisionCommandEvent(
        id: "rec-new",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "伸懒腰", phrase: "起来活动", action: .showDeskBanner),
        issuedAt: VisionTime.string(from: replacedAt.addingTimeInterval(2.2))
    ), at: replacedAt.addingTimeInterval(2.2))
    expect(replacedRecord.signRecording?.recordingId == "rec-new", "a new recording replaces the bound id")
    expect(replacedRecord.peekReport().completedCustomSign == nil, "a new recording drops the unsent template")
    expect(replacedRecord.peekReport().recordingId == "rec-new", "later reports use the new recording id")

    var (pauseMid, pauseMidAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = pauseMid.apply(VisionCommandEvent(
        id: "rec-mid",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: pauseMidAt)
    ), at: pauseMidAt)
    for step in [0, 200, 400] {
        _ = pauseMid.ingest(visionFrame(at: pauseMidAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    _ = pauseMid.pause(minutes: 5, at: pauseMidAt.addingTimeInterval(0.5))
    let pauseMidTick = pauseMid.tick(at: pauseMidAt.addingTimeInterval(2))
    expect(pauseMidTick.voicePrompt == nil && pauseMid.signRecording == nil, "a paused tick does not finish a custom-sign recording")
    expect(pauseMid.peekReport().completedCustomSign == nil && pauseMid.peekReport().recordingId == nil, "pausing drops the unfinished recording")

    var (restEngine, restAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    var shortRest = VisionSettings.defaults
    shortRest.computer.sedentaryMinutes = 1
    shortRest.computer.voiceEscalationSec = 12
    shortRest.computer.cooldownSec = 180
    shortRest.gesturesEnabled = true
    restEngine.replaceSettings(shortRest)
    let restVisualAt = restAt.addingTimeInterval(60)
    _ = restEngine.ingest(visionFrame(at: restVisualAt))
    expect(restEngine.activeAlert?.kind == "sedentary", "a minute of sitting shows the rest banner")
    let restOkStart = restVisualAt.addingTimeInterval(0.2)
    _ = hold(&restEngine, hand: okHand, from: restOkStart, until: 0.5)
    let restOk = restEngine.ingest(visionFrame(at: restOkStart.addingTimeInterval(0.7), hand: okHand))
    expect(restOk.gesture?.kind == .okSign && restEngine.activeAlert == nil, "OK dismisses the rest banner")
    let restLater = restEngine.ingest(visionFrame(at: restVisualAt.addingTimeInterval(20)))
    expect(restLater.voicePrompt == nil && restEngine.activeAlert == nil, "OK keeps the rest banner from escalating to voice")

    var (muteEngine, muteAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    let muteStart = muteAt.addingTimeInterval(0.2)
    _ = hold(&muteEngine, hand: quietHand, from: muteStart, until: 0.7)
    let muteFire = muteEngine.ingest(visionFrame(at: muteStart.addingTimeInterval(0.8), hand: quietHand))
    expect(muteFire.gestureSideEffect == .toggleVoiceMute && !muteEngine.isPaused, "computer quiet finger still toggles mute without pausing")

    // Regression: WS pause echo arriving before HTTP ack of homework quiet_finger must not re-mint latch or double-count deltas
    var (echoEngine, echoAt) = presentGestureEngine(.homework, at: t0, gestures: true)
    let prePauseEpoch = echoEngine.peekReport().captureEpoch
    _ = echoEngine.ingest(visionFrame(at: echoAt.addingTimeInterval(3.0)))
    let echoStart = echoAt.addingTimeInterval(3.1)
    _ = hold(&echoEngine, hand: quietHand, from: echoStart, until: 0.7)
    let echoFire = echoEngine.ingest(visionFrame(at: echoStart.addingTimeInterval(0.8), hand: quietHand))
    expect(echoFire.gesture?.kind == .quietFinger && echoEngine.isPaused, "homework quiet finger enters local pause")
    let echoReport = echoEngine.peekReport()
    expect(echoReport.runtimeState == .active && echoReport.gestureEvent?.kind == .quietFinger, "initial latched quiet-finger report is active")
    let echoEpoch = echoReport.captureEpoch
    expect(echoEpoch == prePauseEpoch, "quiet-finger latch keeps pre-pause epoch so a manual server pause cannot be cleared")
    let echoPresent = echoReport.deltaPresentSec ?? 0
    expect(echoPresent >= 3, "quiet-finger report carries presence delta")
    // Server pause command arrives before HTTP 200 returns
    _ = echoEngine.apply(VisionCommandEvent(
        id: "srv-pause-echo",
        action: .pause,
        mode: .homework,
        pauseMinutes: 5,
        issuedAt: VisionTime.string(from: echoStart.addingTimeInterval(0.9))
    ), at: echoStart.addingTimeInterval(0.9))
    // A subsequent WS vision snapshot with a slightly different pauseUntil deadline must STILL preserve reportId and epoch
    let snapshotDeadline = echoStart.addingTimeInterval(0.905 + 300)
    _ = echoEngine.pause(until: snapshotDeadline, raw: VisionTime.string(from: snapshotDeadline), at: echoStart.addingTimeInterval(0.905))
    // If HTTP reply was lost or a manual pause beat the quiet-finger POST, the next report keeps
    // the exact same reportId in paused state (no gesture) so server deduplicates if already committed
    // or credits the delta once if not yet committed.
    let retryAfterPause = echoEngine.peekReport()
    expect(retryAfterPause.runtimeState == .paused && retryAfterPause.gestureEvent == nil, "post-pause retry stays paused without gesture")
    expect(retryAfterPause.reportId == echoReport.reportId && retryAfterPause.captureEpoch == echoEpoch, "post-pause retry reuses original reportId and epoch across command + snapshot")
    expect((retryAfterPause.reportSeq ?? 0) > (echoReport.reportSeq ?? 0), "post-pause retry advances reportSeq so server does not ignore it as stale")
    expect(retryAfterPause.deltaPresentSec == echoReport.deltaPresentSec, "post-pause retry preserves delta under same reportId for server-side idempotency")
    // When original HTTP 200 (or deduplicated retry 200) acknowledges echoReport, deltas credit once and latch clears
    echoEngine.acknowledge(echoReport)
    let afterEcho = echoEngine.peekReport()
    expect(afterEcho.runtimeState == .paused, "post-echo report stays paused and never resumes server")
    expect(afterEcho.gestureEvent == nil && (afterEcho.deltaPresentSec ?? 0) == 0, "post-echo report does not resend gesture or double-count presence")
    expect(afterEcho.captureEpoch == echoEpoch, "pause echo does not bump epoch above quiet-finger latch")

    // Regression: permission loss during recording cancels recording so tick cannot finalize it
    var (permRecord, permAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = permRecord.apply(VisionCommandEvent(
        id: "rec-perm",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: permAt)
    ), at: permAt)
    for step in [0, 200, 400, 600, 800, 1_000, 1_200, 1_400, 1_600, 1_800] {
        _ = permRecord.ingest(visionFrame(at: permAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    permRecord.notePermission(.denied)
    _ = permRecord.tick(at: permAt.addingTimeInterval(2.0))
    expect(permRecord.signRecording == nil && permRecord.peekReport().completedCustomSign == nil, "permission revocation cancels sign recording before completion")

    // Regression: pose change near the 2-second boundary immediately fails the recording
    var (lateShift, lateShiftAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = lateShift.apply(VisionCommandEvent(
        id: "rec-late-shift",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: lateShiftAt)
    ), at: lateShiftAt)
    for step in [0, 200, 400, 600, 800, 1_000, 1_200, 1_400, 1_600, 1_800] {
        _ = lateShift.ingest(visionFrame(at: lateShiftAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    let brokenAtEnd = lateShift.ingest(visionFrame(at: lateShiftAt.addingTimeInterval(1.9), hand: invertedFist))
    expect(brokenAtEnd.voicePrompt != nil && lateShift.signRecording == nil, "pose change at 1.9s immediately fails recording")
    expect(lateShift.peekReport().completedCustomSign == nil, "pose change at 1.9s never saves a template")

    // Regression: fast wrist move WITH a changed pose at 1.9s must also immediately break recording
    var (fastShift, fastShiftAt) = presentGestureEngine(.computer, at: t0, gestures: false)
    _ = fastShift.apply(VisionCommandEvent(
        id: "rec-fast-shift",
        action: .recordSign,
        signRecord: VisionCustomSignRecordRequest(name: "喝水", phrase: "该喝水了", action: .speakPhrase),
        issuedAt: VisionTime.string(from: fastShiftAt)
    ), at: fastShiftAt)
    for step in [0, 200, 400, 600, 800, 1_000, 1_200, 1_400, 1_600, 1_800] {
        _ = fastShift.ingest(visionFrame(at: fastShiftAt.addingTimeInterval(Double(step) / 1_000), hand: fistHand))
    }
    let movedInvertedFist = pose(fistRelative.map { (-$0.0, -$0.1) }, x: 0.75, y: 0.55)
    let fastBroken = fastShift.ingest(visionFrame(at: fastShiftAt.addingTimeInterval(1.9), hand: movedInvertedFist))
    expect(fastBroken.voicePrompt != nil && fastShift.signRecording == nil, "fast wrist move with changed pose at 1.9s immediately fails recording")
    expect(fastShift.peekReport().completedCustomSign == nil, "fast wrist move with changed pose never saves a template")

    // Regression: ok_sign firing on the exact sedentary voice-escalation frame suppresses the voice prompt
    var (sameFrame, sameFrameAt) = presentGestureEngine(.computer, at: t0, gestures: true)
    sameFrame.replaceSettings(shortRest)
    let sfVisualAt = sameFrameAt.addingTimeInterval(60)
    _ = sameFrame.ingest(visionFrame(at: sfVisualAt))
    expect(sameFrame.activeAlert?.kind == "sedentary", "sedentary visual banner active before same-frame OK")
    let sfOkStart = sfVisualAt.addingTimeInterval(11.3)
    _ = hold(&sameFrame, hand: okHand, from: sfOkStart, until: 0.5)
    let sfFire = sameFrame.ingest(visionFrame(at: sfVisualAt.addingTimeInterval(12.0), hand: okHand))
    expect(sfFire.gesture?.kind == .okSign, "OK fires on the exact escalation frame")
    expect(sfFire.voicePrompt == nil && sameFrame.activeAlert == nil, "OK suppresses sedentary voice prompt on the same frame")

    // V1.2-07 Regression: brief unknown dropout (<= 2.5s) and cross-issue switch do not reset voice escalation
    var tolerant = VisionAlertEscalator()
    let hwCfg = VisionSettings.defaults.homework
    _ = tolerant.observe(issue: .headLow, at: t0, config: hwCfg, mode: .homework)
    expect(
        tolerant.observe(issue: nil, at: t0.addingTimeInterval(5), config: hwCfg, mode: .homework, isUnknown: true) == nil,
        "unknown dropout starts grace window without firing"
    )
    expect(
        tolerant.observe(issue: nil, at: t0.addingTimeInterval(7), config: hwCfg, mode: .homework, isUnknown: true) == nil,
        "2s unknown stays inside grace window"
    )
    expect(
        tolerant.observe(issue: .slouch, at: t0.addingTimeInterval(7.2), config: hwCfg, mode: .homework) == nil,
        "resuming with a different bad posture inside 2.5s grace preserves the streak"
    )
    let switchedVisual = tolerant.observe(issue: .slouch, at: t0.addingTimeInterval(10), config: hwCfg, mode: .homework)
    expect(switchedVisual?.severity == .visual, "switching bad posture kind keeps continuous streak and fires visual")
    _ = tolerant.observe(issue: nil, at: t0.addingTimeInterval(15), config: hwCfg, mode: .homework, isUnknown: true)
    expect(
        tolerant.observe(issue: .tooClose, at: t0.addingTimeInterval(17), config: hwCfg, mode: .homework) == nil,
        "resuming inside 2.5s grace after visual preserves voice escalation countdown"
    )
    let switchedVoice = tolerant.observe(issue: .tooClose, at: t0.addingTimeInterval(20), config: hwCfg, mode: .homework)
    expect(switchedVoice?.severity == .voice, "brief unknown + issue switch still escalates cleanly to voice")

    var expiredUnknown = VisionAlertEscalator()
    _ = expiredUnknown.observe(issue: .headLow, at: t0, config: hwCfg, mode: .homework)
    _ = expiredUnknown.observe(issue: nil, at: t0.addingTimeInterval(5), config: hwCfg, mode: .homework, isUnknown: true)
    _ = expiredUnknown.observe(issue: nil, at: t0.addingTimeInterval(8), config: hwCfg, mode: .homework, isUnknown: true)
    expect(
        expiredUnknown.observe(issue: .headLow, at: t0.addingTimeInterval(10), config: hwCfg, mode: .homework) == nil,
        "unknown exceeding 2.5s grace resets the escalation timer"
    )

    // V1.2-07 Regression: homework bowed head without nose falls back to eyes/ears/neck
    let bowedNoNose = VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
        nose: nil,
        leftEye: VisionJoint(x: 0.46, y: 0.58, confidence: 0.36),
        rightEye: VisionJoint(x: 0.54, y: 0.58, confidence: 0.35),
        leftEar: nil,
        rightEar: nil,
        neck: VisionJoint(x: 0.50, y: 0.54, confidence: 0.40),
        leftShoulder: VisionJoint(x: 0.32, y: 0.50, confidence: 0.38),
        rightShoulder: VisionJoint(x: 0.68, y: 0.50, confidence: 0.34),
        faceWidth: nil
    ))
    expect(bowedNoNose != nil, "downturned homework pose without nose succeeds via eye anchor at >= 0.30 confidence")
    expect(
        VisionPoseMetrics.missingKeypoints(from: VisionPoseMetricsInput(
            nose: nil, leftEye: nil, rightEye: nil, leftEar: nil, rightEar: nil, neck: nil,
            leftShoulder: VisionJoint(x: 0.3, y: 0.5, confidence: 0.4),
            rightShoulder: nil, faceWidth: nil
        ), personDetected: true) == ["right_shoulder", "nose"],
        "missingKeypoints reports exact missing joints for graphical dashboard"
    )

    // V1.2-07 Regression: opt-in calibration preview activates capture even while mode is off and stops on expiry/stop
    var previewEngine = VisionEngine()
    previewEngine.notePermission(.granted)
    expect(previewEngine.capturePlan.running == false, "off mode with no preview keeps capture stopped")
    _ = previewEngine.apply(VisionCommandEvent(
        id: "cmd-preview-start",
        action: .startPreview,
        previewSeconds: 60,
        issuedAt: VisionTime.string(from: t0)
    ), at: t0)
    expect(previewEngine.isPreviewActive && previewEngine.capturePlan.running && !previewEngine.capturePlan.audioInputPermitted, "start_preview enables video-only capture even when mode is off")
    let expiredPreview = previewEngine.tick(at: t0.addingTimeInterval(61))
    expect(expiredPreview.changed && !previewEngine.isPreviewActive && !previewEngine.capturePlan.running, "preview auto-expires and stops capture cleanly")

    // V1.2-08 Regression: 180-degree camera rotation for inverted mounting
    expect(VisionSettings.defaults.cameraRotate180 == false, "cameraRotate180 defaults to false")
    expect(VisionFrameOrientation.resolve(rotate180: false) == .up && VisionFrameOrientation.resolve(rotate180: false).rawValue == 1, "normal mount maps to EXIF .up (1)")
    expect(VisionFrameOrientation.resolve(rotate180: true) == .down && VisionFrameOrientation.resolve(rotate180: true).rawValue == 3, "inverted mount maps to EXIF .down (3)")
    let legacySettingsJSON = """
    {"computer":{"sedentaryMinutes":50,"awayResetMinutes":2,"alertDelaySec":12,"voiceEscalationSec":12,"cooldownSec":180},"homework":{"sedentaryMinutes":35,"awayResetMinutes":2,"alertDelaySec":10,"voiceEscalationSec":10,"cooldownSec":150},"muteWorkVoiceInHomework":true,"suppressFeishuWhenPresent":false,"homeworkFeishuReport":true,"autoNightLightOffMinutes":null,"gesturesEnabled":false}
    """
    let decodedLegacy = try? JSONDecoder().decode(VisionSettings.self, from: Data(legacySettingsJSON.utf8))
    expect(decodedLegacy?.cameraRotate180 == false, "legacy settings JSON without cameraRotate180 decodes cleanly as false")

    var rotateEngine = VisionEngine()
    let rotateGate = VisionControlGate()
    _ = rotateGate.begin(.setMode(.off), at: t0)
    var rotatedSettings = VisionSettings.defaults
    rotatedSettings.cameraRotate180 = true
    let appliedRotate = rotateGate.apply(command: VisionCommandEvent(
        id: "cmd-rotate-180",
        action: .updateSettings,
        settings: rotatedSettings,
        issuedAt: VisionTime.string(from: t0.addingTimeInterval(1))
    ), to: &rotateEngine, at: t0.addingTimeInterval(1))
    expect(appliedRotate && rotateEngine.settings.cameraRotate180 == true, "update_settings applies cameraRotate180 even while mode is off (preview alignment)")

    // Regression: natural calibration phrasing + homophone normalization
    expect(parseOfflineVisionCommand("写作业模式校准") == .calibrate(.homework), "offline parser matches 写作业模式校准")
    expect(parseOfflineVisionCommand("写作业模式的姿态较准") == .calibrate(.homework), "offline parser normalizes 较准 -> 校准")
    expect(parseOfflineVisionCommand("电脑模式校准") == .calibrate(.computer), "offline parser matches 电脑模式校准")
    expect(parseOfflineVisionCommand("姿态校准") == .calibrate(nil), "offline parser matches 姿态校准")

    // Regression: 16:9 aspect-ratio correction prevents 1.78x inflation of shoulderAngleDeg and headTiltDeg
    let widescreenSample = VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
        nose: VisionJoint(x: 0.50, y: 0.75, confidence: 0.9),
        leftEye: VisionJoint(x: 0.45, y: 0.80, confidence: 0.9),
        rightEye: VisionJoint(x: 0.55, y: 0.82, confidence: 0.9),
        leftEar: nil,
        rightEar: nil,
        neck: VisionJoint(x: 0.50, y: 0.65, confidence: 0.9),
        leftShoulder: VisionJoint(x: 0.42, y: 0.50, confidence: 0.9),
        rightShoulder: VisionJoint(x: 0.57625, y: 0.54167, confidence: 0.9),
        faceWidth: nil,
        frameAspectRatio: 16.0 / 9.0
    ))
    let rawUncorrected = VisionAngle.undirectedLine(
        from: VisionJoint(x: 0.42, y: 0.50, confidence: 0.9),
        to: VisionJoint(x: 0.57625, y: 0.54167, confidence: 0.9)
    )
    expect(rawUncorrected > 14.0, "uncorrected normalized coordinates inflate 8.5 deg pixel angle past 14 deg")
    expect(
        widescreenSample?.hasShoulderAngle == true
            && abs((widescreenSample?.shoulderAngleDeg ?? 99) - 8.53) < 0.2,
        "16:9 aspect ratio correction recovers true ~8.5 deg shoulder angle"
    )

    // Regression: low shoulder confidence or foreshortened horizontal span keeps presence while disabling shoulder angle
    let foreshortenedSample = VisionPoseMetrics.sample(from: VisionPoseMetricsInput(
        nose: VisionJoint(x: 0.50, y: 0.75, confidence: 0.9),
        leftShoulder: VisionJoint(x: 0.48, y: 0.50, confidence: 0.9),
        rightShoulder: VisionJoint(x: 0.54, y: 0.54, confidence: 0.9),
        frameAspectRatio: 16.0 / 9.0
    ))
    expect(foreshortenedSample != nil && foreshortenedSample?.hasShoulderAngle == false,
           "foreshortened shoulder span (<0.08) preserves pose but disables unstable shoulder angle")
    expect(bowedNoNose?.hasShoulderAngle == false,
           "low-confidence shoulders (<0.45) preserve bowed presence without emitting unreliable shoulder angle")

    // Regression: speech-held calibration defers sampling until speech ends, then collects 3s cleanly
    var heldEngine = VisionEngine(settings: .current)
    heldEngine.notePermission(.granted)
    _ = heldEngine.setMode(.homework, at: t0)
    let holdCmd = VisionCommandEvent(
        id: "cmd-cal-hold",
        action: .calibrate,
        mode: .homework,
        targetMode: .homework,
        calibrationId: "cal-hold-1",
        issuedAt: VisionTime.string(from: t0.addingTimeInterval(1))
    )
    _ = heldEngine.apply(holdCmd, holdSamplingUntil: t0.addingTimeInterval(5.5), at: t0.addingTimeInterval(1))
    let uprightWhileSpeaking = VisionPostureFrameSample(
        confidence: 0.95, shoulderAngleDeg: 18, headTiltDeg: 0, headToShoulderRatio: 0.9,
        scaleMetric: 0.2, forwardLeanOffset: 0, seat: VisionSeatAnchor(centerX: 0.5, centerY: 0.5, shoulderWidth: 0.22)
    )
    let writingAfterSpeech = VisionPostureFrameSample(
        confidence: 0.95, shoulderAngleDeg: 2, headTiltDeg: 0, headToShoulderRatio: 0.5,
        scaleMetric: 0.2, forwardLeanOffset: 0, seat: VisionSeatAnchor(centerX: 0.5, centerY: 0.45, shoulderWidth: 0.22)
    )
    for sec in 2...4 {
        _ = heldEngine.ingest(VisionFrameObservation(
            at: t0.addingTimeInterval(Double(sec)), lumaMean: 0.5, lumaStdDev: 0.2,
            personDetected: true, posture: uprightWhileSpeaking
        ))
    }
    expect(heldEngine.runtimeState == .calibrating && heldEngine.calibration?.remainingSec == 3,
           "frames arriving while intro speech is held do not start or pollute calibration")
    expect(heldEngine.releaseCalibrationHold(at: t0.addingTimeInterval(4.5)),
           "releasing calibration hold starts sampling immediately after intro speech")
    for offset in [4.6, 5.5, 6.5, 7.6] {
        _ = heldEngine.ingest(VisionFrameObservation(
            at: t0.addingTimeInterval(offset), lumaMean: 0.5, lumaStdDev: 0.2,
            personDetected: true, posture: writingAfterSpeech
        ))
    }
    let heldReport = heldEngine.peekReport()
    expect(
        heldReport.completedCalibration?.shoulderAngleDeg == 2
            && heldReport.completedCalibration?.headToShoulderRatio == 0.5,
        "calibration after speech release records only post-speech writing posture"
    )

    print("VisionLogic: \(checks - start) checks passed (total \(checks))")
}

@MainActor
private func runRemoteTerminalVisionTests() async throws {
    let first = "t-000000000001"
    let second = "t-000000000002"
    let firstLease = "lease-first"
    let secondLease = "lease-second"
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    func date(_ seconds: Double) -> Date { base.addingTimeInterval(seconds) }

    func state(_ terminalId: String, _ leaseId: String, mode: VisionMode = .homework,
               status: PadLeaseStatus = .active, camera: Bool = true, removed: Bool = false,
               vision: VisionSnapshot? = nil, command: VisionCommandEvent? = nil) -> PadTerminalState {
        let session = PadTerminalSession(terminalId: terminalId, leaseId: leaseId, status: status, cameraActive: camera,
                                         visionMode: mode, deviceLabel: "Test tablet",
                                         recommendedIntervalMs: 500, orientationAngle: 0)
        return PadTerminalState(terminalId: terminalId, leaseId: leaseId, session: removed ? nil : session,
                                vision: vision, command: command)
    }

    func command(_ action: VisionCommandAction, id: String, mode: VisionMode? = nil,
                 calibrationId: String? = nil, target: VisionActiveMode? = nil) -> VisionCommandEvent {
        VisionCommandEvent(id: id, action: action, mode: mode, targetMode: target, calibrationId: calibrationId,
                           pauseMinutes: action == .pause ? 10 : nil, sensorSource: .pad,
                           issuedAt: VisionTime.string(from: date(1)))
    }

    func frame(_ terminalId: String, _ leaseId: String, _ frameId: String, captured: Double,
               count: Int = 4, stamp: String? = nil) -> PadVisionFrame {
        PadVisionFrame(terminalId: terminalId, frameId: frameId, leaseId: leaseId, width: 640, height: 480,
                       orientationAngle: 0, capturedAt: stamp ?? VisionTime.string(from: date(captured)),
                       jpeg: Data(count: count))
    }

    let pool = RemoteTerminalVisionPool()
    var remoteSpeech: [TerminalSpeech] = []
    pool.onSpeech = { remoteSpeech.append($0) }

    var host = VisionEngine(settings: .current)
    host.notePermission(.granted)
    _ = host.setMode(.computer, at: date(0))
    host.noteCaptureRunning(true)
    let hostBefore = host
    let gate = VisionControlGate()
    var hostSpeech = 0
    func hostCommand(_ command: VisionCommandEvent) {
        if let command = command.hostCommand, gate.apply(command: command, to: &host, at: date(1)) {
            if command.action == .testVoice { hostSpeech += 1 }
        }
    }

    var firstVision = host.snapshot(at: date(0))
    firstVision.terminalId = first
    firstVision.mode = .homework
    firstVision.todayStats = VisionDailyStatStore(homework: VisionDailySummary(
        date: "2023-11-15", mode: .homework, presentSeconds: 19, goodPostureSeconds: 12,
        postureAlertCount: 1, sedentaryAlertCount: 0, breakCount: 0, gestureTriggerCount: 0,
        updatedAt: VisionTime.string(from: date(0))
    ))
    let wire = try JSONDecoder().decode(PadTerminalState.self, from: Data("""
        {"kind":"terminal_state","terminalId":"\(second)","leaseId":"\(secondLease)","session":{
          "terminalId":"\(second)","leaseId":"\(secondLease)","status":"active","cameraActive":true,
          "visionMode":"computer","deviceLabel":"Test phone","recommendedIntervalMs":500
        }}
        """.utf8))
    pool.apply(state(first, firstLease, vision: firstVision), at: date(0))
    pool.apply(wire, at: date(0))
    expect(host == hostBefore && host.activeSensorSource == .local && host.capturePlan.running,
           "remote claims leave the running local host engine unchanged")
    expect(firstVision.hostSnapshot == nil && pool.snapshot(for: first, at: date(0))?.activeSensorSource == .pad,
           "remote snapshots are rejected on the host path and retain the remote source")
    expect(pool.snapshot(for: first, at: date(0))?.todayStats.homework?.presentSeconds == 19
           && pool.snapshot(for: second, at: date(0))?.todayStats.homework == nil,
           "daily statistics restored for one terminal do not populate another")

    let firstFrame = try JSONDecoder().decode(PadVisionFrame.self, from: Data("""
        {"kind":"pad_vision_frame","terminalId":"\(first)","frameId":"first-1","leaseId":"\(firstLease)",
         "width":640,"height":null,"orientationAngle":90,"capturedAt":"\(VisionTime.string(from: date(0)))",
         "jpegBase64":"AQIDBA=="}
        """.utf8))
    expect(firstFrame.jpeg == Data([1, 2, 3, 4]) && firstFrame.height == nil && firstFrame.orientationAngle == 90,
           "the native frame decoder accepts server JPEG, nullable dimensions and orientation metadata")
    pool.enqueue(firstFrame, at: date(0), monotonicAt: 0)
    let initial = pool.nextInference(at: date(0))!
    pool.enqueue(frame(first, firstLease, "first-2", captured: 0.1), at: date(0.1), monotonicAt: 0.1)
    pool.enqueue(frame(first, firstLease, "first-3", captured: 0.2), at: date(0.2), monotonicAt: 0.2)
    pool.enqueue(frame(second, secondLease, "second-1", captured: 0.3), at: date(0.3), monotonicAt: 0.3)
    expect(pool.nextInference(at: date(0.3)) == nil, "only one remote inference runs at a time")
    pool.finishInference(initial, observation: nil, at: date(0.4))
    let other = pool.nextInference(at: date(0.4))!
    expect(other.frame.frameId == "second-1", "round robin serves the other terminal before returning to the first")
    pool.finishInference(other, observation: nil, at: date(0.4))
    let latest = pool.nextInference(at: date(0.4))!
    expect(latest.frame.frameId == "first-3", "a terminal retains only its newest waiting frame")
    pool.finishInference(latest, observation: nil, at: date(0.4))
    expect(pool.nextInference(at: date(0.4)) == nil, "the overwritten frame is never inferred")

    pool.enqueue(frame(first, "wrong-lease", "wrong", captured: 1), at: date(1), monotonicAt: 1)
    pool.enqueue(frame("host", firstLease, "host", captured: 1), at: date(1), monotonicAt: 1)
    pool.enqueue(frame(first, firstLease, "oversized", captured: 1, count: VisionSampling.maximumPadJpegBytes + 1),
                 at: date(1), monotonicAt: 1)
    pool.enqueue(frame(first, firstLease, "malformed-time", captured: 1, stamp: "invalid"),
                 at: date(1), monotonicAt: 1)
    pool.enqueue(frame(first, firstLease, "stale", captured: -5), at: date(1), monotonicAt: 1)
    expect(pool.nextInference(at: date(1)) == nil, "untrusted leases, unknown terminals, oversize JPEGs, and stale dates are rejected")
    pool.enqueue(frame(first, firstLease, "ages-out", captured: 1), at: date(1), monotonicAt: 1)
    expect(pool.nextInference(at: date(7)) == nil, "a waiting frame is checked again for staleness before inference")

    let calibration = command(.calibrate, id: "calibration-command", calibrationId: "cal-1", target: .homework)
    pool.apply(state(first, firstLease, command: calibration), at: date(8))
    expect(pool.snapshot(for: first, at: date(8))?.calibration?.calibrationId == "cal-1"
           && pool.snapshot(for: second, at: date(8))?.calibration == nil,
           "a calibration command starts only the addressed terminal's calibration")
    pool.apply(state(first, firstLease, command: calibration), at: date(8))
    expect(remoteSpeech.count == 1 && remoteSpeech.first?.speechKind == .calibration,
           "duplicate commands do not restart calibration or replay its prompt")

    var posture = postureSample()
    posture.seat = VisionSeatAnchor(centerX: 0.5, centerY: 0.5, shoulderWidth: 0.2)
    for second in 8...20 {
        let time = Double(second)
        pool.enqueue(frame(first, firstLease, "cal-\(second)", captured: time), at: date(time), monotonicAt: time)
        if let job = pool.nextInference(at: date(time)) {
            pool.finishInference(job, observation: visionFrame(at: date(time), posture: posture), at: date(time))
        }
    }
    let origin = LoopbackOrigin.target(from: "http://127.0.0.1:4170/desk")!.origin
    var reports: [String: [VisionStateReportRequest]] = [:]
    let sendReport: RemoteTerminalVisionPool.ReportSender = { id, report in
        reports[id, default: []].append(report)
        var saved = pool.snapshot(for: id, at: date(20))
        if let completed = report.completedCalibration {
            saved?.padCalibrations?[completed.mode] = completed
        }
        return (.accepted, saved)
    }
    pool.flushReports(at: date(20), send: sendReport)
    await settlePadTasks { reports.count == 2 }
    let firstReport = reports[first]?.first
    let secondReport = reports[second]?.first
    expect(firstReport?.sensorSource == .pad && firstReport?.padLeaseId == firstLease
           && firstReport?.completedCalibration?.source == .pad && firstReport?.calibrationId == "cal-1",
           "remote reports include pad source, lease and completed calibration scoped to the caller")
    expect(secondReport?.padLeaseId == secondLease && secondReport?.completedCalibration == nil
           && secondReport?.deltaPresentSec == nil, "the other terminal's report contains none of the first terminal's calibration or timing")
    expect(firstReport?.reportSeq == secondReport?.reportSeq && firstReport?.reportId != secondReport?.reportId,
           "each remote engine owns its report sequence and report identity")
    expect(pool.snapshot(for: first, at: date(20))?.padCalibrations?.homework != nil
           && pool.snapshot(for: second, at: date(20))?.padCalibrations?.homework == nil,
           "a saved calibration remains isolated after report acknowledgement")
    let token = String(repeating: "a", count: 64)
    let request = try VisionAPIRequestBuilder.stateRequest(origin: origin, token: token, payload: firstReport!, terminalId: first)
    let httpPayload = try JSONDecoder().decode(VisionStateReportRequest.self, from: request.httpBody!)
    expect(request.url?.path == "/api/v1/vision/state" && request.httpMethod == "POST"
           && request.value(forHTTPHeaderField: "X-AI-Desk-Terminal-Id") == first
           && request.value(forHTTPHeaderField: "Authorization") == "Bearer \(token)"
           && httpPayload.padLeaseId == firstLease && httpPayload.sensorSource == .pad,
           "the state POST scopes the bridge credential and the remote lease to the addressed terminal")

    let testVoice = command(.testVoice, id: "voice-test")
    hostCommand(testVoice)
    pool.apply(state(first, firstLease, command: testVoice), at: date(21))
    let speech = remoteSpeech.last!
    let speechFields = try JSONSerialization.jsonObject(with: JSONEncoder().encode(speech)) as? [String: String]
    expect(speechFields?["kind"] == "terminal_speech" && speechFields?["speechKind"] == "posture"
           && speechFields?["terminalId"] == first && speechFields?["leaseId"] == firstLease
           && speechFields?["generation"] == nil && pool.canSend(speech) && hostSpeech == 0,
           "remote speech is addressed by terminal and lease and never invokes host playback")

    pool.apply(state(first, firstLease, command: command(.startBreak, id: "start-break")), at: date(21))
    expect(pool.snapshot(for: first, at: date(21))?.study?.remainingSeconds == 20
           && pool.snapshot(for: second, at: date(21))?.study == nil,
           "starting an eye break changes only the addressed study timer")
    pool.enqueue(frame(first, firstLease, "before-suspend", captured: 21), at: date(21), monotonicAt: 21)
    let beforeSuspend = pool.snapshot(for: first, at: date(21))
    pool.flushReports(at: date(21), send: sendReport)
    await settlePadTasks { reports[first]?.count == 2 }
    expect(reports[second]?.count == 1, "one terminal can send a changed report while the other remains throttled")
    pool.apply(state(second, secondLease, mode: .computer, command: command(.pause, id: "pause")), at: date(21))
    expect(pool.snapshot(for: second, at: date(21))?.runtimeState == .paused
           && pool.snapshot(for: first, at: date(21))?.pauseUntil == nil && !host.isPaused,
           "the pause command only affects the addressed engine")
    pool.apply(state(second, secondLease, mode: .computer, command: command(.resume, id: "resume")), at: date(21))
    expect(pool.snapshot(for: second, at: date(21))?.pauseUntil == nil,
           "a resume command clears only that terminal's pause")
    pool.apply(state(first, firstLease, status: .suspended), at: date(21))
    pool.tick(at: date(22), monotonicAt: 22)
    expect(!pool.canSend(speech) && pool.nextInference(at: date(22)) == nil,
           "suspension drops unsent speech and the waiting frame")
    expect(pool.snapshot(for: first, at: date(22))?.study?.focusedSeconds == beforeSuspend?.study?.focusedSeconds
           && pool.snapshot(for: first, at: date(22))?.seatedSeconds == beforeSuspend?.seatedSeconds,
           "suspension freezes the addressed terminal's study and seating counters")

    pool.apply(state(first, firstLease, camera: false), at: date(22))
    pool.enqueue(frame(first, firstLease, "voice-only", captured: 22), at: date(22), monotonicAt: 22)
    expect(pool.nextInference(at: date(22)) == nil, "an active voice-only session cannot provide inference frames")
    var settingsUpdate = command(.updateSettings, id: "settings")
    settingsUpdate.settings = .current
    settingsUpdate.settings?.padCameraRotate180 = true
    pool.apply(state(second, secondLease, mode: .computer, command: settingsUpdate), at: date(22))
    expect(pool.snapshot(for: second, at: date(22))?.settings.padCameraRotate180 == true
           && pool.snapshot(for: second, at: date(22))?.activeSensorSource == .pad
           && pool.snapshot(for: first, at: date(22))?.settings.padCameraRotate180 == false,
           "a settings command can rotate only the addressed camera and keeps its source remote")
    let modeChange = command(.setMode, id: "mode-change", mode: .off)
    hostCommand(modeChange)
    pool.apply(state(second, secondLease, mode: .computer, command: modeChange), at: date(22))
    expect(pool.snapshot(for: second, at: date(22))?.mode == .off
           && pool.snapshot(for: first, at: date(22))?.mode == .homework && host == hostBefore,
           "remote mode commands leave the host and other terminals unchanged")

    pool.apply(state(first, firstLease), at: date(23))
    pool.enqueue(frame(first, firstLease, "in-flight-old", captured: 23), at: date(23), monotonicAt: 23)
    let removedJob = pool.nextInference(at: date(23))!
    pool.enqueue(frame(first, firstLease, "pending-old", captured: 23), at: date(23), monotonicAt: 23)
    let removal = try JSONDecoder().decode(PadTerminalState.self, from: Data("""
        {"kind":"terminal_state","terminalId":"\(first)","leaseId":"\(firstLease)","session":null}
        """.utf8))
    let malformedRemoval = try? JSONDecoder().decode(PadTerminalState.self, from: Data("""
        {"kind":"terminal_state","terminalId":"\(first)","leaseId":"\(firstLease)"}
        """.utf8))
    expect(malformedRemoval == nil, "a terminal message must explicitly contain a session or null")
    pool.apply(removal, at: date(23))
    expect(pool.snapshot(for: first, at: date(23)) == nil && pool.snapshot(for: second, at: date(23)) != nil,
           "session null removes exactly the addressed engine")
    pool.apply(state(first, "replacement-lease"), at: date(23))
    pool.apply(removal, at: date(23))
    pool.finishInference(removedJob, observation: visionFrame(at: date(23)), at: date(23))
    expect(pool.snapshot(for: first, at: date(23))?.presence == .unknown && pool.nextInference(at: date(23)) == nil,
           "an old lease's removal, pending frame and in-flight result cannot affect its replacement")
    let replacement = "replacement-lease"
    let reportPool = RemoteTerminalVisionPool()
    reportPool.apply(state(first, replacement), at: date(24))
    var pendingReport: CheckedContinuation<Void, Never>?
    var discardedReport = false
    reportPool.flushReports(at: date(24)) { _, _ in
        await withCheckedContinuation { pendingReport = $0 }
        discardedReport = Task.isCancelled
        return (.accepted, firstVision)
    }
    await settlePadTasks { pendingReport != nil }
    reportPool.removeAll()
    reportPool.apply(state(first, replacement), at: date(24))
    pendingReport?.resume()
    await settlePadTasks { discardedReport }
    expect(reportPool.snapshot(for: first, at: date(24))?.todayStats.homework == nil,
           "an old connection's in-flight report is cancelled and cannot populate a reattached engine")
    pool.removeAll()
    expect(pool.snapshot(for: first, at: date(24)) == nil && pool.snapshot(for: second, at: date(24)) == nil
           && host == hostBefore && hostSpeech == 0,
           "bridge disconnect clears all remote work while the local mode and capture remain running")
}

@MainActor
private func settlePadTasks(until condition: () -> Bool) async {
    for _ in 0..<100 where !condition() {
        await Task.yield()
    }
    expect(condition(), "the bridge task completes after the test continuation is released")
}

@MainActor
private func runPadASRQueueTests(wav: String) async {
    var started = 0
    var cancelled = 0
    var current: CheckedContinuation<PadASRQueue.Outcome, Never>?
    let queue = PadASRQueue { samples, budget in
        expect(current == nil && !samples.isEmpty && budget > .zero && budget <= .seconds(8),
               "ASR starts one recognizer with the remaining request deadline")
        started += 1
        let result = await withCheckedContinuation { current = $0 }
        if Task.isCancelled { cancelled += 1 }
        return result
    }

    var completed: [Int] = []
    func submit(_ id: Int, wavBase64: String? = nil, terminalId: String? = nil, leaseId: String? = nil) -> PadASRQueue.Outcome? {
        queue.submit(wavBase64: wavBase64 ?? wav, terminalId: terminalId, leaseId: leaseId) { outcome in
            expect(outcome == .transcript("test"), "recognizer result reaches the matching request")
            completed.append(id)
        }
    }

    func finishRecognition() {
        let continuation = current
        current = nil
        continuation?.resume(returning: .transcript("test"))
    }

    for id in 1...4 {
        expect(submit(id) == nil, "ASR admits request \(id) into its four-request capacity")
    }
    expect(submit(5) == .failure("asr_busy"), "the fifth valid request gets asr_busy")
    expect(submit(6, wavBase64: "invalid base64") == .failure("invalid_wav"),
           "invalid WAV is rejected immediately even when all ASR slots are full")
    for id in 1...4 {
        await settlePadTasks { started == id && current != nil }
        expect(completed == Array(1..<id), "no later ASR result overtakes the in-flight request")
        finishRecognition()
        await settlePadTasks { completed.count == id }
    }
    expect(completed == [1, 2, 3, 4], "all four requests complete in arrival order")

    expect(submit(7) == nil && submit(8) == nil && submit(9) == nil, "a new ASR batch fits after FIFO completion")
    await settlePadTasks { started == 5 && current != nil }
    queue.cancelAll()
    expect(submit(10) == nil, "a reconnect may queue ASR while the cancelled recognizer unwinds")
    await Task.yield()
    expect(started == 5, "the reconnect never starts a second recognizer alongside the cancelled one")
    finishRecognition()
    await settlePadTasks { started == 6 && current != nil }
    expect(cancelled == 1 && completed == [1, 2, 3, 4], "disconnect cancels in-flight recognition and drops all waiting results")
    finishRecognition()
    await settlePadTasks { completed.last == 10 }

    expect(submit(11, terminalId: "t-000000000001", leaseId: "old") == nil
           && submit(12, terminalId: "t-000000000002", leaseId: "other") == nil
           && submit(13, terminalId: "t-000000000001", leaseId: "old") == nil,
           "ASR accepts requests from distinct terminals")
    await settlePadTasks { started == 7 && current != nil }
    queue.cancel(terminalId: "t-000000000001", leaseId: "old")
    finishRecognition()
    await settlePadTasks { started == 8 && current != nil }
    finishRecognition()
    await settlePadTasks { completed.last == 12 }
    expect(completed == [1, 2, 3, 4, 10, 12] && cancelled == 2,
           "revoking one lease drops only its own active and queued ASR requests")
}
