import Foundation

// MARK: - Wire types (packages/shared gesture contract)
//
// Landmarks and template vectors are numbers only. No image, pixel buffer, or
// camera frame is stored in these values or in the reports built from them.

enum VisionGestureKind: String, Codable, Equatable, Sendable {
    case openPalm = "open_palm"
    case okSign = "ok_sign"
    case quietFinger = "quiet_finger"
    case victory
    case customSign = "custom_sign"
}

enum VisionGestureAction: String, Codable, Equatable, Sendable {
    case stopAlarmOrSpeech = "stop_alarm_or_speech"
    case ackAlert = "ack_alert"
    case muteOrPause = "mute_or_pause"
    case switchPanelOrProgress = "switch_panel_or_progress"
    case speakPhrase = "speak_phrase"
    case showDeskBanner = "show_desk_banner"
}

enum VisionCustomSignAction: String, Codable, Equatable, Sendable {
    case speakPhrase = "speak_phrase"
    case showDeskBanner = "show_desk_banner"

    var gestureAction: VisionGestureAction {
        switch self {
        case .speakPhrase: return .speakPhrase
        case .showDeskBanner: return .showDeskBanner
        }
    }
}

enum VisionCustomSignLimits {
    static let maxSigns = 15
    static let vectorLength = 42
    static let minCosineSimilarity = 0.92
    static let holdSeconds: TimeInterval = 0.8
    static let cooldownSeconds: TimeInterval = 2.5
}

struct VisionCustomSignPhrase: Codable, Equatable, Sendable {
    var id: String
    var name: String
    var phrase: String
    var action: VisionCustomSignAction
    var templateVector: [Double]
    var enabled: Bool
    var createdAt: String
    var updatedAt: String
}

struct VisionGestureEvent: Codable, Equatable, Sendable {
    var id: String
    var kind: VisionGestureKind
    var label: String
    var action: VisionGestureAction
    var customSignId: String?
    var phrase: String?
    var confidence: Double
    var triggeredAt: String
    var expiresAt: String

    var report: VisionGestureEventReport {
        VisionGestureEventReport(
            id: id,
            kind: kind,
            label: label,
            action: action,
            customSignId: customSignId,
            phrase: phrase,
            confidence: confidence,
            triggeredAt: triggeredAt
        )
    }
}

/// State-report payload. `expiresAt` stays on the snapshot event and is not repeated here.
struct VisionGestureEventReport: Codable, Equatable, Sendable {
    var id: String
    var kind: VisionGestureKind
    var label: String
    var action: VisionGestureAction
    var customSignId: String?
    var phrase: String?
    var confidence: Double
    var triggeredAt: String
}

struct VisionSignRecordingProgress: Codable, Equatable, Sendable {
    var recordingId: String? = nil
    var active: Bool
    var name: String
    var phrase: String
    var action: VisionCustomSignAction
    var remainingSec: Int
    var totalSec: Double
    var startedAt: String
}

struct VisionCustomSignCreateRequest: Codable, Equatable, Sendable {
    var name: String
    var phrase: String
    var action: VisionCustomSignAction
    var templateVector: [Double]
    var enabled: Bool?
}

struct VisionCustomSignRecordRequest: Codable, Equatable, Sendable {
    var name: String
    var phrase: String
    var action: VisionCustomSignAction
}

enum VisionGestureSideEffect: Equatable, Sendable {
    case stopAlarmAndSpeech
    case toggleVoiceMute
    case speak(String)
    case syncPause(minutes: Int)
}

// MARK: - 21-point hand sample
//
// Apple Vision's normalized space has its origin at the bottom-left. Y grows upward,
// so the writing/keyboard band is the low-Y strip.

