import Foundation

enum VisionReminderLevel: String, Codable, Equatable, Sendable {
    case free, relaxed, strict, hell

    var repeatSeconds: TimeInterval {
        switch self {
        case .free: 600
        case .relaxed: 300
        case .strict: 180
        case .hell: 90
        }
    }

    var limits: (proximity: Double, lean: Double?, shoulder: Double?, sideTilt: Double?, lowHead: Double?) {
        switch self {
        case .free: (0.35, nil, nil, nil, nil)
        case .relaxed: (0.28, 0.30, nil, nil, nil)
        case .strict: (0.22, 0.24, 14, nil, 0.35)
        case .hell: (0.16, 0.18, 10, 15, 0.25)
        }
    }

    func duration(for issue: PostureIssueKind) -> Int {
        switch issue {
        case .tooClose: self == .free ? 40 : 20
        case .slouch: 45
        case .postureObscured:
            switch self {
            case .free: 45
            case .relaxed: 30
            case .strict: 25
            case .hell: 20
            }
        default: 25
        }
    }
}

enum VisionForwardDirection: String, Codable, Equatable, Sendable {
    case left, right

    var sign: Double { self == .left ? -1 : 1 }
}

struct VisionModeValues<Value: Codable & Equatable & Sendable>: Codable, Equatable, Sendable {
    var computer: Value?
    var homework: Value?

    subscript(_ mode: VisionActiveMode) -> Value? {
        mode == .computer ? computer : homework
    }
}

struct VisionSeatAnchor: Codable, Equatable, Sendable {
    var centerX: Double
    var centerY: Double
    var shoulderWidth: Double

    func contains(_ body: VisionSeatAnchor) -> Bool {
        contains(x: body.centerX, y: body.centerY)
    }

    func contains(x: Double, y: Double) -> Bool {
        abs(x - centerX) <= max(0.13, shoulderWidth * 0.85)
            && abs(y - centerY) <= max(0.10, shoulderWidth * 0.65)
    }
}

struct VisionPersonRegion: Equatable, Sendable {
    var minX: Double
    var maxX: Double
    var minY: Double
    var maxY: Double

    func contains(_ seat: VisionSeatAnchor) -> Bool {
        (minX...maxX).contains(seat.centerX) && (minY...maxY).contains(seat.centerY)
    }
}

enum VisionSeatState: String, Codable, Equatable, Sendable {
    case present
    case candidateAway = "candidate_away"
    case leftSeat = "left_seat"
    case outOfFrame = "out_of_frame"
    case unknown

    var isAway: Bool { self == .leftSeat || self == .outOfFrame }
    var presence: VisionPresenceState {
        if isAway { return .away }
        return self == .present ? .present : .unknown
    }
}

struct VisionSeatTracker: Equatable, Sendable {
    enum Evidence: Equatable, Sendable { case seated, leftSeat, outOfFrame, unknown }

    private(set) var state = VisionSeatState.unknown
    private(set) var hasSeenSeated = false
    private var seatedSince: TimeInterval?
    private var lastSeatedAt: TimeInterval?
    private var seatedFrames = 0
    private var awaySince: TimeInterval?

    mutating func observe(_ evidence: Evidence, at now: TimeInterval) {
        switch evidence {
        case .unknown:
            if state == .present, let lastSeatedAt, now - lastSeatedAt <= 3 { return }
            invalidate()
        case .seated:
            lastSeatedAt = now
            if seatedSince == nil { seatedSince = now }
            seatedFrames += 1
            guard seatedFrames >= 3, now - (seatedSince ?? now) >= 3 else { return }
            state = .present
            hasSeenSeated = true
            awaySince = nil
        case .leftSeat, .outOfFrame:
            // A single returning frame neither clears an absence nor cancels the next repeat.
            seatedSince = nil
            seatedFrames = 0
            lastSeatedAt = nil
            if awaySince == nil { awaySince = now }
            if now - (awaySince ?? now) >= 25 {
                state = evidence == .leftSeat ? .leftSeat : .outOfFrame
            } else {
                state = .candidateAway
            }
        }
    }

    mutating func invalidate() {
        state = .unknown
        seatedSince = nil
        lastSeatedAt = nil
        seatedFrames = 0
        awaySince = nil
    }

