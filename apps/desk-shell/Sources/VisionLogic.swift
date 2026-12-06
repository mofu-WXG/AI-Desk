import Foundation

// MARK: - Wire types (packages/shared Vision* contract)

enum VisionMode: String, Codable, Equatable, Sendable {
    case off
    case computer
    case homework
}

enum VisionActiveMode: String, Codable, Equatable, Sendable {
    case computer
    case homework
}

enum VisionRuntimeState: String, Codable, Equatable, Sendable {
    case off
    case starting
    case active
    case calibrating
    case paused
    case occluded
    case permissionDenied = "permission_denied"
    case deviceMissing = "device_missing"
    case error
}

enum VisionPermissionState: String, Codable, Equatable, Sendable {
    case granted
    case denied
    case notDetermined = "not_determined"
    case restricted
    case unavailable
}

enum VisionPresenceState: String, Codable, Equatable, Sendable {
    case present
    case away
    case unknown
}

enum VisionPostureState: String, Codable, Equatable, Sendable {
    case good
    case warning
    case alert
    case unknown
}

enum PostureIssueKind: String, Codable, Equatable, Sendable {
    case slouch
    case headLow = "head_low"
    case headTilt = "head_tilt"
    case tooClose = "too_close"
    case shoulderUneven = "shoulder_uneven"
}

enum VisionAlertSeverity: String, Codable, Equatable, Sendable {
    case visual
    case voice
}

enum VisionCommandAction: String, Codable, Equatable, Sendable {
    case setMode = "set_mode"
    case calibrate
    case pause
    case resume
    case updateSettings = "update_settings"
}

struct VisionCalibrationBaseline: Codable, Equatable, Sendable {
    var mode: VisionActiveMode
    var shoulderAngleDeg: Double
    var headTiltDeg: Double
    var headToShoulderRatio: Double
    var scaleMetric: Double
    var forwardLeanOffset: Double
    var calibratedAt: String
    var deviceName: String?
}

struct VisionModeConfig: Codable, Equatable, Sendable {
    var sedentaryMinutes: Int
    var awayResetMinutes: Int
    var alertDelaySec: Int
    var voiceEscalationSec: Int
    var cooldownSec: Int
}

struct VisionSettings: Codable, Equatable, Sendable {
    var computer: VisionModeConfig
    var homework: VisionModeConfig
    var muteWorkVoiceInHomework: Bool
    var suppressFeishuWhenPresent: Bool
    var homeworkFeishuReport: Bool
    var autoNightLightOffMinutes: Int?
    var gesturesEnabled: Bool

    static let defaults = VisionSettings(
        computer: VisionModeConfig(
            sedentaryMinutes: 50,
            awayResetMinutes: 2,
            alertDelaySec: 12,
            voiceEscalationSec: 12,
            cooldownSec: 180
        ),
        homework: VisionModeConfig(
            sedentaryMinutes: 35,
            awayResetMinutes: 2,
            alertDelaySec: 10,
            voiceEscalationSec: 10,
            cooldownSec: 150
        ),
        muteWorkVoiceInHomework: true,
        suppressFeishuWhenPresent: false,
        homeworkFeishuReport: true,
        autoNightLightOffMinutes: nil,
        gesturesEnabled: false
    )
}

struct VisionAlertBanner: Codable, Equatable, Sendable {
    var id: String
    var kind: String
    var issue: PostureIssueKind?
    var severity: VisionAlertSeverity
    var message: String
    var triggeredAt: String
    var expiresAt: String
}

struct VisionDailySummary: Codable, Equatable, Sendable {
    var date: String
    var mode: VisionActiveMode
    var presentSeconds: Int
    var goodPostureSeconds: Int
    var postureAlertCount: Int
    var sedentaryAlertCount: Int
    var breakCount: Int
    var gestureTriggerCount: Int
    var updatedAt: String
}

struct VisionCalibrationProgress: Codable, Equatable, Sendable {
    var active: Bool
    var mode: VisionActiveMode
    var remainingSec: Double
    var totalSec: Double
    var startedAt: String
}

struct VisionCalibrationStore: Codable, Equatable, Sendable {
    var computer: VisionCalibrationBaseline?
    var homework: VisionCalibrationBaseline?

    subscript(mode: VisionActiveMode) -> VisionCalibrationBaseline? {
        get { mode == .computer ? computer : homework }
        set {
            switch mode {
            case .computer: computer = newValue
            case .homework: homework = newValue
            }
        }
    }
}

struct VisionDailyStatStore: Codable, Equatable, Sendable {
    var computer: VisionDailySummary?
    var homework: VisionDailySummary?
}

struct VisionSnapshot: Codable, Equatable, Sendable {
    var mode: VisionMode
    var runtimeState: VisionRuntimeState
    var permission: VisionPermissionState
    var deviceName: String?
    var presence: VisionPresenceState
    var seatedSeconds: Int
    var awaySeconds: Int
    var postureState: VisionPostureState
    var activeIssue: PostureIssueKind?
    var activeAlert: VisionAlertBanner?
    var calibration: VisionCalibrationProgress?
    var calibrations: VisionCalibrationStore
    var pauseUntil: String?
    var settings: VisionSettings
    var todayStats: VisionDailyStatStore
    var lastUpdatedAt: String?
    var reason: String?
}

struct VisionCommandEvent: Codable, Equatable, Sendable {
    var id: String
    var action: VisionCommandAction
    var mode: VisionMode?
    var targetMode: VisionActiveMode?
    var pauseMinutes: Int?
    var settings: VisionSettings?
    var calibrations: VisionCalibrationStore?
    var issuedAt: String
}

struct VisionAlertEventPayload: Codable, Equatable, Sendable {
    var kind: String
    var issue: PostureIssueKind?
    var severity: VisionAlertSeverity
    var message: String
    var triggeredAt: String?
}

struct VisionStateReportRequest: Equatable, Sendable {
    var mode: VisionMode
    var runtimeState: VisionRuntimeState
    var permission: VisionPermissionState
    var deviceName: String?
    var presence: VisionPresenceState
    var postureState: VisionPostureState
    var activeIssue: PostureIssueKind?
    var calibration: VisionCalibrationProgress?
    var completedCalibration: VisionCalibrationBaseline?
    var alertEvent: VisionAlertEventPayload?
    var pauseUntil: String?
    var deltaPresentSec: Int?
    var deltaGoodPostureSec: Int?
    var reason: String?
}