enum VisionHandJoint: Int, CaseIterable, Sendable {
    case wrist = 0
    case thumbCMC
    case thumbMP
    case thumbIP
    case thumbTip
    case indexMCP
    case indexPIP
    case indexDIP
    case indexTip
    case middleMCP
    case middlePIP
    case middleDIP
    case middleTip
    case ringMCP
    case ringPIP
    case ringDIP
    case ringTip
    case littleMCP
    case littlePIP
    case littleDIP
    case littleTip
}

struct VisionHandLandmark: Equatable, Sendable {
    var x: Double
    var y: Double
    var confidence: Double

    func distance(to other: VisionHandLandmark) -> Double {
        let dx = x - other.x
        let dy = y - other.y
        return (dx * dx + dy * dy).squareRoot()
    }
}

struct VisionHandSample: Equatable, Sendable {
    var points: [VisionHandLandmark]
    var confidence: Double

    init?(points: [VisionHandLandmark], confidence: Double? = nil) {
        guard points.count == VisionHandJoint.allCases.count else { return nil }
        self.points = points
        if let confidence {
            self.confidence = confidence
        } else {
            self.confidence = points.map(\.confidence).min() ?? 0
        }
    }

    func landmark(_ joint: VisionHandJoint) -> VisionHandLandmark {
        points[joint.rawValue]
    }

    var wristX: Double { landmark(.wrist).x }
    var wristY: Double { landmark(.wrist).y }

    /// Distance from the wrist to the middle-finger knuckle. This is the palm scale.
    var palmScale: Double {
        landmark(.wrist).distance(to: landmark(.middleMCP))
    }

    /// Mean Y of the wrist and the five knuckle landmarks.
    var palmCenterY: Double {
        let joints: [VisionHandJoint] = [.wrist, .thumbCMC, .indexMCP, .middleMCP, .ringMCP, .littleMCP]
        let sum = joints.reduce(0.0) { $0 + landmark($1).y }
        return sum / Double(joints.count)
    }
}

enum VisionGestureGuard {
    static let minimumConfidence = 0.55
    static let minimumPalmScale = 0.05
    /// Vision's bottom-left origin: Y below this line is the desk / keyboard band.
    static let minimumPalmCenterY = 0.22
    static let maxWristSpeed = 0.30
    static let maxWristStep = 0.04

    static func accepts(_ hand: VisionHandSample) -> Bool {
        guard hand.points.count == VisionHandJoint.allCases.count else { return false }
        guard hand.confidence.isFinite, hand.confidence >= minimumConfidence else { return false }
        let scale = hand.palmScale
        guard scale.isFinite, scale >= minimumPalmScale else { return false }
        guard hand.palmCenterY.isFinite, hand.palmCenterY >= minimumPalmCenterY else { return false }
        return hand.points.allSatisfy { point in
            point.x.isFinite && point.y.isFinite && point.confidence.isFinite
        }
    }
}

enum VisionGestureTiming {
    static let openHold: TimeInterval = 0.7
    static let extendedHold: TimeInterval = 0.8
    static let builtInCooldown: TimeInterval = 2
    static let sampleGap: TimeInterval = 0.4

    static func hold(for kind: VisionGestureKind) -> TimeInterval {
        switch kind {
        case .openPalm, .okSign:
            return openHold
        case .quietFinger, .victory, .customSign:
            return kind == .customSign ? VisionCustomSignLimits.holdSeconds : extendedHold
        }
    }

    static func cooldown(for kind: VisionGestureKind) -> TimeInterval {
        kind == .customSign ? VisionCustomSignLimits.cooldownSeconds : builtInCooldown
    }
}

/// Which Vision requests a frame is allowed to run. Hand pose stays off unless the caller asks.
struct VisionFramePlan: Equatable, Sendable {
    var person: Bool
    var body: Bool
    var face: Bool
    var hand: Bool

    static func resolve(detailed: Bool, runHandPose: Bool, runBodyPose: Bool) -> VisionFramePlan {
        guard detailed else {
            return VisionFramePlan(person: true, body: false, face: false, hand: false)
        }
        let body = runBodyPose
        return VisionFramePlan(person: true, body: body, face: body, hand: runHandPose)
    }