    static func evidence(frame: VisionFrameObservation, seat: VisionSeatAnchor?) -> Evidence {
        guard let seat else {
            if !frame.personDetected { return .outOfFrame }
            return frame.posture != nil ? .seated : .unknown
        }
        if frame.postures.contains(where: { $0.seat.map(seat.contains) ?? false }) { return .seated }
        if frame.postures.compactMap(\.seat).contains(where: {
            abs($0.centerX - seat.centerX) <= max(0.13, seat.shoulderWidth * 0.85)
                && $0.centerY - seat.centerY > max(0.14, seat.shoulderWidth * 0.75)
        }) { return .leftSeat }
        if frame.regions.contains(where: { $0.contains(seat) }) { return .unknown }
        return frame.personDetected ? .leftSeat : .outOfFrame
    }
}

enum VisionStudyPhase: String, Codable, Equatable, Sendable {
    case working, waiting, resting, complete, unknown
    case restReady = "rest_ready"
    case restPaused = "rest_paused"
}

struct VisionStudyProgress: Equatable, Sendable, Codable {
    var phase: VisionStudyPhase
    var focusedSeconds: Int
    var remainingSeconds: Int?
    var restTargetSeconds: Int?
    var plannedBreak: Bool

    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(phase, forKey: .phase)
        try values.encode(focusedSeconds, forKey: .focusedSeconds)
        try values.encode(remainingSeconds, forKey: .remainingSeconds)
        try values.encode(restTargetSeconds, forKey: .restTargetSeconds)
        try values.encode(plannedBreak, forKey: .plannedBreak)
    }
}

struct VisionStudyClock: Equatable, Sendable {
    enum Evidence: Equatable, Sendable { case working, resting, unknown }
    enum Step: Int, Equatable, Sendable { case first, response, second, third, longBreak }

    private(set) var step = Step.first
    private(set) var focused: TimeInterval = 0
    private var waiting: TimeInterval = 0
    private var rest: TimeInterval = 0
    private var interrupted: TimeInterval = 0
    private var interruptionTotal: TimeInterval = 0
    private var didCompleteRest = false
    private var breakRequested = false
    private var plannedAwayRemaining: TimeInterval = 0
    private var protectionStarted = false
    private var completedWhileAway = false
    private(set) var evidence = Evidence.unknown
    private var previous: Evidence?
    private var lastAt: TimeInterval?
    private var lastVoiceEnd: TimeInterval?
    private var restNeedsRecheck = false
    private(set) var round = 0

    var target: Int { step == .longBreak ? 60 : 20 }
    var hasRestInProgress: Bool { rest > 0 && !didCompleteRest }
    var protectsObscuredPosture: Bool { breakRequested || evidence == .resting || hasRestInProgress || step == .longBreak }
    var protectsAbsence: Bool { plannedAwayRemaining > 0 }
    var managesDeparture: Bool { protectsAbsence || completedWhileAway }

    mutating func startBreak() {
        breakRequested = true
    }

    mutating func observableGap() {
        restNeedsRecheck = restNeedsRecheck || hasRestInProgress
        evidence = .unknown
        previous = nil
        lastAt = nil
    }

    mutating func observe(_ input: Evidence, seated: Bool, at now: TimeInterval, gapLimit: TimeInterval = 3) {
        let delta = lastAt.map { now - $0 } ?? 0
        let contiguous = delta >= 0 && delta <= gapLimit
        let elapsed = contiguous && previous == input ? delta : 0
        if !contiguous { restNeedsRecheck = restNeedsRecheck || hasRestInProgress }
        if restNeedsRecheck, input != .unknown {
            resetRest()
            restNeedsRecheck = false
        } else if contiguous, let prior = previous, prior != .resting, !restNeedsRecheck,
                  hasRestInProgress || protectsAbsence {
            // Include the tail up to the first changed frame. A short glance earns no rest
            // time even when both boundary frames are sampled in different states.
            interrupted += delta
            interruptionTotal += delta
            if prior == .unknown && (interrupted > 3 || interruptionTotal > 6) {
                if input == .unknown { restNeedsRecheck = hasRestInProgress }
                else { resetRest() }
            } else if prior == .working && (interrupted >= 4 || interruptionTotal > 6) {
                resetRest()
                plannedAwayRemaining = 0
                protectionStarted = false
                breakRequested = false
            }
        }
        if previous != input { interrupted = 0 }
        lastAt = now
        previous = input
        evidence = input

        if step == .response, input != .unknown { waiting += elapsed }
        if plannedAwayRemaining > 0, input != .unknown {
            plannedAwayRemaining = max(0, plannedAwayRemaining - elapsed)
        }
        switch input {
        case .working:
            if didCompleteRest {
                didCompleteRest = false
                completedWhileAway = false
                plannedAwayRemaining = 0
                protectionStarted = false
            }
            focused = min(86_400, focused + elapsed)
            if step == .response, waiting >= 60, !hasRestInProgress {
                step = .second
                waiting = 0
            } else if step == .second || step == .third {
                waiting += elapsed
            }
        case .resting:
            if didCompleteRest { return }
            interrupted = 0
            rest += elapsed
            if !protectionStarted, (breakRequested || (seated && rest >= 2) || step != .first) {
                plannedAwayRemaining = target == 60 ? 300 : 180
                protectionStarted = true
            }
            if rest >= Double(target) {
                completedWhileAway = !seated && plannedAwayRemaining > 0
                focused = 0
                step = .first
                waiting = 0
                breakRequested = false
                resetRest()
                didCompleteRest = true
                round += 1
            }
        case .unknown:
            break
        }
    }