extension VisionStateReportRequest: Codable {
    private enum CodingKeys: String, CodingKey {
        case mode
        case runtimeState
        case permission
        case deviceName
        case presence
        case postureState
        case activeIssue
        case calibration
        case completedCalibration
        case alertEvent
        case pauseUntil
        case deltaPresentSec
        case deltaGoodPostureSec
        case reason
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        mode = try container.decode(VisionMode.self, forKey: .mode)
        runtimeState = try container.decode(VisionRuntimeState.self, forKey: .runtimeState)
        permission = try container.decode(VisionPermissionState.self, forKey: .permission)
        deviceName = try container.decodeIfPresent(String.self, forKey: .deviceName)
        presence = try container.decode(VisionPresenceState.self, forKey: .presence)
        postureState = try container.decode(VisionPostureState.self, forKey: .postureState)
        activeIssue = try container.decodeIfPresent(PostureIssueKind.self, forKey: .activeIssue)
        calibration = try container.decodeIfPresent(VisionCalibrationProgress.self, forKey: .calibration)
        completedCalibration = try container.decodeIfPresent(VisionCalibrationBaseline.self, forKey: .completedCalibration)
        alertEvent = try container.decodeIfPresent(VisionAlertEventPayload.self, forKey: .alertEvent)
        pauseUntil = try container.decodeIfPresent(String.self, forKey: .pauseUntil)
        deltaPresentSec = try container.decodeIfPresent(Int.self, forKey: .deltaPresentSec)
        deltaGoodPostureSec = try container.decodeIfPresent(Int.self, forKey: .deltaGoodPostureSec)
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(mode, forKey: .mode)
        try container.encode(runtimeState, forKey: .runtimeState)
        try container.encode(permission, forKey: .permission)
        try container.encode(deviceName, forKey: .deviceName)
        try container.encode(presence, forKey: .presence)
        try container.encode(postureState, forKey: .postureState)
        try container.encode(activeIssue, forKey: .activeIssue)
        try container.encode(calibration, forKey: .calibration)
        try container.encode(completedCalibration, forKey: .completedCalibration)
        try container.encode(alertEvent, forKey: .alertEvent)
        try container.encode(pauseUntil, forKey: .pauseUntil)
        try container.encodeIfPresent(deltaPresentSec, forKey: .deltaPresentSec)
        try container.encodeIfPresent(deltaGoodPostureSec, forKey: .deltaGoodPostureSec)
        try container.encodeIfPresent(reason, forKey: .reason)
    }
}

struct VisionModeRequest: Codable, Equatable, Sendable {
    var mode: VisionMode
    var sendReportOnEnd: Bool?
    var source: String?
}

struct VisionCalibrateRequest: Codable, Equatable, Sendable {
    var mode: VisionActiveMode?
    var source: String?
}

struct VisionPauseRequest: Codable, Equatable, Sendable {
    var minutes: Int
    var source: String?
}

struct VisionResumeRequest: Codable, Equatable, Sendable {
    var source: String?
}

struct VisionActionResponse: Codable, Equatable, Sendable {
    var ok: Bool
    var snapshot: VisionSnapshot?
    var command: VisionCommandEvent?
    var message: String?
    var reason: String?
}

// MARK: - Privacy and capture policy

enum VisionPrivacy {
    static let writesImageOrVideoFiles = false
    static let uploadsImages = false
    static let opensAudioInput = false
    static let offStopDeadlineMilliseconds = 500

    static func connects(mediaType: String) -> Bool {
        mediaType == "vide"
    }
}

struct VisionCapturePlan: Equatable, Sendable {
    var running: Bool
    var videoInputOnly: Bool
    var audioInputPermitted: Bool
    var removeInputsOnStop: Bool
    var stopDeadlineMilliseconds: Int

    static func resolve(mode: VisionMode, runtimeState: VisionRuntimeState) -> VisionCapturePlan {
        let blocked: Set<VisionRuntimeState> = [.off, .permissionDenied, .deviceMissing, .error]
        let running = mode != .off && !blocked.contains(runtimeState)
        return VisionCapturePlan(
            running: running,
            videoInputOnly: true,
            audioInputPermitted: VisionPrivacy.opensAudioInput,
            removeInputsOnStop: true,
            stopDeadlineMilliseconds: VisionPrivacy.offStopDeadlineMilliseconds
        )
    }
}

enum VisionSampling {
    static let calibrationInterval: TimeInterval = 0.2
    static let presentInterval: TimeInterval = 0.5
    static let awayInterval: TimeInterval = 2.0

    static func interval(
        runtimeState: VisionRuntimeState,
        presence: VisionPresenceState,
        gesturesEnabled: Bool = false
    ) -> TimeInterval? {
        _ = gesturesEnabled
        switch runtimeState {
        case .off, .paused, .permissionDenied, .deviceMissing, .error:
            return nil
        case .calibrating:
            return calibrationInterval
        case .occluded:
            return awayInterval
        case .starting:
            return presentInterval
        case .active:
            switch presence {
            case .away:
                return awayInterval
            case .present, .unknown:
                return presentInterval
            }
        }
    }
}

// MARK: - Camera preference

enum VisionCameraTransport: String, Equatable, Sendable {
    case external
    case builtIn
    case continuity
    case virtual
    case unknown
}

enum VisionCameraMedia: String, Equatable, Sendable {
    case video
    case audio
    case both
}

struct VisionCameraCandidate: Equatable, Sendable {
    var uniqueID: String
    var localizedName: String
    var transport: VisionCameraTransport
    var media: VisionCameraMedia
}

enum VisionCameraSelector {
    static func preferred(_ cameras: [VisionCameraCandidate]) -> VisionCameraCandidate? {
        cameras
            .filter { $0.media == .video || $0.media == .both }
            .enumerated()
            .min { lhs, rhs in
                let left = rank(lhs.element)
                let right = rank(rhs.element)
                if left != right { return left < right }
                if lhs.element.uniqueID != rhs.element.uniqueID {
                    return lhs.element.uniqueID < rhs.element.uniqueID
                }
                return lhs.offset < rhs.offset
            }?
            .element
    }

    static func rank(_ camera: VisionCameraCandidate) -> Int {
        let name = camera.localizedName.lowercased()
        if camera.transport == .virtual || looksVirtual(name) { return 80 }
        if camera.transport == .continuity || looksContinuity(name) { return 70 }
        if name.contains("brio 505") || name.contains("brio505") { return 0 }
        if name.contains("brio 500") || name.contains("brio500") { return 1 }
        if name.contains("brio") { return 2 }
        switch camera.transport {
        case .external: return 3
        case .builtIn: return 4
        case .unknown, .virtual, .continuity: return 5
        }
    }

    private static func looksVirtual(_ name: String) -> Bool {
        ["obs", "virtual camera", "camo", "snap camera", "manycam", "mmhmm"].contains { name.contains($0) }
    }

    private static func looksContinuity(_ name: String) -> Bool {
        name.contains("continuity")
    }
}

// MARK: - Geometry

struct VisionJoint: Equatable, Sendable {
    var x: Double
    var y: Double
    var confidence: Double
}

struct VisionPoseMetricsInput: Equatable, Sendable {
    var nose: VisionJoint?
    var leftEye: VisionJoint?
    var rightEye: VisionJoint?
    var leftEar: VisionJoint?
    var rightEar: VisionJoint?
    var neck: VisionJoint?
    var leftShoulder: VisionJoint?
    var rightShoulder: VisionJoint?
    var faceWidth: Double?
}

struct VisionPostureFrameSample: Equatable, Sendable {
    var confidence: Double
    var shoulderAngleDeg: Double
    var headTiltDeg: Double
    var headToShoulderRatio: Double
    var scaleMetric: Double
    var forwardLeanOffset: Double
    var hasHeadTilt: Bool = true
    var hasForwardLean: Bool = true
    var hasShoulderAngle: Bool = true
}

enum VisionPoseMetrics {
    static let minimumConfidence = 0.5