    static func shouldRunHandPose(
        runtimeState: VisionRuntimeState,
        presence: VisionPresenceState,
        gesturesEnabled: Bool,
        signRecording: Bool
    ) -> Bool {
        guard runtimeState == .active, presence == .present else { return false }
        return gesturesEnabled || signRecording
    }
}

// MARK: - Scale- and translation-invariant template

func encodeTemplateVector(_ hand: VisionHandSample) -> [Double]? {
    guard hand.points.count == VisionCustomSignLimits.vectorLength / 2 else { return nil }
    let scale = hand.palmScale
    guard scale.isFinite, scale >= VisionGestureGuard.minimumPalmScale else { return nil }
    let originX = hand.wristX
    let originY = hand.wristY
    guard originX.isFinite, originY.isFinite else { return nil }
    var vector: [Double] = []
    vector.reserveCapacity(VisionCustomSignLimits.vectorLength)
    for point in hand.points {
        let x = (point.x - originX) / scale
        let y = (point.y - originY) / scale
        guard x.isFinite, y.isFinite else { return nil }
        vector.append(min(8, max(-8, x)))
        vector.append(min(8, max(-8, y)))
    }
    guard vector.count == VisionCustomSignLimits.vectorLength, vector.allSatisfy(\.isFinite) else { return nil }
    return vector
}

enum VisionCustomSignMatcher {
    static func cosine(_ lhs: [Double], _ rhs: [Double]) -> Double? {
        guard lhs.count == VisionCustomSignLimits.vectorLength,
              rhs.count == VisionCustomSignLimits.vectorLength else { return nil }
        var dot = 0.0
        var leftNorm = 0.0
        var rightNorm = 0.0
        for index in lhs.indices {
            let left = lhs[index]
            let right = rhs[index]
            guard left.isFinite, right.isFinite else { return nil }
            dot += left * right
            leftNorm += left * left
            rightNorm += right * right
        }
        let denominator = leftNorm.squareRoot() * rightNorm.squareRoot()
        guard denominator > 1e-8 else { return nil }
        let score = dot / denominator
        guard score.isFinite else { return nil }
        return min(1, max(-1, score))
    }

    static func match(
        vector: [Double],
        signs: [VisionCustomSignPhrase]
    ) -> (sign: VisionCustomSignPhrase, similarity: Double)? {
        var best: (sign: VisionCustomSignPhrase, similarity: Double)?
        for sign in signs.prefix(VisionCustomSignLimits.maxSigns) where sign.enabled {
            guard sign.templateVector.count == VisionCustomSignLimits.vectorLength,
                  let score = cosine(vector, sign.templateVector),
                  score >= VisionCustomSignLimits.minCosineSimilarity else { continue }
            if best == nil || score > best!.similarity {
                best = (sign, score)
            }
        }
        return best
    }
}

// MARK: - Built-in static poses

struct VisionGestureCandidate: Equatable, Sendable {
    var kind: VisionGestureKind
    var label: String
    var action: VisionGestureAction
    var customSignId: String?
    var phrase: String?
    var confidence: Double
    var hold: TimeInterval
    var cooldown: TimeInterval

    var signature: String {
        kind == .customSign ? "custom:\(customSignId ?? "")" : kind.rawValue
    }

    fileprivate init(
        kind: VisionGestureKind,
        label: String,
        action: VisionGestureAction,
        confidence: Double,
        customSignId: String? = nil,
        phrase: String? = nil
    ) {
        self.kind = kind
        self.label = label
        self.action = action
        self.customSignId = customSignId
        self.phrase = phrase
        self.confidence = confidence
        self.hold = VisionGestureTiming.hold(for: kind)
        self.cooldown = VisionGestureTiming.cooldown(for: kind)
    }
}

