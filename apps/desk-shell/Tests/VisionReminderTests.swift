import Foundation

@MainActor
func runVisionReminderTests() {
    let start = checks
    var clock = VisionStudyClock()
    for second in 0...1_199 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.reminder(at: 1_199) == nil, "no early rest reminder")
    clock.observe(.working, seated: true, at: 1_200)
    expect(clock.reminder(at: 1_200) != nil, "first reminder is due after twenty confirmed minutes")
    for second in 1_201...1_230 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.step == .first && clock.reminder(at: 1_230) != nil, "blocked speech does not advance the response window")
    clock.didFinishSpeech(at: 1_230.5)
    for second in 1_231...1_290 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.step == .response, "first response window starts after the actual speech end")
    clock.observe(.working, seated: true, at: 1_290.5)
    expect(clock.step == .second, "the ten-minute wait starts after the response minute")
    for second in 1_291...1_590 { clock.observe(.working, seated: true, at: Double(second)) }
    clock.observableGap()
    clock.observe(.working, seated: true, at: 2_190)
    expect(clock.reminder(at: 2_190) == nil, "ten minutes of unobserved time do not complete the wait")
    for second in 2_191...2_491 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.reminder(at: 2_491) != nil, "second reminder needs another ten minutes of observed desk work")
    clock.didFinishSpeech(at: 2_491)
    for second in 2_492...2_790 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.reminder(at: 2_790) == nil, "third reminder does not fire before five minutes")
    clock.observe(.working, seated: true, at: 2_791)
    expect(clock.reminder(at: 2_791) != nil, "third reminder fires at five minutes")
    clock.didFinishSpeech(at: 2_791)
    expect(clock.snapshot(at: 2_792).remainingSeconds == 60 && clock.reminder(at: 2_850) == nil,
           "third speech opens a fresh one-minute rest, which doesn't count still writing")
    for second in 2_792...2_851 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.reminder(at: 2_851) != nil, "ongoing desk work can be reminded after sixty seconds")
    for second in 2_852...2_877 { clock.observe(.resting, seated: true, at: Double(second)) }
    expect(clock.snapshot(at: 2_877).remainingSeconds == 35 && clock.reminder(at: 2_877) == nil,
           "the countdown starts with an observed break and protects the break from repeated speech")
    clock.observe(.unknown, seated: true, at: 2_878)
    expect(clock.snapshot(at: 2_878).remainingSeconds == 35 && clock.snapshot(at: 2_878).phase == .restPaused,
           "an uncertain frame pauses the countdown without consuming a rest second")
    for second in 2_879...2_883 { clock.observe(.working, seated: true, at: Double(second)) }
    expect(clock.snapshot(at: 2_883).remainingSeconds == 60, "four seconds of confirmed desk work restart the one-minute rest")
    for second in 2_884...2_944 { clock.observe(.resting, seated: false, at: Double(second)) }
    expect(clock.snapshot(at: 2_944).phase == .complete && clock.focused == 0,
           "taking the whole break out of the camera seat resets the round")

    var crossWindow = VisionStudyClock()
    for second in 0...1_200 { crossWindow.observe(.working, seated: true, at: Double(second)) }
    crossWindow.didFinishSpeech(at: 1_200)
    for second in 1_201...1_249 { crossWindow.observe(.working, seated: true, at: Double(second)) }
    for second in 1_250...1_270 { crossWindow.observe(.resting, seated: true, at: Double(second)) }
    expect(crossWindow.snapshot(at: 1_270).phase == .complete && crossWindow.step == .first,
           "a twenty-second break started before the first response window closes may finish afterwards")

    var quickGlance = VisionStudyClock()
    for second in 0...2 { quickGlance.observe(.resting, seated: true, at: Double(second)) }
    expect(quickGlance.protectsAbsence, "a steady seated break can continue away from the desk")
    for second in 3...8 { quickGlance.observe(.working, seated: true, at: Double(second)) }
    expect(!quickGlance.protectsAbsence, "returning to work before finishing a break clears its leave-seat protection")

    var rapidGlances = VisionStudyClock()
    rapidGlances.startBreak()
    for second in 0...10 { rapidGlances.observe(.resting, seated: true, at: Double(second)) }
    for beat in 1...28 {
        rapidGlances.observe(beat.isMultiple(of: 2) ? .resting : .working,
                            seated: true, at: 10 + Double(beat) * 0.5)
    }
    expect(rapidGlances.snapshot(at: 24).remainingSeconds ?? 20 >= 19,
           "alternating single frames still spend the shared six-second interruption budget")

    var exactResumption = VisionStudyClock()
    exactResumption.startBreak()
    exactResumption.observe(.resting, seated: true, at: 0)
    exactResumption.observe(.resting, seated: true, at: 1)
    for second in 2...6 { exactResumption.observe(.working, seated: true, at: Double(second)) }
    expect(exactResumption.snapshot(at: 6).phase == .working,
           "explicitly requested rest ends after exactly four seconds of confirmed writing")

    var interruptedCamera = VisionStudyClock()
    interruptedCamera.startBreak()
    for second in 0...10 { interruptedCamera.observe(.resting, seated: true, at: Double(second)) }
    interruptedCamera.observableGap()
    expect(interruptedCamera.snapshot(at: 11).phase == .restPaused
           && interruptedCamera.snapshot(at: 11).remainingSeconds == 10,
           "a camera gap keeps the paused rest visible and freezes its last second count")
    interruptedCamera.observe(.resting, seated: true, at: 120)
    expect(interruptedCamera.snapshot(at: 120).remainingSeconds == 20,
           "rest after a real capture gap requires renewed evidence and receives no gap credit")

    let origin = Date(timeIntervalSince1970: 1_700_000_000)
    let seatAnchor = VisionSeatAnchor(centerX: 0.5, centerY: 0.5, shoulderWidth: 0.2)
    let neutral = VisionPostureFrameSample(confidence: 1, shoulderAngleDeg: 0, headTiltDeg: 0,
                                           headToShoulderRatio: 0.55, scaleMetric: 0.2, forwardLeanOffset: 0,
                                           seat: seatAnchor)
    let baseline = VisionCalibrationBaseline(mode: .homework, shoulderAngleDeg: 0, headTiltDeg: 0,
                                             headToShoulderRatio: 0.55, scaleMetric: 0.2, forwardLeanOffset: 0,
                                             calibratedAt: VisionTime.string(from: origin), deviceName: "Test Camera", seat: seatAnchor)
    var tierEngine = VisionEngine(settings: .current)
    tierEngine.notePermission(.granted)
    _ = tierEngine.setMode(.computer, at: origin)
    var computerBaseline = baseline
    computerBaseline.mode = .computer
    tierEngine.replaceCalibrations(VisionCalibrationStore(computer: computerBaseline))
    var moderatelyClose = neutral
    moderatelyClose.seat?.shoulderWidth = 0.25
    for second in 0...4 {
        _ = tierEngine.ingest(VisionFrameObservation(at: origin.addingTimeInterval(Double(second)), lumaMean: 0.5,
                          lumaStdDev: 0.2, personDetected: true, posture: moderatelyClose), monotonicAt: Double(second))
    }
    let relaxedMetrics = tierEngine.peekReport().liveMetrics
    expect(relaxedMetrics?.shoulderWidth == 0.25 && relaxedMetrics?.activeIssues == []
           && relaxedMetrics?.appliedReminderLevel == .relaxed,
           "25 percent closer remains inside the relaxed limit")
    var stricter = tierEngine.settings
    stricter.reminderLevels?.computer = .strict
    tierEngine.replaceSettings(stricter)
    _ = tierEngine.ingest(VisionFrameObservation(at: origin.addingTimeInterval(5), lumaMean: 0.5,
                      lumaStdDev: 0.2, personDetected: true, posture: moderatelyClose), monotonicAt: 5)
    let strictMetrics = tierEngine.peekReport().liveMetrics
    expect(strictMetrics?.shoulderWidth == relaxedMetrics?.shoulderWidth
           && strictMetrics?.activeIssues == [.tooClose] && strictMetrics?.voiceThresholdSec == 20
           && strictMetrics?.appliedReminderLevel == .strict,
           "an unchanged pose crosses the new threshold immediately after a settings update")
    verifyPartialPoseTracking(at: origin)
    verifyObscuredPostureReminders(at: origin)

    var reminder = VisionReminderCoordinator()
    func observe(_ second: Int, posture: VisionPostureFrameSample?, level: VisionReminderLevel = .relaxed,
                 person: Bool? = nil, regions: [VisionPersonRegion] = []) {
        let at = Double(second)
        reminder.observe(frame: VisionFrameObservation(at: origin.addingTimeInterval(at), lumaMean: 0.5,
                         lumaStdDev: 0.2, personDetected: person ?? (posture != nil), posture: posture, regions: regions),
                         mode: .homework, baseline: baseline, level: level, direction: .right, at: at)
    }
    func due(_ second: Int, _ level: VisionReminderLevel = .hell) -> VisionReminderIntent? {
        reminder.next(mode: .homework, level: level, seatedSeconds: 0, sedentaryMinutes: 35, at: Double(second))
    }
    for second in 0...4 { observe(second, posture: neutral) }
    var lowHead = neutral
    lowHead.headToShoulderRatio = 0.20
    observe(5, posture: lowHead, level: .hell)
    expect(reminder.issues.isEmpty, "dropping the head while writing does not trigger a posture issue even in the strongest tier")
    var backwards = neutral
    backwards.forwardLeanOffset = -0.5
    observe(6, posture: backwards, level: .hell)
    expect(reminder.issues.isEmpty, "leaning away from the desk does not trigger the signed forward-lean threshold")
    var standing = neutral
    standing.seat?.centerY = 0.7
    let standingInFrame = VisionFrameObservation(at: origin, lumaMean: 0.5, lumaStdDev: 0.2, personDetected: true,
        posture: standing, regions: [VisionPersonRegion(minX: 0.3, maxX: 0.7, minY: 0.1, maxY: 0.9)])
    expect(VisionSeatTracker.evidence(frame: standingInFrame, seat: seatAnchor) == .leftSeat,
           "standing up from the calibrated seat counts as leaving even in a visible body rectangle")
    var occupiedByAnotherDetectedBody = standingInFrame
    occupiedByAnotherDetectedBody.otherPostures = [neutral]
    expect(VisionSeatTracker.evidence(frame: occupiedByAnotherDetectedBody, seat: seatAnchor) == .seated,
           "a standing passerby does not override the seated pose detected in the calibrated seat")
    for second in 7...30 { observe(second, posture: nil) }
    expect(due(30) == nil, "a suspected departure is not announced early")
    for second in 31...32 { observe(second, posture: nil) }
    let first = due(32)
    expect(first?.kind == .away, "a normal unplanned departure gets a voice response after twenty-five seconds")
    if let first {
        let unplayed = reminder.reserve(first)
        reminder.didFinish(unplayed, played: false, at: 32)
        expect(due(32) == first, "an interrupted cue consumes no cooldown or absence count")
        let played = reminder.reserve(first)
        reminder.didFinish(played, played: true, at: 32)
    }
    for second in 33...121 { observe(second, posture: nil) }
    expect(due(121) == nil, "the strongest tier still enforces the ninety-second away interval")
    observe(122, posture: nil)
    expect(due(122)?.kind == .away, "away repeat becomes available at the configured interval")
    let oldAway = due(122).map { reminder.reserve($0) }
    for second in 123...126 { observe(second, posture: neutral) }
    for second in 127...152 { observe(second, posture: nil) }
    if let oldAway { reminder.didFinish(oldAway, played: true, at: 152) }
    for second in 153...182 { observe(second, posture: nil) }
    expect(due(182)?.kind == .away, "old speech completion cannot consume the first cue of a later absence")
    reminder.freeze()
    expect(due(183) == nil && reminder.seat.state == .unknown, "disconnect cannot produce an away voice")
    for second in 184...187 { observe(second, posture: neutral) }
    expect(due(187) == nil && reminder.seat.state == .present, "stable return clears the old absence")

    var closer = neutral
    closer.seat?.shoulderWidth = 0.27
    for second in 188...205 { observe(second, posture: closer) }
    var missingFace = closer
    missingFace.hasReliableHead = false
    observe(206, posture: missingFace)
    expect(reminder.durations[.tooClose] == 17 && reminder.issues.isEmpty,
           "missing a face anchor pauses only the corresponding detected issue")
    for second in 207...210 { observe(second, posture: closer) }
    expect(due(210, .relaxed)?.kind == .posture(.tooClose), "resumed evidence continues the saved posture duration")

    var upright = neutral
    upright.headToShoulderRatio += 0.22
    for second in 211...219 { observe(second, posture: upright) }
    let beforeGap = reminder.study.snapshot(at: 219).remainingSeconds
    reminder.observeUnknown(at: 219.5)
    expect(reminder.study.snapshot(at: 219.5).phase == .restPaused,
           "one obscured frame pauses rather than removing a running break")
    observe(220, posture: upright)
    expect(reminder.seat.state == .present && reminder.study.snapshot(at: 220).remainingSeconds == beforeGap,
           "one obscured frame neither requires seat reacquisition nor erases already observed rest")

    for second in 221...240 { observe(second, posture: closer) }
    reminder.observeUnknown(at: 240.5)
    expect(reminder.seat.state == .present && reminder.durations[.tooClose] == 19,
           "a single uncertain frame retains confirmed seating and pauses accumulated posture")
    observe(245, posture: closer)
    expect(reminder.seat.state == .unknown && reminder.durations.isEmpty,
           "a short uncertain frame cannot hide a subsequent capture gap")
    for second in 246...267 { observe(second, posture: closer) }
    for second in 268...271 { observe(second, posture: nil, person: true, regions: standingInFrame.regions) }
    expect(reminder.seat.state == .unknown && reminder.durations.isEmpty,
           "continuous missing pose data expires seat confirmation and its associated posture evidence")

    reminder = VisionReminderCoordinator()
    for second in 0...2_163 {
        observe(second, posture: neutral)
        if [1_203, 1_863, 2_163].contains(second), let intent = due(second) {
            let token = reminder.reserve(intent)
            reminder.didFinish(token, played: true, at: Double(second))
        }
    }
    for second in 2_164...2_189 { observe(second, posture: nil) }
    expect(reminder.seat.state == .outOfFrame && reminder.study.snapshot(at: 2_189).remainingSeconds == 35,
           "confirmed departure can contribute to a minute-long rest")
    reminder.observeUnknown(at: 2_192.5)
    observe(2_194, posture: nil)
    expect(reminder.study.snapshot(at: 2_194).remainingSeconds == 35,
           "a slow away sample followed by brief uncertainty pauses rest without a false capture gap")

    var outdatedStudy = VisionReminderCoordinator()
    let oldRound = outdatedStudy.reserve(VisionReminderIntent(kind: .study(.first), message: "旧提醒"))
    for second in 0...26 {
        let at = Double(second)
        let frame = VisionFrameObservation(at: origin.addingTimeInterval(at), lumaMean: 0.5, lumaStdDev: 0.2,
                                           personDetected: second > 21, posture: second > 21 ? neutral : nil)
        outdatedStudy.observe(frame: frame, mode: .homework, baseline: baseline, level: .relaxed, direction: .right, at: at)
    }
    outdatedStudy.didFinish(oldRound, played: true, at: 27)
    expect(outdatedStudy.study.round == 1 && outdatedStudy.study.step == .first,
           "a completed rest prevents prior speech from advancing the new study round")

    var engine = VisionEngine(settings: .current)
    engine.notePermission(.granted)
    _ = engine.setMode(.homework, at: origin)
    engine.replaceCalibrations(VisionCalibrationStore(homework: baseline))
    for second in 0...4 {
        _ = engine.ingest(VisionFrameObservation(at: origin.addingTimeInterval(Double(second)), lumaMean: 0.5,
                          lumaStdDev: 0.2, personDetected: true, posture: neutral), monotonicAt: Double(second))
    }
    let report = engine.peekReport()
    let encoded = try? JSONEncoder().encode(report)
    let json = encoded.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
    expect(json?["seatState"] as? String == "present" && json?["study"] is [String: Any],
           "the native state report advertises its timing authority and current study state")
    _ = engine.startStudyBreak()
    expect(engine.peekReport().study?.phase == .restReady, "the console or offline voice can request a supervised rest")
    for second in 5...15 {
        _ = engine.ingest(VisionFrameObservation(at: origin.addingTimeInterval(Double(second)), lumaMean: 0.5,
                          lumaStdDev: 0.2, personDetected: true, posture: upright), monotonicAt: Double(second))
    }
    let pause = engine.ingest(VisionFrameAnalysis.failed(at: origin.addingTimeInterval(15.5)), monotonicAt: 15.5)
    let uncertain = engine.peekReport()
    expect(pause.changed && uncertain.presence == .present && uncertain.seatState == .present
           && uncertain.study?.phase == .restPaused && uncertain.study?.remainingSeconds == 10,
           "an isolated analysis failure publishes a paused countdown and a consistent confirmed seat")
    let wake = origin.addingTimeInterval(1_215.5)
    engine.forgetClockGap(at: wake)
    _ = engine.ingest(VisionFrameObservation(at: wake.addingTimeInterval(0.5), lumaMean: 0.5,
                      lumaStdDev: 0.2, personDetected: true, posture: upright), monotonicAt: 16)
    let afterWake = engine.peekReport()
    expect(afterWake.presence == .unknown && afterWake.seatState == .unknown
           && afterWake.study?.phase == .restPaused && afterWake.study?.remainingSeconds == 10,
           "sleep invalidates seat and pauses rest even if uptime advanced by less than a second")
    for second in 17...19 {
        _ = engine.ingest(VisionFrameObservation(at: wake.addingTimeInterval(Double(second) - 15.5), lumaMean: 0.5,
                          lumaStdDev: 0.2, personDetected: true, posture: upright), monotonicAt: Double(second))
    }
    let reacquired = engine.peekReport()
    expect(reacquired.presence == .present && reacquired.study?.remainingSeconds == 20,
           "post-wake seat reacquisition starts a fresh observed rest")
    var rotated = engine.settings
    rotated.cameraRotate180 = true
    engine.replaceSettings(rotated)
    expect(engine.calibrations.homework == nil, "flipping the camera discards the old seat calibration")
    print("VisionReminders: \(checks - start) checks passed (total \(checks))")
}