    func reminder(at now: TimeInterval) -> String? {
        guard evidence == .working, !hasRestInProgress else { return nil }
        switch step {
        case .first: return focused >= 1_200 ? "先抬头看看远处，歇二十秒吧。" : nil
        case .response: return nil
        case .second: return waiting >= 600 ? "写完这行，记得看远处歇二十秒。" : nil
        case .third: return waiting >= 300 ? "先放下笔，看看远处或起来走走，休息一分钟。" : nil
        case .longBreak:
            return now - (lastVoiceEnd ?? now) >= 60 ? "先暂停写字，休息满一分钟再继续。" : nil
        }
    }

    mutating func didFinishSpeech(at now: TimeInterval) {
        lastVoiceEnd = now
        lastAt = now
        waiting = 0
        switch step {
        case .first: step = .response
        case .second: step = .third
        case .third:
            step = .longBreak
            resetRest()
        case .response, .longBreak: break
        }
    }

    func snapshot(at now: TimeInterval) -> VisionStudyProgress {
        let phase: VisionStudyPhase
        if evidence == .unknown {
            phase = hasRestInProgress || breakRequested || protectsAbsence || step == .longBreak ? .restPaused : .unknown
        }
        else if didCompleteRest { phase = .complete }
        else if hasRestInProgress { phase = evidence == .resting ? .resting : .restPaused }
        else if breakRequested || step == .longBreak { phase = .restReady }
        else if step != .first || reminder(at: now) != nil { phase = .waiting }
        else { phase = .working }
        let showsRest = phase == .restReady || phase == .resting || phase == .restPaused
        return VisionStudyProgress(
            phase: phase, focusedSeconds: Int(focused),
            remainingSeconds: showsRest ? max(0, target - Int(rest)) : nil,
            restTargetSeconds: showsRest ? target : nil, plannedBreak: plannedAwayRemaining > 0
        )
    }

    private mutating func resetRest() {
        rest = 0
        interrupted = 0
        interruptionTotal = 0
    }
}

struct VisionReminderIntent: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case away, study(VisionStudyClock.Step), posture(PostureIssueKind), sedentary }
    var kind: Kind
    var message: String
}

struct VisionReminderCoordinator: Equatable, Sendable {
    private(set) var seat = VisionSeatTracker()
    private(set) var study = VisionStudyClock()
    private(set) var now: TimeInterval = 0
    private(set) var currentPosture: VisionPostureFrameSample?
    private(set) var currentPartialPose: VisionPartialPose?
    private(set) var headForwardDelta: Double?
    private(set) var issues: [PostureIssueKind] = []
    private(set) var durations: [PostureIssueKind: TimeInterval] = [:]
    private(set) var lastPostureVoice: [PostureIssueKind: TimeInterval] = [:]
    private(set) var obscuredElapsed: TimeInterval = 0
    private(set) var obscuredMissingKeypoints: [String] = []
    private var lastObscuredAt: TimeInterval?
    private var lastSpeechEnd: TimeInterval?
    private var previousAt: TimeInterval?
    private var observationGapLimit: TimeInterval = 3
    private var lastSeenRest = false
    private var departureElapsed: TimeInterval = 0
    private var awayCount = 0
    private var wasConfirmedAway = false
    private var awayEpisodeActive = false
    private var absenceEpoch = 0
    private var observationEpoch = 0
    private var nextAwayRestDelay = false
    private var inFlight: Playback?
    private var lastSedentaryVoice: TimeInterval?
    private var settling = false
    private var priorPartialAnchor: VisionJoint?
    private var recoveringFullPose = false
    private var previousWasFullRecovery = false
    private var lastExceededAt: [PostureIssueKind: TimeInterval] = [:]
    private var shoulderAngleHistory: [Double] = []