enum VisionGestureClassifier {
    private static let extendedReach = 0.75
    private static let extendedStraight = 0.68
    private static let extendedUpward = 0.45
    private static let curledReach = 0.58
    private static let thumbExtendedReach = 0.48
    private static let thumbCurledReach = 0.42
    private static let openGap = 0.18
    private static let openSpan = 0.80
    private static let pinchRatio = 0.38
    private static let victoryGap = 0.22

    static func classify(_ hand: VisionHandSample, signs: [VisionCustomSignPhrase]) -> VisionGestureCandidate? {
        guard hand.points.count == VisionHandJoint.allCases.count else { return nil }
        let scale = hand.palmScale
        guard scale.isFinite, scale >= VisionGestureGuard.minimumPalmScale else { return nil }
        if let builtin = builtin(hand, scale: scale) { return builtin }
        guard let vector = encodeTemplateVector(hand),
              let matched = VisionCustomSignMatcher.match(vector: vector, signs: signs) else { return nil }
        return VisionGestureCandidate(
            kind: .customSign,
            label: matched.sign.name,
            action: matched.sign.action.gestureAction,
            confidence: min(1, max(0, matched.similarity)),
            customSignId: matched.sign.id,
            phrase: matched.sign.phrase
        )
    }

    private static func builtin(_ hand: VisionHandSample, scale: Double) -> VisionGestureCandidate? {
        let confidence = min(1, max(0, hand.confidence))
        let thumbTip = hand.landmark(.thumbTip)
        let indexTip = hand.landmark(.indexTip)
        let middleExtended = fingerExtended(hand, scale: scale, mcp: .middleMCP, pip: .middlePIP, dip: .middleDIP, tip: .middleTip)
        let ringExtended = fingerExtended(hand, scale: scale, mcp: .ringMCP, pip: .ringPIP, dip: .ringDIP, tip: .ringTip)
        let littleExtended = fingerExtended(hand, scale: scale, mcp: .littleMCP, pip: .littlePIP, dip: .littleDIP, tip: .littleTip)
        let indexExtended = fingerExtended(hand, scale: scale, mcp: .indexMCP, pip: .indexPIP, dip: .indexDIP, tip: .indexTip)
        let pinched = thumbTip.distance(to: indexTip) < pinchRatio * scale
        if pinched, middleExtended, ringExtended, littleExtended {
            return VisionGestureCandidate(kind: .okSign, label: "👌 OK", action: .ackAlert, confidence: confidence)
        }
        let middleCurled = fingerCurled(hand, scale: scale, mcp: .middleMCP, pip: .middlePIP, dip: .middleDIP, tip: .middleTip)
        let ringCurled = fingerCurled(hand, scale: scale, mcp: .ringMCP, pip: .ringPIP, dip: .ringDIP, tip: .ringTip)
        let littleCurled = fingerCurled(hand, scale: scale, mcp: .littleMCP, pip: .littlePIP, dip: .littleDIP, tip: .littleTip)
        let thumbCurled = thumbIsCurled(hand, scale: scale)
        let victoryGapNow = hand.landmark(.indexTip).distance(to: hand.landmark(.middleTip)) / scale
        if indexExtended, middleExtended, victoryGapNow >= victoryGap, ringCurled, littleCurled, thumbCurled {
            return VisionGestureCandidate(
                kind: .victory,
                label: "✌️ 比耶",
                action: .switchPanelOrProgress,
                confidence: confidence
            )
        }
        if indexExtended, middleCurled, ringCurled, littleCurled, thumbCurled {
            return VisionGestureCandidate(
                kind: .quietFinger,
                label: "☝️ 单指",
                action: .muteOrPause,
                confidence: confidence
            )
        }
        let thumbExtended = thumbIsExtended(hand, scale: scale)
        let gaps = [
            hand.landmark(.indexTip).distance(to: hand.landmark(.middleTip)),
            hand.landmark(.middleTip).distance(to: hand.landmark(.ringTip)),
            hand.landmark(.ringTip).distance(to: hand.landmark(.littleTip)),
        ]
        let span = thumbTip.distance(to: hand.landmark(.littleTip)) / scale
        if thumbExtended, indexExtended, middleExtended, ringExtended, littleExtended,
           (gaps.min() ?? 0) / scale >= openGap, span >= openSpan {
            return VisionGestureCandidate(
                kind: .openPalm,
                label: "✋ 摊掌",
                action: .stopAlarmOrSpeech,
                confidence: confidence
            )
        }
        return nil
    }