@MainActor
private func verifyObscuredPostureReminders(at origin: Date) {
    let seat = VisionSeatAnchor(centerX: 0.5, centerY: 0.5, shoulderWidth: 0.2)
    var baseline = VisionPostureDefaults.baseline(for: .computer, deviceName: nil)
    baseline.seat = seat
    baseline.headForward = VisionHeadForward(noseX: 0.5, noseNeckOffset: 0)
    let full = VisionPostureFrameSample(confidence: 1, shoulderAngleDeg: baseline.shoulderAngleDeg,
        headTiltDeg: baseline.headTiltDeg, headToShoulderRatio: baseline.headToShoulderRatio,
        scaleMetric: baseline.scaleMetric, forwardLeanOffset: baseline.forwardLeanOffset, seat: seat)
    let partial = VisionPartialPose(anchor: VisionJoint(x: 0.5, y: 0.5, confidence: 1),
        missingKeypoints: ["right_shoulder"], headForward: baseline.headForward, headTilt: nil, shoulderAngle: nil)

    var reminders = VisionReminderCoordinator()
    func observe(_ second: Int, full: VisionPostureFrameSample? = nil, partial: [VisionPartialPose] = [],
                 missing: [String] = [], mode: VisionActiveMode = .computer, level: VisionReminderLevel = .relaxed) {
        let time = Double(second)
        reminders.observe(frame: VisionFrameObservation(at: origin.addingTimeInterval(time), lumaMean: 0.5,
            lumaStdDev: 0.2, personDetected: full != nil || !partial.isEmpty, posture: full,
            missingKeypoints: missing, partialPoses: partial), mode: mode, baseline: baseline,
            level: level, direction: .right, at: time)
    }
    func due(_ second: Int, level: VisionReminderLevel, mode: VisionActiveMode = .computer) -> VisionReminderIntent? {
        reminders.next(mode: mode, level: level, seatedSeconds: 0, sedentaryMinutes: 50, at: Double(second))
    }

    for (level, threshold) in [(VisionReminderLevel.relaxed, 30), (.strict, 25), (.hell, 20), (.free, 45)] {
        reminders = VisionReminderCoordinator()
        for second in 0...4 { observe(second, full: full, level: level) }
        for second in 5...14 { observe(second, partial: [partial], level: level) }
        expect(reminders.seat.state == .present && reminders.issues.isEmpty && reminders.obscuredElapsed == 9,
               "\(level) seated shoulder loss is quiet for the first nine seconds")
        observe(15, partial: [partial], level: level)
        expect(reminders.issues == [.postureObscured] && reminders.durations[.postureObscured] == 10
               && due(15, level: level) == nil, "\(level) confirmed obscuration appears before it is due for speech")

        let firstVoice = 5 + threshold
        for second in 16..<firstVoice { observe(second, partial: [partial], level: level) }
        expect(due(firstVoice - 1, level: level) == nil, "\(level) does not speak before its obscuration threshold")
        observe(firstVoice, partial: [partial], level: level)
        guard let voice = due(firstVoice, level: level), voice.kind == .posture(.postureObscured) else {
            expect(false, "\(level) seated obscuration speaks at \(threshold) seconds")
            continue
        }
        expect(voice.message == "摄像头没看清你的肩膀，可能侧身或偏出画面了，请坐正一点哦。",
               "\(level) reports the shoulder that the camera could not see")
        let token = reminders.reserve(voice)
        expect(due(firstVoice, level: level) == nil, "an in-flight obscuration reminder cannot be queued twice")
        reminders.didFinish(token, played: true, at: Double(firstVoice))
        let repeatAt = firstVoice + Int(level.repeatSeconds)
        for second in (firstVoice + 1)..<repeatAt { observe(second, partial: [partial], level: level) }
        expect(due(repeatAt - 1, level: level) == nil, "\(level) throttles repeated obscuration speech during cooldown")
        observe(repeatAt, partial: [partial], level: level)
        expect(due(repeatAt, level: level) == voice, "\(level) permits repeated obscuration speech at the cooldown boundary")
        observe(repeatAt + 1, full: full, level: level)
        expect(reminders.issues.isEmpty && reminders.obscuredElapsed == 0 && reminders.obscuredMissingKeypoints.isEmpty,
               "one complete pose immediately clears \(level) obscuration")
    }

    var leaning = partial
    leaning.headForward = VisionHeadForward(noseX: 0.6, noseNeckOffset: 0.1)
    reminders = VisionReminderCoordinator()
    for second in 0...4 { observe(second, full: full) }
    for second in 5...55 { observe(second, partial: [leaning]) }
    expect(reminders.issues == [.slouch] && reminders.obscuredElapsed == 0
           && due(55, level: .relaxed)?.kind == .posture(.slouch), "measured slouch takes priority over a hidden shoulder")
    for second in 56...65 { observe(second, partial: [partial]) }
    expect(reminders.issues.isEmpty && reminders.obscuredElapsed == 9, "occlusion restarts when measured slouch clears")
    observe(66, partial: [partial])
    expect(reminders.issues == [.postureObscured], "ongoing obscuration qualifies after its own confirmation window")
    reminders.observeUnknown(at: 67)
    expect(reminders.issues.isEmpty && reminders.obscuredElapsed == 10, "unknown observations suspend reminders during the two-second tolerance")
    observe(68, partial: [partial])
    expect(reminders.issues == [.postureObscured], "fresh obscuration evidence within two seconds continues the window")
    reminders.observeUnknown(at: 69)
    reminders.observeUnknown(at: 71)
    expect(reminders.obscuredElapsed == 0 && reminders.obscuredMissingKeypoints.isEmpty, "unknown input beyond the tolerance clears obscuration")
    for second in 72...83 { observe(second, partial: [partial]) }
    reminders.freeze()
    expect(reminders.issues.isEmpty && reminders.obscuredElapsed == 0 && reminders.obscuredMissingKeypoints.isEmpty,
           "freezing clears confirmed obscuration and its previous timestamp")

    for second in 84...133 { observe(second, missing: ["person"]) }
    expect(reminders.seat.state == .outOfFrame && reminders.issues.isEmpty && reminders.obscuredElapsed == 0,
           "empty frames confirm absence without treating person as a missing posture landmark")
    for second in 134...184 { observe(second, partial: [partial, partial], missing: ["right_shoulder"]) }
    expect(reminders.seat.state == .unknown && reminders.issues.isEmpty && reminders.obscuredElapsed == 0,
           "overlapping occupants cannot start an obscuration reminder")

    reminders = VisionReminderCoordinator()
    var rested = full
    rested.headToShoulderRatio += 0.22
    for second in 0...6 { observe(second, full: rested, mode: .homework) }
    for second in 7...57 { observe(second, partial: [partial], mode: .homework) }
    expect(reminders.study.hasRestInProgress && reminders.issues.isEmpty && reminders.obscuredElapsed == 0
           && due(57, level: .relaxed, mode: .homework) == nil,
           "a protected homework rest stays silent through prolonged ambiguous pose evidence")
}