    static func sample(from input: VisionPoseMetricsInput) -> VisionPostureFrameSample? {
        guard let left = input.leftShoulder, let right = input.rightShoulder, let nose = input.nose else {
            return nil
        }
        guard left.confidence >= minimumConfidence,
              right.confidence >= minimumConfidence,
              nose.confidence >= minimumConfidence else {
            return nil
        }
        let shoulderWidth = hypot(right.x - left.x, right.y - left.y)
        guard shoulderWidth >= 0.02 else { return nil }
        let shoulderMidX = (left.x + right.x) / 2
        let shoulderMidY = (left.y + right.y) / 2
        let shoulderAngle = atan2(right.y - left.y, right.x - left.x) * 180 / .pi
        let ratio = (nose.y - shoulderMidY) / shoulderWidth

        var headTilt = 0.0
        var hasHeadTilt = false
        var tiltConfidence = 1.0
        if let tilt = angle(input.leftEye, input.rightEye) {
            headTilt = tilt.degrees
            hasHeadTilt = true
            tiltConfidence = min(input.leftEye?.confidence ?? 0, input.rightEye?.confidence ?? 0)
        } else if let tilt = angle(input.leftEar, input.rightEar) {
            headTilt = tilt.degrees
            hasHeadTilt = true
            tiltConfidence = min(input.leftEar?.confidence ?? 0, input.rightEar?.confidence ?? 0)
        }

        var lean = 0.0
        var hasLean = false
        var leanConfidence = 1.0
        if let leftEar = input.leftEar, let rightEar = input.rightEar,
           leftEar.confidence >= minimumConfidence, rightEar.confidence >= minimumConfidence {
            lean = (((leftEar.x + rightEar.x) / 2) - shoulderMidX) / shoulderWidth
            hasLean = true
            leanConfidence = min(leftEar.confidence, rightEar.confidence)
        }

        let scale: Double
        if let faceWidth = input.faceWidth, faceWidth > 0 {
            scale = 0.5 * shoulderWidth + 0.5 * faceWidth
        } else {
            scale = shoulderWidth
        }
        let confidence = min(left.confidence, right.confidence, nose.confidence, tiltConfidence, leanConfidence)
        return VisionPostureFrameSample(
            confidence: confidence,
            shoulderAngleDeg: shoulderAngle,
            headTiltDeg: headTilt,
            headToShoulderRatio: ratio,
            scaleMetric: scale,
            forwardLeanOffset: lean,
            hasHeadTilt: hasHeadTilt,
            hasForwardLean: hasLean,
            hasShoulderAngle: true
        )
    }

    private static func angle(_ left: VisionJoint?, _ right: VisionJoint?) -> (degrees: Double, confidence: Double)? {
        guard let left, let right,
              left.confidence >= minimumConfidence,
              right.confidence >= minimumConfidence else {
            return nil
        }
        let degrees = atan2(right.y - left.y, right.x - left.x) * 180 / .pi
        return (degrees, min(left.confidence, right.confidence))
    }
}

enum VisionPostureDefaults {
    static func baseline(for mode: VisionActiveMode, deviceName: String? = nil) -> VisionCalibrationBaseline {
        switch mode {
        case .computer:
            return VisionCalibrationBaseline(
                mode: .computer,
                shoulderAngleDeg: 0,
                headTiltDeg: 0,
                headToShoulderRatio: 0.62,
                scaleMetric: 1,
                forwardLeanOffset: 0,
                calibratedAt: "1970-01-01T00:00:00Z",
                deviceName: deviceName
            )
        case .homework:
            return VisionCalibrationBaseline(
                mode: .homework,
                shoulderAngleDeg: 0,
                headTiltDeg: 0,
                headToShoulderRatio: 0.40,
                scaleMetric: 1,
                forwardLeanOffset: 0.06,
                calibratedAt: "1970-01-01T00:00:00Z",
                deviceName: deviceName
            )
        }
    }
}

enum VisionPostureEvaluator {
    static func issues(
        sample: VisionPostureFrameSample,
        baseline: VisionCalibrationBaseline,
        mode: VisionActiveMode
    ) -> [PostureIssueKind] {
        guard sample.confidence >= VisionPoseMetrics.minimumConfidence else { return [] }
        var found: [PostureIssueKind] = []
        let ratioDropLimit = mode == .computer ? 0.30 : 0.25
        if baseline.headToShoulderRatio > 0 {
            let drop = (baseline.headToShoulderRatio - sample.headToShoulderRatio) / baseline.headToShoulderRatio
            if exceeds(drop, ratioDropLimit) { found.append(.headLow) }
        }
        if sample.hasHeadTilt, exceeds(abs(sample.headTiltDeg - baseline.headTiltDeg), 15) {
            found.append(.headTilt)
        }
        if sample.hasShoulderAngle, exceeds(abs(sample.shoulderAngleDeg - baseline.shoulderAngleDeg), 10) {
            found.append(.shoulderUneven)
        }
        let scaleLimit = mode == .computer ? 0.20 : 0.18
        if baseline.scaleMetric > 0 {
            let increase = (sample.scaleMetric - baseline.scaleMetric) / baseline.scaleMetric
            if exceeds(increase, scaleLimit) { found.append(.tooClose) }
        }
        let leanLimit = mode == .computer ? 0.22 : 0.20
        if sample.hasForwardLean, exceeds(abs(sample.forwardLeanOffset - baseline.forwardLeanOffset), leanLimit) {
            found.append(.slouch)
        }
        return found
    }

    private static func exceeds(_ value: Double, _ limit: Double) -> Bool {
        value > limit + 0.000_001
    }
}

// MARK: - Occlusion, presence, calibration, escalation

struct VisionOcclusionTracker: Equatable, Sendable {
    static let meanLimit = 0.04
    static let stdDevLimit = 0.015
    static let frameCount = 3

    private var streak = 0
    private(set) var occluded = false

    static func isDark(mean: Double, stdDev: Double) -> Bool {
        mean.isFinite && stdDev.isFinite && mean >= 0 && stdDev >= 0
            && mean < meanLimit && stdDev < stdDevLimit
    }

    mutating func observe(mean: Double, stdDev: Double) -> Bool {
        if Self.isDark(mean: mean, stdDev: stdDev) {
            streak += 1
            if streak >= Self.frameCount { occluded = true }
        } else {
            streak = 0
            occluded = false
        }
        return occluded
    }
}

struct VisionPresenceDebouncer: Equatable, Sendable {
    static let presentFrames = 3
    static let awayAfter: TimeInterval = 25

    private(set) var state: VisionPresenceState = .unknown
    private var streak = 0
    private var absentSince: Date?

    mutating func reset() {
        state = .unknown
        streak = 0
        absentSince = nil
    }

    mutating func observe(person: Bool, at now: Date) -> VisionPresenceState {
        if person {
            absentSince = nil
            streak += 1
            if streak >= Self.presentFrames {
                state = .present
            }
            return state
        }
        streak = 0
        if absentSince == nil { absentSince = now }
        if let absentSince, now.timeIntervalSince(absentSince) >= Self.awayAfter {
            state = .away
        }
        return state
    }
}

enum VisionStats {
    static func median(_ values: [Double]) -> Double? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted()
        let mid = sorted.count / 2
        if sorted.count.isMultiple(of: 2) {
            return (sorted[mid - 1] + sorted[mid]) / 2
        }
        return sorted[mid]
    }
}

enum VisionCalibrationResult: Equatable, Sendable {
    case pending
    case completed(VisionCalibrationBaseline)
    case failed
}

struct VisionCalibrationSession: Equatable, Sendable {
    static let duration: TimeInterval = 3