    private static let shoulderAngleWindowSize = 3
    private static let minimumRelativeShoulderSpan = 0.55
    static let obscuredConfirmSeconds: TimeInterval = 10
    private static let obscuredBodyKeypoints: Set<String> = ["left_shoulder", "right_shoulder", "nose", "neck"]

    private struct Playback: Equatable, Sendable {
        var token: UUID
        var intent: VisionReminderIntent
        var absenceEpoch: Int
        var observationEpoch: Int
        var studyRound: Int
    }

    mutating func observe(frame: VisionFrameObservation, mode: VisionActiveMode, baseline: VisionCalibrationBaseline?,
                          level: VisionReminderLevel, direction: VisionForwardDirection?, at time: TimeInterval) {
        let (elapsed, gapLimit) = beginObservation(at: time)
        let selection = selectPose(frame: frame, anchor: baseline?.seat, elapsed: elapsed)
        let input = selection.evidence
        seat.observe(input, at: time)
        let seated = seat.state == .present && input == .seated
        var posture = previousWasFullRecovery ? nil : selection.full
        var partialPose = selection.partial
        let wasPartial = currentPartialPose != nil
        if seated, var sample = posture {
            if let baseline {
                if Self.hasReliableShoulderSpan(sample: sample, baseline: baseline) {
                    sample.shoulderAngleDeg = smoothShoulderAngle(sample.shoulderAngleDeg, reference: baseline.shoulderAngleDeg)
                } else {
                    sample.hasShoulderAngle = false
                    shoulderAngleHistory.removeAll()
                }
            } else if sample.hasShoulderAngle {
                sample.shoulderAngleDeg = smoothShoulderAngle(sample.shoulderAngleDeg, reference: 0)
            } else {
                shoulderAngleHistory.removeAll()
            }
            posture = sample
        } else if seated, var partial = partialPose {
            if let angle = partial.shoulderAngle,
               Self.hasReliableShoulderSpan(span: partial.shoulderHorizontalSpan, baseline: baseline) {
                partial.shoulderAngle = smoothShoulderAngle(angle, reference: baseline?.shoulderAngleDeg ?? 0)
            } else {
                partial.shoulderAngle = nil
                shoulderAngleHistory.removeAll()
            }
            partialPose = partial
        } else {
            shoulderAngleHistory.removeAll()
        }
        currentPosture = seated ? posture : nil
        currentPartialPose = seated ? partialPose : nil
        headForwardDelta = nil
        if seated {
            if awayEpisodeActive { absenceEpoch += 1 }
            awayEpisodeActive = false
            observationGapLimit = 3
            departureElapsed = 0
            awayCount = 0
            nextAwayRestDelay = false
        } else if seat.state.isAway, input != .seated, input != .unknown {
            awayEpisodeActive = true
            observationGapLimit = 5
            if wasConfirmedAway { departureElapsed += min(gapLimit, max(0, elapsed)) }
        }
        wasConfirmedAway = seat.state.isAway && input != .seated && input != .unknown
        settling = !seated && !wasConfirmedAway

        if mode == .homework {
            let evidence = studyEvidence(input: input, sample: posture, baseline: baseline)
            let previouslyManaged = study.managesDeparture
            study.observe(evidence, seated: seated, at: time, gapLimit: gapLimit)
            if !previouslyManaged && study.managesDeparture { departureElapsed = 0 }
            if study.managesDeparture, study.snapshot(at: time).phase == .complete, !seated, !nextAwayRestDelay {
                departureElapsed = 0
                nextAwayRestDelay = true
            }
        }

        var observations: [(PostureIssueKind, PostureEvidence)] = []
        if seated, let baseline {
            if let posture, mode != .homework || study.evidence == .working {
                observations = Self.postureEvidence(
                    sample: posture, baseline: baseline, mode: mode, level: level, direction: direction
                )
            } else if let partial = currentPartialPose, permitsPartialPosture(mode: mode) {
                if let head = partial.headForward, let reference = baseline.headForward,
                   let width = baseline.seat?.shoulderWidth, width >= 0.02, let direction {
                    headForwardDelta = head.displacement(from: reference, shoulderWidth: width, direction: direction)
                }
                observations = [
                    (.slouch, Self.compare(headForwardDelta, to: level.limits.lean)),
                    (.shoulderUneven, Self.compare(partial.shoulderAngle.map {
                        VisionAngle.undirectedDelta($0, baseline.shoulderAngleDeg)
                    }, to: level.limits.shoulder)),
                    (.headTilt, Self.compare(partial.headTilt.map {
                        VisionAngle.undirectedDelta($0, baseline.headTiltDeg)
                    }, to: level.limits.sideTilt)),
                ]
            }
        }
        if seat.state.isAway || seat.state == .unknown || (mode == .homework && study.evidence == .resting) {
            resetMeasuredPostureTracking()
        } else {
            updatePosture(observations, elapsed: wasPartial == (currentPartialPose != nil) ? elapsed : 0)
        }

        let missing = (selection.partial?.missingKeypoints ?? frame.missingKeypoints)
            .filter { Self.obscuredBodyKeypoints.contains($0) }
        if selection.full != nil || seat.state.isAway || input == .leftSeat || input == .outOfFrame
            || !frame.personDetected || protectsStudyRest(mode: mode) || !issues.isEmpty {
            resetObscuration()
        } else if !selection.multiPersonOverlap, !missing.isEmpty,
                  seated ? currentPartialPose != nil : baseline?.seat == nil || selection.hasSeatPresenceEvidence {
            let gap = lastObscuredAt.map { now - $0 }
            obscuredElapsed = gap.map { $0 <= 2 ? obscuredElapsed + max(0, $0) : 0 } ?? 0
            obscuredMissingKeypoints = missing
            lastObscuredAt = now
            if obscuredElapsed >= Self.obscuredConfirmSeconds {
                issues.append(.postureObscured)
                durations[.postureObscured] = obscuredElapsed
                lastExceededAt[.postureObscured] = now
            }
        } else {
            expireObscuration(at: now)
        }
    }