@MainActor
private func verifyPartialPoseTracking(at origin: Date) {
    func joint(_ x: Double, _ y: Double, confidence: Double = 0.95) -> VisionJoint {
        VisionJoint(x: x, y: y, confidence: confidence)
    }
    let normalPose = VisionPoseMetricsInput(nose: joint(0.52, 0.66), leftEye: nil, rightEye: nil,
        leftEar: nil, rightEar: nil, neck: joint(0.50, 0.55), leftShoulder: joint(0.4, 0.5),
        rightShoulder: joint(0.6, 0.5), faceWidth: nil)
    guard let full = VisionPoseMetrics.sample(from: normalPose) else {
        expect(false, "fixture needs reliable shoulders and nose")
        return
    }
    var calibration = VisionCalibrationSession(mode: .computer, startedAt: origin, deviceName: "Test Camera", requiresSeat: true)
    for _ in 1...3 { calibration.add(full) }
    guard case .completed(let calibrated) = calibration.finalize(at: origin.addingTimeInterval(3)),
          let reference = calibrated.headForward else {
        expect(false, "a complete calibration stores the median nose and neck reference")
        return
    }
    var baseline = calibrated
    expect(reference.noseX == 0.52, "the reference is stored in corrected image coordinates")

    var occluded = normalPose
    occluded.rightShoulder = joint(0.6, 0.5, confidence: 0.1)
    guard let neutral = VisionPoseMetrics.partialSample(from: occluded) else {
        expect(false, "a visible neck and shoulder produce a partial sample")
        return
    }
    expect(VisionPoseMetrics.sample(from: occluded) == nil && neutral.missingKeypoints == ["right_shoulder"]
        && neutral.shoulderAngle == nil, "the missing shoulder is never reconstructed")
    var sideOn = normalPose
    sideOn.leftShoulder = joint(0.5, 0.5)
    sideOn.rightShoulder = joint(0.501, 0.514)
    guard let overlap = VisionPoseMetrics.partialSample(from: sideOn) else {
        expect(false, "a side-on body still provides local pose evidence")
        return
    }
    expect(VisionPoseMetrics.sample(from: sideOn) == nil && overlap.shoulderAngle == nil
        && overlap.missingKeypoints.isEmpty && overlap.headForward == reference,
        "overlapping shoulder projections disable the unstable angle but preserve the available landmarks")
    var raisedArm = occluded
    raisedArm.neck = joint(0.43, 0.57)
    guard let handInterference = VisionPoseMetrics.partialSample(from: raisedArm) else { return }
    var ahead = occluded
    ahead.nose = joint(0.60, 0.63)
    guard let forward = VisionPoseMetrics.partialSample(from: ahead) else { return }
    var hiddenHead = ahead
    hiddenHead.nose = nil
    hiddenHead.neck = nil
    guard let missing = VisionPoseMetrics.partialSample(from: hiddenHead) else { return }
    expect(missing.headForward == nil && missing.missingKeypoints == ["right_shoulder", "nose", "neck"],
           "a visible shoulder alone keeps a local anchor without inventing head measurements")
    var edgePose = neutral
    edgePose.anchor.x = 0.93

    func frame(_ time: Int, full: VisionPostureFrameSample? = nil, partial: [VisionPartialPose] = []) -> VisionFrameObservation {
        VisionFrameObservation(at: origin.addingTimeInterval(Double(time)), lumaMean: 0.5, lumaStdDev: 0.2,
                               personDetected: full != nil || !partial.isEmpty, posture: full, partialPoses: partial)
    }
    var coordinator = VisionReminderCoordinator()
    func observe(_ time: Int, full: VisionPostureFrameSample? = nil, partial: [VisionPartialPose] = []) {
        coordinator.observe(frame: frame(time, full: full, partial: partial), mode: .computer, baseline: baseline,
                            level: .relaxed, direction: .right, at: Double(time))
    }
    func due(_ time: Int) -> VisionReminderIntent? {
        coordinator.next(mode: .computer, level: .relaxed, seatedSeconds: 0, sedentaryMinutes: 50, at: Double(time))
    }
    for time in 0...4 { observe(time, full: full) }
    observe(5, partial: [forward])
    expect(coordinator.seat.state == .present && coordinator.currentPartialPose == nil && coordinator.headForwardDelta == nil,
           "the first partial frame preserves the seat briefly without publishing posture measurements")
    for time in 6...10 { observe(time, partial: [neutral]) }
    for time in 11...12 { observe(time, partial: [handInterference]) }
    expect(coordinator.seat.state == .present && coordinator.issues.isEmpty && coordinator.headForwardDelta == 0,
           "raising a hand or shifting only the neck cannot look like forward head travel")
    for time in 13...57 { observe(time, partial: [forward]) }
    expect(due(57) == nil && coordinator.issues == [.slouch],
           "sustained forward head travel does not assert closeness or bypass the 45-second threshold")
    observe(58, partial: [forward])
    let reminder = due(58)
    expect(reminder?.kind == .posture(.slouch) && reminder?.message.contains("头有点向前伸") == true,
           "the sustained partial posture uses the existing slouch cooldown and truthful voice wording")
    if let reminder {
        let token = coordinator.reserve(reminder)
        coordinator.didFinish(token, played: true, at: 58)
    }
    observe(59, partial: [missing])
    expect(coordinator.seat.state == .present && coordinator.issues.isEmpty && coordinator.durations[.slouch] == 45,
           "losing the nose and neck briefly pauses the issue while the seat remains credible")
    observe(60, partial: [missing])
    observe(61, partial: [missing])
    expect(coordinator.durations[.slouch] == nil && due(61) == nil, "losing evidence for more than two seconds clears the issue")
    for time in 62...109 { observe(time, partial: [forward]) }
    expect(due(109) == nil, "the currently selected tier still governs repeated partial reminders")
    observe(110, full: full)
    observe(111, partial: [neutral])
    observe(112, full: full)
    expect(coordinator.currentPosture == nil, "separated full-visibility frames do not confirm recovery")
    coordinator.observe(frame: frame(114, full: full), mode: .computer, baseline: baseline,
                        level: .relaxed, direction: .right, at: 114.5)
    expect(coordinator.currentPosture == nil, "a gap longer than two seconds cannot pair full-visibility frames")
    observe(115, full: full)
    expect(coordinator.currentPosture == full && coordinator.currentPartialPose == nil, "two consecutive full frames recover complete detection")
    for time in 116...119 { observe(time, full: full, partial: [neutral]) }
    expect(coordinator.seat.state == .unknown && due(119) == nil, "two poses overlapping the seat cannot be attributed to its occupant")
    for time in 120...123 { observe(time, full: full) }
    observe(124)
    for time in 125...148 { observe(time, partial: [edgePose]) }
    expect(coordinator.seat.state == .candidateAway && due(148) == nil, "an edge pose without a person rectangle preserves the absence debounce")
    observe(149, partial: [edgePose])
    expect(coordinator.seat.state == .leftSeat && due(149)?.kind == .away, "an edge pose outside the seat doesn't reset confirmed absence")
    observe(150)
    expect(coordinator.seat.state == .outOfFrame && due(150)?.kind == .away, "empty frames still qualify as away")

    var settings = VisionSettings.current
    settings.forwardDirections = VisionModeValues(computer: .right, homework: nil)
    var engine = VisionEngine(settings: settings)
    engine.notePermission(.granted)
    _ = engine.setMode(.computer, at: origin)
    engine.replaceCalibrations(VisionCalibrationStore(computer: baseline))
    for time in 0...4 { _ = engine.ingest(frame(time, full: full), monotonicAt: Double(time)) }
    _ = engine.ingest(frame(5, partial: [neutral]), monotonicAt: 5)
    let firstPartial = engine.peekReport()
    expect(firstPartial.presence == .present && firstPartial.liveMetrics?.partialPose == nil
        && firstPartial.liveMetrics?.confidence == 0, "an unconfirmed partial frame leaves the last seat state but publishes no posture data")
    _ = engine.ingest(frame(6, partial: [neutral]), monotonicAt: 6)
    let report = engine.peekReport()
    expect(report.presence == .present && report.postureState == .unknown && report.liveMetrics?.partialPose == true
        && report.liveMetrics?.missingKeypoints == ["right_shoulder"],
        "the report shows partial observation instead of a false good posture or absence")
    _ = engine.ingest(frame(7, partial: [overlap]), monotonicAt: 7)
    let overlappingMetrics = engine.peekReport().liveMetrics
    expect(overlappingMetrics?.partialPose == true && overlappingMetrics?.hasShoulderAngle == false
        && overlappingMetrics?.missingKeypoints == nil, "overlapping points are not labeled missing")
    var nearLeft = neutral
    nearLeft.anchor.x = 0.35
    var nearRight = neutral
    nearRight.anchor.x = 0.65
    nearRight.headTilt = 30
    _ = engine.ingest(frame(8, partial: [nearLeft]), monotonicAt: 8)
    _ = engine.ingest(frame(9, partial: [nearRight]), monotonicAt: 9)
    let jumpingMetrics = engine.peekReport().liveMetrics
    expect(jumpingMetrics?.partialPose == nil && jumpingMetrics?.hasHeadTilt == false,
           "a jumping local anchor cannot publish head tilt from an unconfirmed association")
    _ = engine.ingest(frame(10, full: full), monotonicAt: 10)
    let recoveringMetrics = engine.peekReport().liveMetrics
    expect(recoveringMetrics?.confidence == 0 && recoveringMetrics?.missingKeypoints == nil,
           "the first recovered frame needs confirmation without inventing missing joints")

    var writing = VisionReminderCoordinator()
    baseline.mode = .homework
    var bowed = occluded
    bowed.nose = joint(0.52, 0.58)
    guard let naturallyBowed = VisionPoseMetrics.partialSample(from: bowed) else { return }
    for time in 0...5 {
        writing.observe(frame: frame(time, full: full), mode: .homework, baseline: baseline,
                        level: .hell, direction: .right, at: Double(time))
    }
    let focused = writing.study.focused
    for time in 6...10 {
        writing.observe(frame: frame(time, partial: [naturallyBowed]), mode: .homework, baseline: baseline,
                        level: .hell, direction: .right, at: Double(time))
    }
    expect(writing.issues.isEmpty && writing.study.focused == focused,
           "ordinary vertical bowing is silent and uncertain rest or work does not advance the clock")
    writing.startBreak()
    for time in 11...60 {
        writing.observe(frame: frame(time, partial: [forward]), mode: .homework, baseline: baseline,
                        level: .hell, direction: .right, at: Double(time))
    }
    expect(writing.issues.isEmpty && writing.study.snapshot(at: 60).remainingSeconds == 20,
           "a requested break pauses when it cannot be verified and keeps other posture prompts quiet")
    for time in 61...81 {
        writing.observe(frame: frame(time, partial: [edgePose]), mode: .homework, baseline: baseline,
                        level: .hell, direction: .right, at: Double(time))
    }
    expect(writing.study.snapshot(at: 81).phase == .complete,
           "a visible person away from the seat can complete a planned break without a person rectangle")

    // Regression: 3-frame median smoothing suppresses single-frame shoulder spikes while preserving real tilt,
    // and baseline-relative foreshortening disables unstable shoulder angle in oblique writing posture.
    var smoothed = VisionReminderCoordinator()
    let hwSeat = VisionSeatAnchor(centerX: 0.58, centerY: 0.46, shoulderWidth: 0.24)
    let hwBase = VisionCalibrationBaseline(
        mode: .homework, shoulderAngleDeg: -2, headTiltDeg: 0, headToShoulderRatio: 0.6,
        scaleMetric: 0.24, forwardLeanOffset: -0.35, calibratedAt: VisionTime.string(from: origin),
        deviceName: "Brio 505", seat: hwSeat
    )
    func hwSample(angle: Double, span: Double = 0.22) -> VisionPostureFrameSample {
        VisionPostureFrameSample(
            confidence: 0.92, shoulderAngleDeg: angle, headTiltDeg: 0, headToShoulderRatio: 0.6,
            scaleMetric: 0.24, forwardLeanOffset: -0.35, seat: hwSeat,
            hasShoulderAngle: true, shoulderHorizontalSpan: span
        )
    }
    for sec in 0...4 {
        smoothed.observe(frame: frame(sec, full: hwSample(angle: -2)), mode: .homework, baseline: hwBase,
                         level: .strict, direction: nil, at: Double(sec))
    }
    smoothed.observe(frame: frame(5, full: hwSample(angle: 20)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 5)
    expect(smoothed.issues.isEmpty && abs((smoothed.currentPosture?.shoulderAngleDeg ?? 99) - (-2)) < 0.01,
           "a single jitter frame (+20 deg) is rejected by 3-frame median smoothing")
    smoothed.observe(frame: frame(6, full: hwSample(angle: -1)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 6)
    expect(smoothed.issues.isEmpty, "returning to level shoulders keeps shoulderUneven clear")

    smoothed.observe(frame: frame(7, full: hwSample(angle: 18)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 7)
    smoothed.observe(frame: frame(8, full: hwSample(angle: 18)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 8)
    expect(smoothed.issues.contains(.shoulderUneven),
           "sustained uneven shoulders (>=2 of 3 frames) still trigger shoulderUneven in strict mode")

    // Foreshortened horizontal span (< 55% of calibrated 0.24 = 0.132) disables shoulder angle instead of false alerting
    smoothed.observe(frame: frame(9, full: hwSample(angle: 24, span: 0.10)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 9)
    expect(smoothed.currentPosture?.hasShoulderAngle == false && !smoothed.issues.contains(.shoulderUneven),
           "foreshortened oblique shoulders (<55% calibrated width) suspend shoulder angle instead of false alerting")

    // Partial pose must ALSO obey the 55% baseline shoulder-width gate (not bypass it at 0.08)
    let foreshortenedPartial = VisionPartialPose(
        anchor: VisionJoint(x: 0.58, y: 0.46, confidence: 0.9),
        missingKeypoints: ["nose"],
        headForward: nil,
        headTilt: nil,
        shoulderAngle: 24,
        shoulderHorizontalSpan: 0.10
    )
    smoothed.observe(frame: frame(10, full: hwSample(angle: -2)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 10)
    smoothed.observe(frame: frame(11, partial: [foreshortenedPartial]), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 11)
    smoothed.observe(frame: frame(12, partial: [foreshortenedPartial]), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 12)
    expect(smoothed.currentPartialPose?.shoulderAngle == nil && !smoothed.issues.contains(.shoulderUneven),
           "partial pose also disables foreshortened shoulders below 55% calibrated width")

    // Brief unknown frame clears shoulder angle history so post-gap recovery starts fresh
    smoothed.observe(frame: frame(13, full: hwSample(angle: 18)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 13)
    smoothed.observe(frame: frame(14, full: hwSample(angle: 18)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 14)
    smoothed.observeUnknown(at: 14.5)
    smoothed.observe(frame: frame(15, full: hwSample(angle: -2)), mode: .homework, baseline: hwBase,
                     level: .strict, direction: nil, at: 15)
    expect(abs((smoothed.currentPosture?.shoulderAngleDeg ?? 99) - (-2)) < 0.01 && !smoothed.issues.contains(.shoulderUneven),
           "unknown frame clears pre-gap shoulder history so recovery reflects current level posture")
}