    let mode: VisionActiveMode
    let startedAt: Date
    let deviceName: String?
    private(set) var acceptedCount = 0
    private var shoulder: [Double] = []
    private var tilt: [Double] = []
    private var ratio: [Double] = []
    private var scale: [Double] = []
    private var lean: [Double] = []

    init(mode: VisionActiveMode, startedAt: Date, deviceName: String?) {
        self.mode = mode
        self.startedAt = startedAt
        self.deviceName = deviceName
    }

    mutating func add(_ sample: VisionPostureFrameSample) {
        guard sample.confidence >= VisionPoseMetrics.minimumConfidence else { return }
        acceptedCount += 1
        if sample.hasShoulderAngle { shoulder.append(sample.shoulderAngleDeg) }
        if sample.hasHeadTilt { tilt.append(sample.headTiltDeg) }
        ratio.append(sample.headToShoulderRatio)
        scale.append(sample.scaleMetric)
        if sample.hasForwardLean { lean.append(sample.forwardLeanOffset) }
    }

    func progress(at now: Date) -> VisionCalibrationProgress {
        let elapsed = max(0, now.timeIntervalSince(startedAt))
        return VisionCalibrationProgress(
            active: true,
            mode: mode,
            remainingSec: max(0, Self.duration - elapsed),
            totalSec: Self.duration,
            startedAt: VisionTime.string(from: startedAt)
        )
    }

    func finalize(at now: Date) -> VisionCalibrationResult {
        guard now.timeIntervalSince(startedAt) >= Self.duration else { return .pending }
        guard acceptedCount > 0 else { return .failed }
        let fallback = VisionPostureDefaults.baseline(for: mode, deviceName: deviceName)
        return .completed(VisionCalibrationBaseline(
            mode: mode,
            shoulderAngleDeg: VisionStats.median(shoulder) ?? fallback.shoulderAngleDeg,
            headTiltDeg: VisionStats.median(tilt) ?? fallback.headTiltDeg,
            headToShoulderRatio: VisionStats.median(ratio) ?? fallback.headToShoulderRatio,
            scaleMetric: VisionStats.median(scale) ?? fallback.scaleMetric,
            forwardLeanOffset: VisionStats.median(lean) ?? fallback.forwardLeanOffset,
            calibratedAt: VisionTime.string(from: now),
            deviceName: deviceName
        ))
    }
}

struct VisionAlertEmission: Equatable, Sendable {
    var kind: String
    var issue: PostureIssueKind?
    var severity: VisionAlertSeverity
    var message: String
}

struct VisionAlertEscalator: Equatable, Sendable {
    private var issue: PostureIssueKind?
    private var since: Date?
    private var visualAt: Date?
    private var cooldownUntil: Date?

    mutating func reset() {
        issue = nil
        since = nil
        visualAt = nil
        cooldownUntil = nil
    }

    mutating func observe(
        issue next: PostureIssueKind?,
        at now: Date,
        config: VisionModeConfig,
        mode: VisionActiveMode
    ) -> VisionAlertEmission? {
        if let cooldownUntil, now < cooldownUntil {
            if next == nil {
                issue = nil
                since = nil
                visualAt = nil
            } else {
                issue = next
            }
            return nil
        }
        guard let next else {
            issue = nil
            since = nil
            visualAt = nil
            return nil
        }
        if issue != next || since == nil {
            issue = next
            since = now
            visualAt = nil
            return nil
        }
        guard let since else { return nil }
        if visualAt == nil {
            guard now.timeIntervalSince(since) >= Double(config.alertDelaySec) else { return nil }
            visualAt = now
            return VisionAlertEmission(
                kind: "posture",
                issue: next,
                severity: .visual,
                message: VisionAlertCopy.message(mode: mode, issue: next, severity: .visual)
            )
        }
        guard let visualAt, now.timeIntervalSince(visualAt) >= Double(config.voiceEscalationSec) else {
            return nil
        }
        cooldownUntil = now.addingTimeInterval(Double(config.cooldownSec))
        issue = nil
        self.since = nil
        self.visualAt = nil
        return VisionAlertEmission(
            kind: "posture",
            issue: next,
            severity: .voice,
            message: VisionAlertCopy.message(mode: mode, issue: next, severity: .voice)
        )
    }
}

enum VisionAlertCopy {
    static func message(
        mode: VisionActiveMode,
        issue: PostureIssueKind,
        severity: VisionAlertSeverity
    ) -> String {
        switch severity {
        case .visual:
            switch issue {
            case .headLow: return "头有点低了"
            case .headTilt: return "头有点歪"
            case .shoulderUneven: return "肩膀不平"
            case .tooClose: return mode == .homework ? "离书本有点近" : "离屏幕有点近"
            case .slouch: return "请挺直腰板"
            }
        case .voice:
            if mode == .homework { return "坐直一点、眼睛离书本远一点哦" }
            switch issue {
            case .headLow: return "头低得有点久了，轻轻抬起来哦"
            case .headTilt: return "头有点歪，轻轻摆正哦"
            case .shoulderUneven: return "肩膀有点不平，放松一下哦"
            case .tooClose: return "离屏幕有点近了，往后坐一点哦"
            case .slouch: return "含胸有点久了，挺直腰板哦"
            }
        }
    }

    static func sedentary(severity: VisionAlertSeverity) -> String {
        severity == .visual ? "该起来活动一下了" : "坐了挺久了，起来活动一下哦"
    }
}

enum VisionStatusCopy {
    static func runtimeLabel(_ state: VisionRuntimeState) -> String {
        switch state {
        case .off: return "视觉感知已关闭"
        case .starting: return "正在打开摄像头"
        case .active: return "监测中"
        case .calibrating: return "正在校准坐姿"
        case .paused: return "已暂停"
        case .occluded: return "镜头已遮挡"
        case .permissionDenied: return "没有摄像头权限"
        case .deviceMissing: return "未找到摄像头"
        case .error: return "视觉感知异常"
        }
    }

    static func menuTitle(mode: VisionMode, runtimeState: VisionRuntimeState) -> String {
        let modeLabel: String
        switch mode {
        case .off: modeLabel = "关闭"
        case .computer: modeLabel = "电脑模式"
        case .homework: modeLabel = "写作业模式"
        }
        return "状态提示：\(modeLabel) · \(runtimeLabel(runtimeState))"
    }
}

enum VisionWorkVoicePolicy {
    static let defaultWorkRoleVoice = "zh-CN-YunxiNeural"

    static func shouldSuppress(homeworkMute: Bool, roleVoice: String?, hasVisionCommand: Bool) -> Bool {
        guard homeworkMute, !hasVisionCommand else { return false }
        return roleVoice == defaultWorkRoleVoice
    }
}

// MARK: - Offline commands

enum VisionOfflineAction: Equatable, Sendable {
    case setMode(VisionMode)
    case pause(minutes: Int)
    case resume
    case calibrate(VisionActiveMode?)
    case queryStatus
}

func parseOfflineVisionCommand(_ text: String) -> VisionOfflineAction? {
    VisionOfflineParser.parse(text)
}