    private mutating func selectPose(frame: VisionFrameObservation, anchor: VisionSeatAnchor?, elapsed: TimeInterval)
        -> (evidence: VisionSeatTracker.Evidence, full: VisionPostureFrameSample?, partial: VisionPartialPose?,
            multiPersonOverlap: Bool, hasSeatPresenceEvidence: Bool) {
        let previousPartial = priorPartialAnchor
        let priorFullRecovery = previousWasFullRecovery
        priorPartialAnchor = nil
        previousWasFullRecovery = false
        guard let anchor else {
            let overlap = frame.postures.count + frame.partialPoses.count > 1 || frame.regions.count > 1
            return (VisionSeatTracker.evidence(frame: frame, seat: nil), frame.posture,
                    overlap ? nil : frame.partialPoses.first, overlap, !overlap && frame.personDetected)
        }
        let full = frame.postures.filter { $0.seat.map(anchor.contains) ?? false }
        let partial = frame.partialPoses.filter { anchor.contains(x: $0.anchor.x, y: $0.anchor.y) }
        let seatRegions = frame.regions.filter { $0.contains(anchor) }
        guard full.count + partial.count <= 1, seatRegions.count <= 1 else {
            return (.unknown, nil, nil, true, false)
        }
        if let sample = full.first {
            if recoveringFullPose, !priorFullRecovery || elapsed > 2 {
                previousWasFullRecovery = true
            } else {
                recoveringFullPose = false
            }
            return (.seated, sample, nil, false, true)
        }
        if let sample = partial.first {
            if seat.state == .present {
                recoveringFullPose = true
                priorPartialAnchor = sample.anchor
                let stable = previousPartial.map {
                    elapsed <= 2 && hypot($0.x - sample.anchor.x, $0.y - sample.anchor.y) <= max(0.08, anchor.shoulderWidth)
                } ?? false
                if stable { return (.seated, nil, sample, false, true) }
            }
            return (.unknown, nil, sample, false, true)
        }
        return (VisionSeatTracker.evidence(frame: frame, seat: anchor), nil, nil, false, !seatRegions.isEmpty)
    }

