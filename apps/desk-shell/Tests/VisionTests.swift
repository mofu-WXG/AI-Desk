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
    posture: VisionPostureFrameSample? = nil
) -> VisionFrameObservation {
    VisionFrameObservation(
        at: date,
        lumaMean: mean,
        lumaStdDev: stdDev,
        personDetected: person,
        posture: posture ?? (person ? postureSample() : nil)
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
func runVisionLogicTests() {
    let start = checks
    let origin = LoopbackOrigin.target(from: "http://127.0.0.1:4170/desk")!.origin
    let t0 = Date(timeIntervalSince1970: 1_700_000_000)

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
        VisionSampling.interval(runtimeState: .active, presence: .present, gesturesEnabled: true) == 0.5,
        "gesture flag does not raise fps in this stage"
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
    calibration.add(postureSample(confidence: 0.49, shoulder: 1000, ratio: 9))
    expect(calibration.acceptedCount == 5, "calibration drops frames under 0.5 confidence")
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
    expect(finished.voicePrompt == "坐姿校准完成。", "calibration completion is announced")
    expect(calibrated.runtimeState == .active, "calibration returns to active")
    expect(calibrated.calibrations.homework != nil, "homework baseline is stored")
    expect(calibrated.calibrations.computer == nil, "homework calibration does not replace computer")
    let report = calibrated.consumeReport()
    expect(report.completedCalibration?.mode == .homework, "state report includes the new baseline once")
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
        ("今天坐姿怎么样", .queryStatus),
        ("今天学了多久", .queryStatus),
    ]
    for (phrase, action) in phrases {
        expect(parseOfflineVisionCommand(phrase) == action, "parses offline vision command \(phrase)")
    }
    for phrase in ["暂停播报", "小桌停止说话", "继续说", "你好小桌", "打开电脑模式是什么意思", "暂停检测六十一分钟", "先休息"] {
        expect(parseOfflineVisionCommand(phrase) == nil, "does not steal \(phrase)")
    }
    expect(parseOfflineVisionCommand("结束写作业") != .setMode(.homework), "ending homework turns monitoring off")

    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: false, roleVoice: "zh-CN-YunxiNeural", hasVisionCommand: false), "computer mode keeps work voice")
    expect(VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, roleVoice: "zh-CN-YunxiNeural", hasVisionCommand: false), "homework mutes the work voice")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, roleVoice: "zh-CN-YunxiNeural", hasVisionCommand: true), "vision replies still speak")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, roleVoice: "zh-CN-XiaoxiaoNeural", hasVisionCommand: false), "home and other voices still speak")
    expect(!VisionWorkVoicePolicy.shouldSuppress(homeworkMute: true, roleVoice: nil, hasVisionCommand: false), "untagged replies still speak")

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
    var rejected = false
    do {
        _ = try VisionAPIRequestBuilder.stateRequest(origin: origin, token: "nope", payload: statePayload)
    } catch {
        rejected = true
    }
    expect(rejected, "vision requests reject a bridge token that is not 64 hex characters")

    print("VisionLogic: \(checks - start) checks passed (total \(checks))")
}