enum VisionOfflineParser {
    private static let commands: [String: VisionOfflineAction] = [
        "重新校准写作业坐姿": .calibrate(.homework),
        "校准写作业坐姿": .calibrate(.homework),
        "重新校准作业坐姿": .calibrate(.homework),
        "重新校准电脑坐姿": .calibrate(.computer),
        "校准电脑坐姿": .calibrate(.computer),
        "校准坐姿": .calibrate(nil),
        "重新校准坐姿": .calibrate(nil),
        "重新校准": .calibrate(nil),
        "开始校准坐姿": .calibrate(nil),
        "开始校准": .calibrate(nil),
        "恢复坐姿检测": .resume,
        "恢复检测": .resume,
        "恢复视觉感知": .resume,
        "继续坐姿检测": .resume,
        "恢复监测": .resume,
        "关闭坐姿检测": .setMode(.off),
        "关闭摄像头监控": .setMode(.off),
        "关掉视觉感知": .setMode(.off),
        "关闭视觉感知": .setMode(.off),
        "结束写作业": .setMode(.off),
        "关闭监控": .setMode(.off),
        "关掉摄像头": .setMode(.off),
        "停止坐姿检测": .setMode(.off),
        "关闭摄像头": .setMode(.off),
        "关掉坐姿检测": .setMode(.off),
        "关闭电脑模式": .setMode(.off),
        "关闭写作业模式": .setMode(.off),
        "现在是什么检测模式": .queryStatus,
        "今天坐姿怎么样": .queryStatus,
        "今天学了多久": .queryStatus,
        "当前检测模式": .queryStatus,
        "今天坐姿如何": .queryStatus,
        "打开写作业模式": .setMode(.homework),
        "开启写作业模式": .setMode(.homework),
        "开启学生坐姿检测": .setMode(.homework),
        "切到写作业模式": .setMode(.homework),
        "切换到写作业模式": .setMode(.homework),
        "切换写作业模式": .setMode(.homework),
        "开始写作业了": .setMode(.homework),
        "开始写作业": .setMode(.homework),
        "孩子要写作业了": .setMode(.homework),
        "孩子要写作业": .setMode(.homework),
        "打开电脑模式": .setMode(.computer),
        "开启电脑模式": .setMode(.computer),
        "开启电脑坐姿检测": .setMode(.computer),
        "切到电脑模式": .setMode(.computer),
        "切换到电脑模式": .setMode(.computer),
        "切换电脑模式": .setMode(.computer),
        "我要办公了": .setMode(.computer),
        "我要办公": .setMode(.computer),
    ]

    static func parse(_ raw: String) -> VisionOfflineAction? {
        let text = normalize(raw)
        guard !text.isEmpty, text.count <= 24 else { return nil }
        if let exact = commands[text] { return exact }
        return pauseMinutes(in: text).map { .pause(minutes: $0) }
    }

    static func normalize(_ raw: String) -> String {
        var text = raw.precomposedStringWithCompatibilityMapping.lowercased().filter { $0.isLetter || $0.isNumber }
        let prefixes = ["请你帮我", "请帮我", "帮我", "请你", "请", "嗯", "啊"]
        let suffixes = ["一下", "谢谢", "吧", "呀", "啊", "哦"]
        var guardCount = 0
        var changed = true
        while changed && guardCount < 4 {
            changed = false
            guardCount += 1
            for prefix in prefixes where text.hasPrefix(prefix) {
                text.removeFirst(prefix.count)
                changed = true
                break
            }
            for suffix in suffixes where text.hasSuffix(suffix) && text.count > suffix.count {
                text.removeLast(suffix.count)
                changed = true
                break
            }
        }
        return text
    }

    private static func pauseMinutes(in text: String) -> Int? {
        let triggers: [(String, Int?)] = [
            ("暂停坐姿检测", 10),
            ("暂停视觉感知", 10),
            ("暂停检测", 10),
            ("暂停监控", 10),
            ("先休息", nil),
        ]
        for (prefix, fallback) in triggers where text.hasPrefix(prefix) {
            let rest = String(text.dropFirst(prefix.count))
            if rest.isEmpty { return fallback }
            guard rest.hasSuffix("分钟") else { return nil }
            let number = String(rest.dropLast("分钟".count))
            guard let value = parseNumber(number), (1...60).contains(value) else { return nil }
            return value
        }
        return nil
    }

    private static func parseNumber(_ token: String) -> Int? {
        if let value = Int(token) { return value }
        let digits: [Character: Int] = [
            "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
            "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
        ]
        if token == "十" { return 10 }
        let chars = Array(token)
        if chars.count == 1 { return digits[chars[0]] }
        if chars.count == 2, chars[0] == "十", let unit = digits[chars[1]] { return 10 + unit }
        if chars.count == 2, chars[1] == "十", let tens = digits[chars[0]] { return tens * 10 }
        if chars.count == 3, chars[1] == "十", let tens = digits[chars[0]], let unit = digits[chars[2]] {
            return tens * 10 + unit
        }
        return nil
    }
}

enum VisionSpeech {
    static func confirmation(for action: VisionOfflineAction, engine: VisionEngine) -> String {
        switch action {
        case .setMode(.off):
            return "已关闭视觉感知。"
        case .setMode(.computer):
            return "已打开电脑模式。"
        case .setMode(.homework):
            return "已打开写作业模式。"
        case .pause(let minutes):
            return "已暂停检测\(minutes)分钟。"
        case .resume:
            return "已恢复坐姿检测。"
        case .calibrate:
            return "请按标准姿势坐好，保持 3 秒。"
        case .queryStatus:
            return engine.statusSpeech()
        }
    }
}

struct VisionCommandDeduper: Equatable, Sendable {
    private var seen: [String] = []
    private let capacity: Int

    init(capacity: Int = 64) {
        self.capacity = max(1, capacity)
    }

    mutating func accept(_ id: String) -> Bool {
        let trimmed = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if seen.contains(trimmed) { return false }
        seen.append(trimmed)
        if seen.count > capacity { seen.removeFirst(seen.count - capacity) }
        return true
    }
}

// MARK: - Engine

struct VisionFrameObservation: Equatable, Sendable {
    var at: Date
    var lumaMean: Double
    var lumaStdDev: Double
    var personDetected: Bool
    var posture: VisionPostureFrameSample?
}

struct VisionEngineEffect: Equatable, Sendable {
    var voicePrompt: String?
    var changed: Bool

    static let none = VisionEngineEffect(voicePrompt: nil, changed: false)
}

struct VisionEngine: Equatable, Sendable {
    private(set) var mode: VisionMode = .off
    private(set) var runtimeState: VisionRuntimeState = .off
    private(set) var permission: VisionPermissionState = .notDetermined
    private(set) var deviceName: String?
    private(set) var presence: VisionPresenceState = .unknown
    private(set) var postureState: VisionPostureState = .unknown
    private(set) var activeIssue: PostureIssueKind?
    private(set) var settings = VisionSettings.defaults
    private(set) var calibrations = VisionCalibrationStore()
    private(set) var pauseUntil: String?
    private(set) var calibration: VisionCalibrationProgress?
    private(set) var activeAlert: VisionAlertBanner?
    private(set) var reason: String?
    private(set) var seatedSeconds = 0
    private(set) var awaySeconds = 0
    private(set) var goodPostureSeconds = 0
    private(set) var todayStats = VisionDailyStatStore()