    private mutating func updatePosture(_ observations: [(PostureIssueKind, PostureEvidence)], elapsed: TimeInterval) {
        let previousIssues = issues
        issues = []
        for (issue, lastSeen) in lastExceededAt where now - lastSeen > 2 {
            let stillObserved = previousIssues.contains(issue)
                && observations.contains { $0.0 == issue && $0.1 == .exceeded }
            if stillObserved { continue }
            durations[issue] = nil
            lastExceededAt[issue] = nil
        }
        for (issue, observation) in observations {
            switch observation {
            case .exceeded:
                issues.append(issue)
                if previousIssues.contains(issue) { durations[issue, default: 0] += elapsed }
                lastExceededAt[issue] = now
            case .normal:
                durations[issue] = nil
                lastExceededAt[issue] = nil
            case .unavailable:
                break
            }
        }
    }

    private func permitsPartialPosture(mode: VisionActiveMode) -> Bool {
        mode != .homework || study.snapshot(at: now).phase == .unknown
    }

    private mutating func beginObservation(at time: TimeInterval) -> (TimeInterval, TimeInterval) {
        var elapsed = previousAt.map { time - $0 } ?? 0
        if elapsed < 0 || elapsed > observationGapLimit {
            freeze()
            elapsed = 0
        }
        now = time
        previousAt = time
        return (elapsed, observationGapLimit)
    }

    mutating func freeze() {
        observationEpoch += 1
        previousAt = nil
        observationGapLimit = 3
        seat.invalidate()
        study.observableGap()
        currentPosture = nil
        currentPartialPose = nil
        headForwardDelta = nil
        priorPartialAnchor = nil
        recoveringFullPose = false
        previousWasFullRecovery = false
        resetPostureTracking()
        wasConfirmedAway = false
        settling = true
        lastSeenRest = false
    }

    mutating func observeUnknown(at time: TimeInterval) {
        let (_, gapLimit) = beginObservation(at: time)
        seat.observe(.unknown, at: time)
        study.observe(.unknown, seated: false, at: time, gapLimit: gapLimit)
        currentPosture = nil
        currentPartialPose = nil
        headForwardDelta = nil
        priorPartialAnchor = nil
        previousWasFullRecovery = false
        shoulderAngleHistory.removeAll()
        if seat.state == .unknown { resetMeasuredPostureTracking() }
        else { updatePosture([], elapsed: 0) }
        expireObscuration(at: now)
        wasConfirmedAway = false
        settling = true
    }

    mutating func startBreak() { study.startBreak() }

    mutating func resetPostureTracking() {
        resetMeasuredPostureTracking()
        resetObscuration()
    }

    private mutating func resetMeasuredPostureTracking() {
        issues = []
        durations = [:]
        lastExceededAt = [:]
        shoulderAngleHistory = []
    }

    private mutating func expireObscuration(at time: TimeInterval) {
        if let lastObscuredAt, time - lastObscuredAt > 2 { resetObscuration() }
    }

    private mutating func resetObscuration() {
        obscuredElapsed = 0
        obscuredMissingKeypoints = []
        lastObscuredAt = nil
        durations[.postureObscured] = nil
        lastExceededAt[.postureObscured] = nil
    }

    private func protectsStudyRest(mode: VisionActiveMode) -> Bool {
        mode == .homework && study.protectsObscuredPosture
    }

    private mutating func smoothShoulderAngle(_ angle: Double, reference: Double) -> Double {
        shoulderAngleHistory.append(angle)
        if shoulderAngleHistory.count > Self.shoulderAngleWindowSize {
            shoulderAngleHistory.removeFirst(shoulderAngleHistory.count - Self.shoulderAngleWindowSize)
        }
        let deltas = shoulderAngleHistory.map { VisionAngle.normalizeUndirected($0 - reference) }
        guard let medianDelta = VisionStats.median(deltas) else { return angle }
        return VisionAngle.normalizeUndirected(reference + medianDelta)
    }

    static func hasReliableShoulderSpan(sample: VisionPostureFrameSample, baseline: VisionCalibrationBaseline) -> Bool {
        guard sample.hasShoulderAngle else { return false }
        return hasReliableShoulderSpan(span: sample.shoulderHorizontalSpan, baseline: baseline)
    }