    private static func fingerExtended(
        _ hand: VisionHandSample,
        scale: Double,
        mcp: VisionHandJoint,
        pip: VisionHandJoint,
        dip: VisionHandJoint,
        tip: VisionHandJoint
    ) -> Bool {
        let metrics = fingerMetrics(hand, scale: scale, root: mcp, middle: pip, next: dip, tip: tip)
        return metrics.reach >= extendedReach && metrics.straight >= extendedStraight && metrics.upward >= extendedUpward
    }

    private static func fingerCurled(
        _ hand: VisionHandSample,
        scale: Double,
        mcp: VisionHandJoint,
        pip: VisionHandJoint,
        dip: VisionHandJoint,
        tip: VisionHandJoint
    ) -> Bool {
        let metrics = fingerMetrics(hand, scale: scale, root: mcp, middle: pip, next: dip, tip: tip)
        return metrics.reach <= curledReach && (metrics.straight <= 0.72 || metrics.upward <= 0.15)
    }

    private static func thumbIsExtended(_ hand: VisionHandSample, scale: Double) -> Bool {
        let metrics = fingerMetrics(hand, scale: scale, root: .thumbMP, middle: .thumbIP, next: .thumbTip, tip: .thumbTip)
        return metrics.reach >= thumbExtendedReach && metrics.straight >= 0.68
    }

    private static func thumbIsCurled(_ hand: VisionHandSample, scale: Double) -> Bool {
        let metrics = fingerMetrics(hand, scale: scale, root: .thumbMP, middle: .thumbIP, next: .thumbTip, tip: .thumbTip)
        return metrics.reach <= thumbCurledReach
    }

    private static func fingerMetrics(
        _ hand: VisionHandSample,
        scale: Double,
        root: VisionHandJoint,
        middle: VisionHandJoint,
        next: VisionHandJoint,
        tip: VisionHandJoint
    ) -> (reach: Double, straight: Double, upward: Double) {
        let rootPoint = hand.landmark(root)
        let middlePoint = hand.landmark(middle)
        let nextPoint = hand.landmark(next)
        let tipPoint = hand.landmark(tip)
        let reach = rootPoint.distance(to: tipPoint) / scale
        let chain = (
            rootPoint.distance(to: middlePoint)
                + middlePoint.distance(to: nextPoint)
                + (next == tip ? 0 : nextPoint.distance(to: tipPoint))
        ) / scale
        let straight = reach / max(chain, 1e-6)
        let upward = (tipPoint.y - rootPoint.y) / scale
        return (reach, straight, upward)
    }
}

// MARK: - Hold, cooldown, and wrist stability

private struct VisionWristSample: Equatable, Sendable {
    var x: Double
    var y: Double
    var at: Date
}

struct VisionGestureTracker: Equatable, Sendable {
    private var holdSignature: String?
    private var holdSince: Date?
    private var disarmedSignature: String?
    private var releasedSinceFire = false
    private var cooldownUntil: Date?
    private var lastWrist: VisionWristSample?
    private var lastAt: Date?

    init() {}

    mutating func reset() {
        self = VisionGestureTracker()
    }