    private var occlusion = VisionOcclusionTracker()
    private var presenceDebouncer = VisionPresenceDebouncer()
    private var escalator = VisionAlertEscalator()
    private var calibrationSession: VisionCalibrationSession?
    private var pauseDeadline: Date?
    private var lastClock: Date?
    private var presentAccumulated: TimeInterval = 0
    private var awayAccumulated: TimeInterval = 0
    private var goodAccumulated: TimeInterval = 0
    private var reportedPresent = 0
    private var reportedGood = 0
    private var pendingAlert: VisionAlertEmission?
    private var pendingCompleted: VisionCalibrationBaseline?
    private var sedentaryStage = SedentaryStage.idle
    private var sedentaryVisualAt: Date?
    private var sedentaryCooldownUntil: Date?

    private enum SedentaryStage: Equatable, Sendable {
        case idle
        case visual
        case cooling
    }

    var activeMode: VisionActiveMode? {
        switch mode {
        case .off: return nil
        case .computer: return .computer
        case .homework: return .homework
        }
    }

    var samplingInterval: TimeInterval? {
        VisionSampling.interval(
            runtimeState: runtimeState,
            presence: presence,
            gesturesEnabled: settings.gesturesEnabled
        )
    }

    var capturePlan: VisionCapturePlan {
        VisionCapturePlan.resolve(mode: mode, runtimeState: runtimeState)
    }

    var mutesWorkVoice: Bool {
        mode == .homework && settings.muteWorkVoiceInHomework
    }

    var isPaused: Bool { runtimeState == .paused }

    mutating func setMode(_ next: VisionMode, at now: Date) -> String {
        guard next != mode || (next == .off && runtimeState != .off) else {
            return VisionSpeech.confirmation(for: .setMode(next), engine: self)
        }
        mode = next
        clearTransientTracking(resetPresence: true)
        lastClock = now
        if next == .off {
            runtimeState = .off
            presence = .unknown
            postureState = .unknown
            reason = nil
        } else {
            runtimeState = .starting
            presence = .unknown
            postureState = .unknown
            reason = nil
        }
        return VisionSpeech.confirmation(for: .setMode(next), engine: self)
    }

    mutating func pause(minutes: Int, at now: Date) -> String {
        guard mode != .off else { return "视觉感知现在是关闭的。" }
        let clamped = min(60, max(1, minutes))
        let deadline = now.addingTimeInterval(Double(clamped) * 60)
        pauseDeadline = deadline
        pauseUntil = VisionTime.string(from: deadline)
        calibrationSession = nil
        calibration = nil
        runtimeState = .paused
        activeIssue = nil
        postureState = .unknown
        escalator.reset()
        reason = "暂停\(clamped)分钟"
        return VisionSpeech.confirmation(for: .pause(minutes: clamped), engine: self)
    }

    mutating func resume(at now: Date) -> String {
        guard mode != .off else { return "视觉感知现在是关闭的。" }
        pauseDeadline = nil
        pauseUntil = nil
        if runtimeState == .paused || runtimeState == .starting {
            runtimeState = .active
        }
        reason = nil
        lastClock = now
        return VisionSpeech.confirmation(for: .resume, engine: self)
    }

    mutating func beginCalibration(target: VisionActiveMode?, deviceName explicitDevice: String? = nil, at now: Date) -> String {
        guard let resolved = target ?? activeMode else {
            return "请先打开电脑模式或写作业模式。"
        }
        if mode == .off || (activeMode != resolved) {
            mode = resolved == .computer ? .computer : .homework
        }
        pauseDeadline = nil
        pauseUntil = nil
        clearTransientTracking(resetPresence: false)
        let session = VisionCalibrationSession(
            mode: resolved,
            startedAt: now,
            deviceName: explicitDevice ?? deviceName
        )
        calibrationSession = session
        calibration = session.progress(at: now)
        runtimeState = .calibrating
        reason = nil
        lastClock = now
        return VisionSpeech.confirmation(for: .calibrate(resolved), engine: self)
    }

    mutating func apply(_ command: VisionCommandEvent, at now: Date) -> String {
        switch command.action {
        case .setMode:
            guard let requested = command.mode else { return "" }
            return setMode(requested, at: now)
        case .calibrate:
            return beginCalibration(target: command.targetMode, at: now)
        case .pause:
            return pause(minutes: command.pauseMinutes ?? 10, at: now)
        case .resume:
            return resume(at: now)
        case .updateSettings:
            if let settings = command.settings { self.settings = settings }
            if let incoming = command.calibrations {
                if let computer = incoming.computer { calibrations.computer = computer }
                if let homework = incoming.homework { calibrations.homework = homework }
            }
            return ""
        }
    }

    mutating func replaceSettings(_ next: VisionSettings) {
        settings = next
    }

    mutating func replaceCalibrations(_ store: VisionCalibrationStore) {
        if let computer = store.computer { calibrations.computer = computer }
        if let homework = store.homework { calibrations.homework = homework }
    }

    mutating func notePermission(_ next: VisionPermissionState) {
        permission = next
        guard mode != .off else { return }
        switch next {
        case .denied, .restricted:
            runtimeState = .permissionDenied
            reason = "没有摄像头权限"
            calibrationSession = nil
            calibration = nil
        case .unavailable:
            runtimeState = .error
            reason = "摄像头不可用"
        case .granted, .notDetermined:
            if runtimeState == .permissionDenied || runtimeState == .error {
                runtimeState = .starting
                reason = nil
            }
        }
    }

    mutating func noteDevice(name: String?) {
        let cleaned = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        deviceName = (cleaned?.isEmpty == false) ? cleaned : nil
        guard mode != .off else { return }
        if runtimeState == .deviceMissing {
            runtimeState = .starting
            reason = nil
        }
    }

    mutating func noteDeviceMissing() {
        guard mode != .off else { return }
        deviceName = nil
        runtimeState = .deviceMissing
        reason = "未找到摄像头"
        calibrationSession = nil
        calibration = nil
    }

    mutating func noteCaptureFailed(_ message: String) {
        guard mode != .off else { return }
        runtimeState = .error
        reason = message.isEmpty ? "摄像头打开失败" : message
    }

    mutating func noteCaptureRunning() {
        guard mode != .off else { return }
        if runtimeState == .starting || runtimeState == .error {
            runtimeState = .active
            reason = nil
        }
    }

    mutating func forgetClockGap(at now: Date) {
        lastClock = now
    }

    mutating func ingest(_ frame: VisionFrameObservation) -> VisionEngineEffect {
        guard mode != .off, runtimeState != .paused, runtimeState != .permissionDenied,
              runtimeState != .deviceMissing, runtimeState != .error else {
            return .none
        }
        let wasOccluded = occlusion.occluded
        let dark = VisionOcclusionTracker.isDark(mean: frame.lumaMean, stdDev: frame.lumaStdDev)
        let nowOccluded = occlusion.observe(mean: frame.lumaMean, stdDev: frame.lumaStdDev)
        if dark {
            if nowOccluded {
                if calibrationSession != nil {
                    calibrationSession = nil
                    calibration = nil
                }
                runtimeState = .occluded
                activeIssue = nil
                postureState = .unknown
                if activeAlert?.kind == "posture" { activeAlert = nil }
                if pendingAlert?.kind == "posture" { pendingAlert = nil }
                escalator.reset()
                reason = "镜头已遮挡"
                return VisionEngineEffect(voicePrompt: nil, changed: !wasOccluded)
            }
            return .none
        }
        if wasOccluded || runtimeState == .occluded {
            runtimeState = calibrationSession == nil ? .active : .calibrating
            if reason == "镜头已遮挡" { reason = nil }
        }

        presence = presenceDebouncer.observe(person: frame.personDetected, at: frame.at)
        let clockEffect = advanceClock(to: frame.at)
        if let session = calibrationSession {
            return ingestCalibration(frame, session: session, clockChanged: clockEffect.changed)
        }
        let postureEffect = evaluatePosture(frame)
        let sedentaryEffect = evaluateSedentary(at: frame.at)
        return merge(clockEffect, postureEffect, sedentaryEffect)
    }