    static func hasReliableShoulderSpan(span: Double?, baseline: VisionCalibrationBaseline?) -> Bool {
        guard let span else { return true }
        let baseWidth = baseline?.seat?.shoulderWidth ?? 0
        let minimumSpan = baseWidth >= 0.02
            ? max(VisionPoseMetrics.minimumShoulderHorizontalSpan, baseWidth * minimumRelativeShoulderSpan)
            : VisionPoseMetrics.minimumShoulderHorizontalSpan
        return span >= minimumSpan
    }

    mutating func acknowledgePosture(_ issue: PostureIssueKind?, dismissSedentary: Bool) {
        if let issue { lastPostureVoice[issue] = now }
        if dismissSedentary { lastSedentaryVoice = now }
    }

    func next(mode: VisionActiveMode, level: VisionReminderLevel, seatedSeconds: Int,
              sedentaryMinutes: Int, at time: TimeInterval) -> VisionReminderIntent? {
        guard time - now <= (seat.state.isAway ? 5 : 3), inFlight == nil,
              lastSpeechEnd.map({ time - $0 >= 30 }) ?? true else { return nil }
        let due = firstDueIssue(level: level, at: time)
        let obscured = due == .postureObscured && !protectsStudyRest(mode: mode)
        if seat.state == .unknown, obscured { return obscuredReminder(mode: mode) }
        guard !settling else { return nil }
        if seat.state.isAway {
            guard seat.hasSeenSeated, awayCount < 5, mode != .homework || !study.protectsAbsence,
                  (awayCount == 0 && !nextAwayRestDelay) || departureElapsed >= level.repeatSeconds else { return nil }
            return VisionReminderIntent(kind: .away, message: "座位空了，回来后再继续。")
        }
        guard seat.state == .present else { return nil }
        if mode == .homework, let message = study.reminder(at: time) {
            return VisionReminderIntent(kind: .study(study.step), message: message)
        }
        if obscured { return obscuredReminder(mode: mode) }
        if mode == .homework, study.evidence != .working || study.hasRestInProgress || study.step == .longBreak {
            guard currentPartialPose != nil, permitsPartialPosture(mode: mode) else { return nil }
        }
        if let issue = due, issue != .postureObscured {
            let message = issue == .slouch && currentPartialPose != nil
                ? "头有点向前伸，可以往回收一点。"
                : Self.postureMessage(mode: mode, issue: issue)
            return VisionReminderIntent(kind: .posture(issue), message: message)
        }
        if mode == .computer, seatedSeconds >= sedentaryMinutes * 60,
           lastSedentaryVoice.map({ time - $0 >= level.repeatSeconds }) ?? true {
            return VisionReminderIntent(kind: .sedentary, message: VisionAlertCopy.sedentary(severity: .voice))
        }
        return nil
    }

    private func obscuredReminder(mode: VisionActiveMode) -> VisionReminderIntent {
        let missingShoulder = obscuredMissingKeypoints.contains("left_shoulder")
            || obscuredMissingKeypoints.contains("right_shoulder")
        let message = switch (mode, missingShoulder) {
        case (.homework, true): "摄像头没看清你的肩膀，可能趴低或侧身了，请坐正露出双肩哦。"
        case (.computer, true): "摄像头没看清你的肩膀，可能侧身或偏出画面了，请坐正一点哦。"
        case (.homework, false): "摄像头没看清你的头部和坐姿，请抬抬头坐正一点哦。"
        case (.computer, false): "摄像头没看清你的头部，请坐正进入画面哦。"
        }
        return VisionReminderIntent(kind: .posture(.postureObscured), message: message)
    }

    func firstDueIssue(level: VisionReminderLevel, at time: TimeInterval) -> PostureIssueKind? {
        issues.first {
            durations[$0, default: 0] >= Double(level.duration(for: $0))
                && (lastPostureVoice[$0].map { time - $0 >= level.repeatSeconds } ?? true)
        }
    }

    mutating func reserve(_ intent: VisionReminderIntent) -> UUID {
        let token = UUID()
        inFlight = Playback(token: token, intent: intent, absenceEpoch: absenceEpoch,
                            observationEpoch: observationEpoch, studyRound: study.round)
        return token
    }

    mutating func cancelReservation(_ token: UUID) {
        if inFlight?.token == token { inFlight = nil }
    }