    /// A rejected or missing hand breaks the current hold. A fired gesture stays latched until
    /// the pose is released and its cooldown has elapsed, so one held hand fires once.
    mutating func noteRelease(at now: Date) {
        holdSignature = nil
        holdSince = nil
        lastWrist = nil
        lastAt = now
        guard disarmedSignature != nil else { return }
        releasedSinceFire = true
        if let cooldownUntil, now >= cooldownUntil {
            disarmedSignature = nil
            self.cooldownUntil = nil
            releasedSinceFire = false
        }
    }

    mutating func observe(hand: VisionHandSample?, candidate: VisionGestureCandidate?, at now: Date) -> Bool {
        if let lastAt, now.timeIntervalSince(lastAt) > VisionGestureTiming.sampleGap {
            holdSignature = nil
            holdSince = nil
            lastWrist = nil
            if disarmedSignature != nil { releasedSinceFire = true }
        }
        lastAt = now
        guard let hand else {
            noteRelease(at: now)
            return false
        }
        let wrist = VisionWristSample(x: hand.wristX, y: hand.wristY, at: now)
        if let lastWrist {
            let step = hand.landmark(.wrist).distance(
                to: VisionHandLandmark(x: lastWrist.x, y: lastWrist.y, confidence: 1)
            )
            let dt = max(0.001, now.timeIntervalSince(lastWrist.at))
            if step > VisionGestureGuard.maxWristStep || step / dt > VisionGestureGuard.maxWristSpeed {
                self.lastWrist = wrist
                holdSignature = nil
                holdSince = nil
                if disarmedSignature != nil { releasedSinceFire = true }
                return false
            }
        }
        lastWrist = wrist
        if let disarmedSignature {
            if candidate?.signature != disarmedSignature { releasedSinceFire = true }
            let cooled = cooldownUntil.map { now >= $0 } ?? true
            if releasedSinceFire, cooled {
                self.disarmedSignature = nil
                cooldownUntil = nil
                releasedSinceFire = false
            } else {
                holdSignature = nil
                holdSince = nil
                return false
            }
        } else if let cooldownUntil, now < cooldownUntil {
            holdSignature = nil
            holdSince = nil
            return false
        }
        guard let candidate else {
            holdSignature = nil
            holdSince = nil
            return false
        }
        if holdSignature != candidate.signature {
            holdSignature = candidate.signature
            holdSince = now
            return false
        }
        guard let holdSince, now.timeIntervalSince(holdSince) + 1e-6 >= candidate.hold else { return false }
        disarmedSignature = candidate.signature
        releasedSinceFire = false
        cooldownUntil = now.addingTimeInterval(candidate.cooldown)
        holdSignature = nil
        self.holdSince = nil
        return true
    }
}

// MARK: - Two-second custom-sign recorder

enum VisionSignHoldResult: Equatable, Sendable {
    case accepted
    case ignored
    case broken
}

struct VisionSignRecordingSession: Equatable, Sendable {
    static let duration: TimeInterval = 2
    static let minimumFrames = 4
    /// A missing or rejected hand longer than this breaks the 2-second hold.
    static let maxHoldGap: TimeInterval = 0.4
    /// Samples must stay near the running mean so a wave cannot average into a template.
    static let minPoseCosine = 0.85

    var name: String
    var phrase: String
    var action: VisionCustomSignAction
    var recordingId: String?
    var startedAt: Date
    private(set) var vectors: [[Double]] = []
    private var lastWrist: VisionWristSample?
    private(set) var lastValidSampleAt: Date?
    private var referenceSum: [Double] = []
    private var referenceCount = 0
    private var poseBroken = false

    init(
        name: String,
        phrase: String,
        action: VisionCustomSignAction,
        startedAt: Date,
        recordingId: String? = nil
    ) {
        self.name = name
        self.phrase = phrase
        self.action = action
        self.startedAt = startedAt
        self.recordingId = recordingId
    }