    mutating func tick(at now: Date) -> VisionEngineEffect {
        var changed = false
        var prompt: String?
        if runtimeState == .paused, let deadline = pauseDeadline, now >= deadline {
            _ = resume(at: now)
            changed = true
        }
        if let session = calibrationSession {
            let result = session.finalize(at: now)
            switch result {
            case .pending:
                calibration = session.progress(at: now)
            case .completed(let baseline):
                calibrations[baseline.mode] = baseline
                pendingCompleted = baseline
                calibrationSession = nil
                calibration = nil
                pendingAlert = nil
                if runtimeState == .calibrating { runtimeState = .active }
                prompt = "坐姿校准完成。"
                changed = true
            case .failed:
                calibrationSession = nil
                calibration = nil
                if runtimeState == .calibrating { runtimeState = .active }
                reason = "没有看清坐姿"
                prompt = "没有看清坐姿，请再校准一次。"
                changed = true
            }
        }
        if mode != .off, runtimeState != .occluded {
            let clock = advanceClock(to: now)
            changed = changed || clock.changed
            if clock.voicePrompt != nil { prompt = clock.voicePrompt }
            let sedentary = evaluateSedentary(at: now)
            changed = changed || sedentary.changed
            if sedentary.voicePrompt != nil { prompt = sedentary.voicePrompt }
        }
        return VisionEngineEffect(voicePrompt: prompt, changed: changed)
    }

    mutating func consumeReport() -> VisionStateReportRequest {
        let presentDelta = max(0, seatedSeconds - reportedPresent)
        let goodDelta = max(0, goodPostureSeconds - reportedGood)
        reportedPresent = seatedSeconds
        reportedGood = goodPostureSeconds
        let alert = pendingAlert.map {
            VisionAlertEventPayload(
                kind: $0.kind,
                issue: $0.issue,
                severity: $0.severity,
                message: $0.message,
                triggeredAt: activeAlert?.triggeredAt
            )
        }
        pendingAlert = nil
        let completed = pendingCompleted
        pendingCompleted = nil
        return VisionStateReportRequest(
            mode: mode,
            runtimeState: runtimeState,
            permission: permission,
            deviceName: deviceName,
            presence: presence,
            postureState: postureState,
            activeIssue: activeIssue,
            calibration: calibration,
            completedCalibration: completed,
            alertEvent: alert,
            pauseUntil: pauseUntil,
            deltaPresentSec: presentDelta > 0 ? presentDelta : nil,
            deltaGoodPostureSec: goodDelta > 0 ? goodDelta : nil,
            reason: reason
        )
    }

    func statusSpeech() -> String {
        switch mode {
        case .off:
            return "视觉感知现在是关闭的。"
        case .computer:
            return "现在是电脑模式，\(presencePhrase())，已在座约\(max(seatedSeconds / 60, 0))分钟。"
        case .homework:
            return "现在是写作业模式，\(presencePhrase())，今天已学习约\(max(seatedSeconds / 60, 0))分钟。"
        }
    }

    func snapshot(at now: Date) -> VisionSnapshot {
        VisionSnapshot(
            mode: mode,
            runtimeState: runtimeState,
            permission: permission,
            deviceName: deviceName,
            presence: presence,
            seatedSeconds: seatedSeconds,
            awaySeconds: awaySeconds,
            postureState: postureState,
            activeIssue: activeIssue,
            activeAlert: activeAlert,
            calibration: calibration,
            calibrations: calibrations,
            pauseUntil: pauseUntil,
            settings: settings,
            todayStats: todayStats,
            lastUpdatedAt: VisionTime.string(from: now),
            reason: reason
        )
    }

    private func presencePhrase() -> String {
        switch presence {
        case .present: return "人在座位上"
        case .away: return "现在不在座位上"
        case .unknown: return "在席状态还不确定"
        }
    }

    private mutating func clearTransientTracking(resetPresence: Bool) {
        calibrationSession = nil
        calibration = nil
        pauseDeadline = nil
        pauseUntil = nil
        activeIssue = nil
        activeAlert = nil
        escalator.reset()
        occlusion = VisionOcclusionTracker()
        sedentaryStage = .idle
        sedentaryVisualAt = nil
        sedentaryCooldownUntil = nil
        pendingAlert = nil
        pendingCompleted = nil
        if resetPresence {
            presenceDebouncer.reset()
            presence = .unknown
            presentAccumulated = 0
            awayAccumulated = 0
            goodAccumulated = 0
            seatedSeconds = 0
            awaySeconds = 0
            goodPostureSeconds = 0
            reportedPresent = 0
            reportedGood = 0
        }
    }

    private mutating func ingestCalibration(
        _ frame: VisionFrameObservation,
        session: VisionCalibrationSession,
        clockChanged: Bool
    ) -> VisionEngineEffect {
        var session = session
        if frame.personDetected, let posture = frame.posture {
            session.add(posture)
        }
        calibrationSession = session
        switch session.finalize(at: frame.at) {
        case .pending:
            calibration = session.progress(at: frame.at)
            return VisionEngineEffect(voicePrompt: nil, changed: clockChanged)
        case .completed(let baseline):
            calibrations[baseline.mode] = baseline
            pendingCompleted = baseline
            calibrationSession = nil
            calibration = nil
            runtimeState = .active
            return VisionEngineEffect(voicePrompt: "坐姿校准完成。", changed: true)
        case .failed:
            calibrationSession = nil
            calibration = nil
            runtimeState = .active
            reason = "没有看清坐姿"
            return VisionEngineEffect(voicePrompt: "没有看清坐姿，请再校准一次。", changed: true)
        }
    }

    private mutating func evaluatePosture(_ frame: VisionFrameObservation) -> VisionEngineEffect {
        guard runtimeState == .active || runtimeState == .starting, let activeMode else {
            return .none
        }
        guard presence == .present, let posture = frame.posture else {
            if presence != .present {
                activeIssue = nil
                postureState = .unknown
                _ = escalator.observe(issue: nil, at: frame.at, config: config(for: activeMode), mode: activeMode)
            }
            return .none
        }
        if runtimeState == .starting { runtimeState = .active }
        let baseline = calibrations[activeMode] ?? VisionPostureDefaults.baseline(for: activeMode, deviceName: deviceName)
        let issues = VisionPostureEvaluator.issues(sample: posture, baseline: baseline, mode: activeMode)
        activeIssue = issues.first
        if issues.isEmpty {
            postureState = .good
        } else if activeAlert != nil {
            postureState = .alert
        } else {
            postureState = .warning
        }
        let emission = escalator.observe(
            issue: activeIssue,
            at: frame.at,
            config: config(for: activeMode),
            mode: activeMode
        )
        guard let emission else { return .none }
        record(emission, at: frame.at)
        postureState = .alert
        return VisionEngineEffect(voicePrompt: emission.severity == .voice ? emission.message : nil, changed: true)
    }