    mutating func didFinish(_ token: UUID, played: Bool, at time: TimeInterval) {
        guard let playback = inFlight, playback.token == token else { return }
        inFlight = nil
        guard played else { return }
        lastSpeechEnd = time
        guard playback.observationEpoch == observationEpoch else { return }
        switch playback.intent.kind {
        case .away:
            guard playback.absenceEpoch == absenceEpoch, seat.state.isAway, !settling else { return }
            awayCount += 1
            departureElapsed = 0
        case .study(let step):
            guard playback.studyRound == study.round, study.step == step else { return }
            study.didFinishSpeech(at: time)
        case .posture(let issue): lastPostureVoice[issue] = time
        case .sedentary: lastSedentaryVoice = time
        }
    }

    private mutating func studyEvidence(input: VisionSeatTracker.Evidence, sample: VisionPostureFrameSample?,
                                        baseline: VisionCalibrationBaseline?) -> VisionStudyClock.Evidence {
        switch input {
        case .leftSeat, .outOfFrame:
            lastSeenRest = true
            return .resting
        case .unknown:
            return .unknown
        case .seated:
            guard seat.state == .present, let sample else { return .unknown }
            if !sample.hasReliableHead { return lastSeenRest ? .unknown : .working }
            guard let baseline, baseline.seat != nil, baseline.headToShoulderRatio > 0 else { return .working }
            let lift = sample.headToShoulderRatio - baseline.headToShoulderRatio
            let liftThreshold = lastSeenRest ? 0.10 : 0.16
            let scale = Self.relativeScale(sample, baseline)
            let back = scale <= 0.84 && lift >= 0
            lastSeenRest = (lift >= liftThreshold && scale <= 1.10) || back
            return lastSeenRest ? .resting : .working
        }
    }

    private enum PostureEvidence: Equatable { case normal, exceeded, unavailable }

    private static func compare(_ amount: Double?, to limit: Double?) -> PostureEvidence {
        guard let limit else { return .normal }
        guard let amount else { return .unavailable }
        return amount > limit ? .exceeded : .normal
    }

    private static func postureEvidence(sample: VisionPostureFrameSample, baseline: VisionCalibrationBaseline,
                                        mode: VisionActiveMode, level: VisionReminderLevel,
                                        direction: VisionForwardDirection?) -> [(PostureIssueKind, PostureEvidence)] {
        let limits = level.limits
        let confident = sample.confidence >= VisionPoseMetrics.minimumConfidence
        func compare(_ amount: Double, to limit: Double?, when available: Bool) -> PostureEvidence {
            Self.compare(available && confident ? amount : nil, to: limit)
        }
        return [
            (.tooClose, compare(relativeScale(sample, baseline) - 1, to: limits.proximity, when: sample.hasReliableHead)),
            (.slouch, compare((sample.forwardLeanOffset - baseline.forwardLeanOffset) * (direction?.sign ?? 0),
                              to: direction == nil ? nil : limits.lean, when: sample.hasForwardLean)),
            (.shoulderUneven, compare(VisionAngle.undirectedDelta(sample.shoulderAngleDeg, baseline.shoulderAngleDeg),
                                      to: limits.shoulder, when: sample.hasShoulderAngle)),
            (.headTilt, compare(VisionAngle.undirectedDelta(sample.headTiltDeg, baseline.headTiltDeg),
                                to: limits.sideTilt, when: sample.hasHeadTilt)),
            (.headLow, compare(1 - sample.headToShoulderRatio / max(baseline.headToShoulderRatio, 0.001),
                               to: mode == .computer ? limits.lowHead : nil,
                               when: sample.hasReliableHead && baseline.headToShoulderRatio > 0)),
        ]
    }

    private static func relativeScale(_ sample: VisionPostureFrameSample, _ baseline: VisionCalibrationBaseline) -> Double {
        if let width = sample.seat?.shoulderWidth, let original = baseline.seat?.shoulderWidth, original > 0 {
            return width / original
        }
        return baseline.scaleMetric > 0 ? sample.scaleMetric / baseline.scaleMetric : 1
    }

    private static func postureMessage(mode: VisionActiveMode, issue: PostureIssueKind) -> String {
        switch issue {
        case .tooClose: mode == .homework ? "离书本有点近，往后坐一点。" : "离屏幕有点近，往后坐一点。"
        case .slouch: "前倾有一会儿了，靠回椅背歇一下吧。"
        default: VisionAlertCopy.message(mode: .computer, issue: issue, severity: .voice)
        }
    }
}