    mutating func addIfValid(_ hand: VisionHandSample, at now: Date) -> VisionSignHoldResult {
        guard now.timeIntervalSince(startedAt) <= Self.duration + 0.001 else { return .ignored }
        if holdBroken(at: now) { return .broken }
        guard VisionGestureGuard.accepts(hand), let vector = encodeTemplateVector(hand) else { return .ignored }
        let wrist = VisionWristSample(x: hand.wristX, y: hand.wristY, at: now)
        if let lastWrist {
            let step = hand.landmark(.wrist).distance(
                to: VisionHandLandmark(x: lastWrist.x, y: lastWrist.y, confidence: 1)
            )
            let dt = max(0.001, now.timeIntervalSince(lastWrist.at))
            self.lastWrist = wrist
            if step > VisionGestureGuard.maxWristStep || step / dt > VisionGestureGuard.maxWristSpeed {
                return .ignored
            }
        } else {
            lastWrist = wrist
        }
        guard poseMatchesReference(vector) else {
            poseBroken = true
            return .broken
        }
        accept(vector, at: now)
        return .accepted
    }

    func holdBroken(at now: Date) -> Bool {
        if let lastValidSampleAt {
            return now.timeIntervalSince(lastValidSampleAt) > Self.maxHoldGap
        }
        return now.timeIntervalSince(startedAt) > Self.maxHoldGap
    }

    func progress(at now: Date) -> VisionSignRecordingProgress {
        let remaining = max(0, Self.duration - now.timeIntervalSince(startedAt))
        let ceiled = remaining.isFinite ? ceil(remaining) : 0
        return VisionSignRecordingProgress(
            recordingId: recordingId,
            active: true,
            name: name,
            phrase: phrase,
            action: action,
            remainingSec: max(0, Int(ceiled)),
            totalSec: Self.duration,
            startedAt: VisionTime.string(from: startedAt)
        )
    }

    func outcome(at now: Date) -> VisionSignRecordingOutcome {
        guard now.timeIntervalSince(startedAt) + 0.001 >= Self.duration else { return .pending }
        if poseBroken || holdBroken(at: now) { return .failed }
        guard let template = Self.averageTemplate(vectors) else { return .failed }
        return .completed(VisionCustomSignCreateRequest(
            name: name,
            phrase: phrase,
            action: action,
            templateVector: template,
            enabled: true
        ))
    }

    private func poseMatchesReference(_ vector: [Double]) -> Bool {
        guard referenceCount > 0, referenceSum.count == vector.count else { return true }
        let mean = referenceSum.map { $0 / Double(referenceCount) }
        guard let score = VisionCustomSignMatcher.cosine(vector, mean) else { return false }
        return score >= Self.minPoseCosine
    }

    private mutating func accept(_ vector: [Double], at now: Date) {
        if referenceSum.count == vector.count {
            for index in vector.indices { referenceSum[index] += vector[index] }
        } else {
            referenceSum = vector
        }
        referenceCount += 1
        lastValidSampleAt = now
        vectors.append(vector)
    }

    static func averageTemplate(_ vectors: [[Double]]) -> [Double]? {
        guard vectors.count >= minimumFrames else { return nil }
        let width = VisionCustomSignLimits.vectorLength
        guard vectors.allSatisfy({ $0.count == width && $0.allSatisfy(\.isFinite) }) else { return nil }
        var sum = [Double](repeating: 0, count: width)
        for vector in vectors {
            for index in 0..<width { sum[index] += vector[index] }
        }
        let count = Double(vectors.count)
        var mean = sum.map { $0 / count }
        var norm = 0.0
        for value in mean { norm += value * value }
        norm = norm.squareRoot()
        guard norm.isFinite, norm > 1e-6 else { return nil }
        mean = mean.map { min(8, max(-8, $0 / norm)) }
        guard mean.count == width, mean.allSatisfy(\.isFinite) else { return nil }
        return mean
    }
}

enum VisionSignRecordingOutcome: Equatable, Sendable {
    case pending
    case completed(VisionCustomSignCreateRequest)
    case failed
}