    private mutating func evaluateSedentary(at now: Date) -> VisionEngineEffect {
        guard let activeMode, runtimeState == .active, presence == .present, activeIssue == nil else {
            return .none
        }
        let config = config(for: activeMode)
        if let sedentaryCooldownUntil, now < sedentaryCooldownUntil {
            return .none
        }
        if sedentaryStage == .cooling, let sedentaryCooldownUntil, now >= sedentaryCooldownUntil {
            sedentaryStage = .idle
            self.sedentaryCooldownUntil = nil
        }
        guard presentAccumulated >= Double(config.sedentaryMinutes) * 60 else { return .none }
        switch sedentaryStage {
        case .idle:
            sedentaryStage = .visual
            sedentaryVisualAt = now
            let emission = VisionAlertEmission(
                kind: "sedentary",
                issue: nil,
                severity: .visual,
                message: VisionAlertCopy.sedentary(severity: .visual)
            )
            record(emission, at: now)
            return VisionEngineEffect(voicePrompt: nil, changed: true)
        case .visual:
            guard let sedentaryVisualAt,
                  now.timeIntervalSince(sedentaryVisualAt) >= Double(config.voiceEscalationSec) else {
                return .none
            }
            sedentaryStage = .cooling
            self.sedentaryCooldownUntil = now.addingTimeInterval(Double(config.cooldownSec))
            let emission = VisionAlertEmission(
                kind: "sedentary",
                issue: nil,
                severity: .voice,
                message: VisionAlertCopy.sedentary(severity: .voice)
            )
            record(emission, at: now)
            return VisionEngineEffect(voicePrompt: emission.message, changed: true)
        case .cooling:
            return .none
        }
    }

    private mutating func record(_ emission: VisionAlertEmission, at now: Date) {
        let triggered = VisionTime.string(from: now)
        let lifetime: TimeInterval = emission.severity == .voice ? 15 : Double(activeMode.map { config(for: $0).voiceEscalationSec } ?? 12)
        activeAlert = VisionAlertBanner(
            id: "\(emission.kind)-\(emission.issue?.rawValue ?? "none")-\(triggered)",
            kind: emission.kind,
            issue: emission.issue,
            severity: emission.severity,
            message: emission.message,
            triggeredAt: triggered,
            expiresAt: VisionTime.string(from: now.addingTimeInterval(lifetime))
        )
        pendingAlert = emission
    }

    private mutating func advanceClock(to now: Date) -> VisionEngineEffect {
        guard let previous = lastClock else {
            lastClock = now
            publishDurations()
            return .none
        }
        let delta = min(3600, max(0, now.timeIntervalSince(previous)))
        lastClock = now
        guard mode != .off, runtimeState != .occluded else {
            publishDurations()
            return .none
        }
        guard let activeMode else {
            publishDurations()
            return .none
        }
        let resetAfter = Double(config(for: activeMode).awayResetMinutes) * 60
        if runtimeState == .paused {
            if presence == .away { awayAccumulated += delta }
            publishDurations()
            return .none
        }
        var changed = false
        if presence == .present {
            awayAccumulated = 0
            presentAccumulated += delta
            if postureState == .good { goodAccumulated += delta }
        } else if presence == .away {
            awayAccumulated += delta
            if awayAccumulated >= resetAfter && presentAccumulated > 0 {
                presentAccumulated = 0
                goodAccumulated = 0
                sedentaryStage = .idle
                sedentaryVisualAt = nil
                sedentaryCooldownUntil = nil
                changed = true
            }
        }
        publishDurations()
        return VisionEngineEffect(voicePrompt: nil, changed: changed)
    }

    private mutating func publishDurations() {
        seatedSeconds = Int(presentAccumulated.rounded(.down))
        awaySeconds = Int(awayAccumulated.rounded(.down))
        goodPostureSeconds = Int(goodAccumulated.rounded(.down))
    }

    private func config(for mode: VisionActiveMode) -> VisionModeConfig {
        mode == .computer ? settings.computer : settings.homework
    }

    private func merge(_ effects: VisionEngineEffect...) -> VisionEngineEffect {
        VisionEngineEffect(
            voicePrompt: effects.compactMap(\.voicePrompt).last,
            changed: effects.contains { $0.changed }
        )
    }
}

enum VisionTime {
    static func string(from date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        return formatter.string(from: date)
    }

    static func date(from text: String) -> Date? {
        let formatter = ISO8601DateFormatter()
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: text) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: text)
    }
}

enum VisionAPIRequestBuilder {
    static func stateRequest(
        origin: LoopbackOrigin,
        token: String,
        payload: VisionStateReportRequest
    ) throws -> URLRequest {
        try post(
            origin: origin,
            path: "/api/v1/vision/state",
            token: token,
            body: JSONEncoder().encode(payload),
            timeout: 5
        )
    }

    static func snapshotRequest(origin: LoopbackOrigin) throws -> URLRequest {
        guard let url = VoiceAPIRequestBuilder.endpointURL(origin: origin, path: "/api/v1/vision") else {
            throw VoiceAPIError.invalidEndpoint
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)
        request.httpMethod = "GET"
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(nil, forHTTPHeaderField: "Origin")
        return request
    }

    static func modeRequest(
        origin: LoopbackOrigin,
        token: String,
        mode: VisionMode,
        source: String
    ) throws -> URLRequest {
        let payload = VisionModeRequest(mode: mode, sendReportOnEnd: nil, source: source)
        return try post(
            origin: origin,
            path: "/api/v1/vision/mode",
            token: token,
            body: JSONEncoder().encode(payload),
            timeout: 5
        )
    }

    static func calibrateRequest(
        origin: LoopbackOrigin,
        token: String,
        mode: VisionActiveMode?,
        source: String
    ) throws -> URLRequest {
        let payload = VisionCalibrateRequest(mode: mode, source: source)
        return try post(
            origin: origin,
            path: "/api/v1/vision/calibrate",
            token: token,
            body: JSONEncoder().encode(payload),
            timeout: 5
        )
    }

    static func pauseRequest(
        origin: LoopbackOrigin,
        token: String,
        minutes: Int,
        source: String
    ) throws -> URLRequest {
        let payload = VisionPauseRequest(minutes: minutes, source: source)
        return try post(
            origin: origin,
            path: "/api/v1/vision/pause",
            token: token,
            body: JSONEncoder().encode(payload),
            timeout: 5
        )
    }

    static func resumeRequest(origin: LoopbackOrigin, token: String, source: String) throws -> URLRequest {
        let payload = VisionResumeRequest(source: source)
        return try post(
            origin: origin,
            path: "/api/v1/vision/resume",
            token: token,
            body: JSONEncoder().encode(payload),
            timeout: 5
        )
    }

    private static func post(
        origin: LoopbackOrigin,
        path: String,
        token: String,
        body: Data,
        timeout: TimeInterval
    ) throws -> URLRequest {
        guard let validToken = VoiceBridgeToken.validate(token) else {
            throw VoiceAPIError.invalidToken
        }
        guard let url = VoiceAPIRequestBuilder.endpointURL(origin: origin, path: path) else {
            throw VoiceAPIError.invalidEndpoint
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(validToken)", forHTTPHeaderField: "Authorization")
        request.setValue(nil, forHTTPHeaderField: "Origin")
        return request
    }
}
