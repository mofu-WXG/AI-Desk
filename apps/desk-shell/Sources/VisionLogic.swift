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

enum VisionSensorSource: String, Codable, Equatable, Sendable {
    case local
    case pad
}

enum PadLeaseStatus: String, Codable, Equatable, Sendable {
    case inactive
    case active
    case suspended
}

struct PadLeaseSnapshot: Codable, Equatable, Sendable {
    var status: PadLeaseStatus
    var leaseId: String?
    var deviceLabel: String?
    var claimedAt: String?
    var lastHeartbeatAt: String?
    var expiresAt: String?
    var recommendedIntervalMs: Int
    var orientationAngle: Int? = nil
    var frameWidth: Int? = nil
    var frameHeight: Int? = nil

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(status, forKey: .status)
        try container.encode(leaseId, forKey: .leaseId)
        try container.encode(deviceLabel, forKey: .deviceLabel)
        try container.encode(claimedAt, forKey: .claimedAt)
        try container.encode(lastHeartbeatAt, forKey: .lastHeartbeatAt)
        try container.encode(expiresAt, forKey: .expiresAt)
        try container.encode(recommendedIntervalMs, forKey: .recommendedIntervalMs)
        try container.encodeIfPresent(orientationAngle, forKey: .orientationAngle)
        try container.encodeIfPresent(frameWidth, forKey: .frameWidth)
        try container.encodeIfPresent(frameHeight, forKey: .frameHeight)
    }
}

enum PadSpeechKind: String, Codable, Equatable, Sendable {
    case posture, sedentary, away, calibration
    case studyBreak = "study_break"
    case voicePrompt = "voice_prompt"
}

struct PadSpeechEvent: Codable, Equatable, Sendable {
    var id: String
    var leaseId: String
    var kind: PadSpeechKind
    var text: String
    var voice: String?
    var issuedAt: String
    var expiresAt: String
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
    case postureObscured = "posture_obscured"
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
    case recordSign = "record_sign"
    case startPreview = "start_preview"
    case stopPreview = "stop_preview"
    case startBreak = "start_break"
    case testVoice = "test_voice"
}

enum VisionEscalationStage: String, Codable, Equatable, Sendable {
    case good
    case warning
    case visual
    case voice
    case cooldown
    case unknown
}

struct VisionLiveMetrics: Codable, Equatable, Sendable {
    var confidence: Double
    var shoulderAngleDeg: Double
    var headTiltDeg: Double
    var headToShoulderRatio: Double
    var scaleMetric: Double
    var forwardLeanOffset: Double
    var hasHeadTilt: Bool
    var hasForwardLean: Bool
    var hasShoulderAngle: Bool
    var missingKeypoints: [String]? = nil
    var issueDurationSec: Double
    var visualThresholdSec: Int
    var voiceThresholdSec: Int
    var cooldownRemainingSec: Double
    var stage: VisionEscalationStage
    var activeIssues: [PostureIssueKind]
    var shoulderWidth: Double? = nil
    var hasReliableHead: Bool? = nil
    var appliedReminderLevel: VisionReminderLevel? = nil
    var partialPose: Bool? = nil
    var headForwardDelta: Double? = nil
}

struct VisionCalibrationBaseline: Equatable, Sendable {
    var mode: VisionActiveMode
    var shoulderAngleDeg: Double
    var headTiltDeg: Double
    var headToShoulderRatio: Double
    var scaleMetric: Double
    var forwardLeanOffset: Double
    var calibratedAt: String
    var deviceName: String?
    var seat: VisionSeatAnchor? = nil
    var headForward: VisionHeadForward? = nil
    var source: VisionSensorSource? = nil
}

extension VisionCalibrationBaseline: Codable {
    private enum CodingKeys: String, CodingKey {
        case mode
        case shoulderAngleDeg
        case headTiltDeg
        case headToShoulderRatio
        case scaleMetric
        case forwardLeanOffset
        case calibratedAt
        case deviceName
        case seat
        case headForward
        case source
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        mode = try container.decode(VisionActiveMode.self, forKey: .mode)
        shoulderAngleDeg = try container.decode(Double.self, forKey: .shoulderAngleDeg)
        headTiltDeg = try container.decode(Double.self, forKey: .headTiltDeg)
        headToShoulderRatio = try container.decode(Double.self, forKey: .headToShoulderRatio)
        scaleMetric = try container.decode(Double.self, forKey: .scaleMetric)
        forwardLeanOffset = try container.decode(Double.self, forKey: .forwardLeanOffset)
        calibratedAt = try container.decode(String.self, forKey: .calibratedAt)
        deviceName = try container.decodeIfPresent(String.self, forKey: .deviceName)
        seat = try container.decodeIfPresent(VisionSeatAnchor.self, forKey: .seat)
        headForward = try container.decodeIfPresent(VisionHeadForward.self, forKey: .headForward)
        source = try container.decodeIfPresent(VisionSensorSource.self, forKey: .source)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(mode, forKey: .mode)
        try container.encode(shoulderAngleDeg, forKey: .shoulderAngleDeg)
        try container.encode(headTiltDeg, forKey: .headTiltDeg)
        try container.encode(headToShoulderRatio, forKey: .headToShoulderRatio)
        try container.encode(scaleMetric, forKey: .scaleMetric)
        try container.encode(forwardLeanOffset, forKey: .forwardLeanOffset)
        try container.encode(calibratedAt, forKey: .calibratedAt)
        try container.encodeIfPresent(seat, forKey: .seat)
        try container.encodeIfPresent(headForward, forKey: .headForward)
        try container.encodeIfPresent(source, forKey: .source)
        // The server treats a missing deviceName as "leave the previous camera", so nil must be explicit null.
        if let deviceName {
            try container.encode(deviceName, forKey: .deviceName)
        } else {
            try container.encodeNil(forKey: .deviceName)
        }
    }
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
    var cameraRotate180: Bool = false
    var activeSensorSource: VisionSensorSource?
    var padCameraRotate180: Bool?
    var reminderLevels: VisionModeValues<VisionReminderLevel>?
    var forwardDirections: VisionModeValues<VisionForwardDirection>?

    private enum CodingKeys: String, CodingKey {
        case computer
        case homework
        case muteWorkVoiceInHomework
        case suppressFeishuWhenPresent
        case homeworkFeishuReport
        case autoNightLightOffMinutes
        case gesturesEnabled
        case cameraRotate180
        case activeSensorSource
        case padCameraRotate180
        case reminderLevels
        case forwardDirections
    }

    init(
        computer: VisionModeConfig,
        homework: VisionModeConfig,
        muteWorkVoiceInHomework: Bool,
        suppressFeishuWhenPresent: Bool,
        homeworkFeishuReport: Bool,
        autoNightLightOffMinutes: Int?,
        gesturesEnabled: Bool,
        cameraRotate180: Bool = false,
        activeSensorSource: VisionSensorSource? = .local,
        padCameraRotate180: Bool? = false,
        reminderLevels: VisionModeValues<VisionReminderLevel>? = nil,
        forwardDirections: VisionModeValues<VisionForwardDirection>? = nil
    ) {
        self.computer = computer
        self.homework = homework
        self.muteWorkVoiceInHomework = muteWorkVoiceInHomework
        self.suppressFeishuWhenPresent = suppressFeishuWhenPresent
        self.homeworkFeishuReport = homeworkFeishuReport
        self.autoNightLightOffMinutes = autoNightLightOffMinutes
        self.gesturesEnabled = gesturesEnabled
        self.cameraRotate180 = cameraRotate180
        self.activeSensorSource = activeSensorSource
        self.padCameraRotate180 = padCameraRotate180
        self.reminderLevels = reminderLevels
        self.forwardDirections = forwardDirections
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        computer = try container.decode(VisionModeConfig.self, forKey: .computer)
        homework = try container.decode(VisionModeConfig.self, forKey: .homework)
        muteWorkVoiceInHomework = try container.decode(Bool.self, forKey: .muteWorkVoiceInHomework)
        suppressFeishuWhenPresent = try container.decode(Bool.self, forKey: .suppressFeishuWhenPresent)
        homeworkFeishuReport = try container.decode(Bool.self, forKey: .homeworkFeishuReport)
        autoNightLightOffMinutes = try container.decodeIfPresent(Int.self, forKey: .autoNightLightOffMinutes)
        gesturesEnabled = try container.decode(Bool.self, forKey: .gesturesEnabled)
        cameraRotate180 = try container.decodeIfPresent(Bool.self, forKey: .cameraRotate180) ?? false
        activeSensorSource = try container.decodeIfPresent(VisionSensorSource.self, forKey: .activeSensorSource) ?? .local
        padCameraRotate180 = try container.decodeIfPresent(Bool.self, forKey: .padCameraRotate180) ?? false
        reminderLevels = try container.decodeIfPresent(VisionModeValues<VisionReminderLevel>.self, forKey: .reminderLevels)
        forwardDirections = try container.decodeIfPresent(VisionModeValues<VisionForwardDirection>.self, forKey: .forwardDirections)
    }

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
        gesturesEnabled: false,
        cameraRotate180: false
    )

    static var current: VisionSettings {
        var settings = defaults
        settings.reminderLevels = VisionModeValues(computer: .relaxed, homework: .relaxed)
        return settings
    }
}

/// EXIF orientation raw values matching `CGImagePropertyOrientation` (`.up == 1`, `.down == 3` for 180° inverted mounts).
enum VisionFrameOrientation: UInt32, Equatable, Sendable {
    case up = 1
    case down = 3

    static func resolve(rotate180: Bool) -> VisionFrameOrientation {
        rotate180 ? .down : .up
    }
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

struct VisionCalibrationProgress: Equatable, Sendable {
    var active: Bool
    var mode: VisionActiveMode
    var remainingSec: Int
    var totalSec: Double
    var startedAt: String
    var calibrationId: String? = nil
}

extension VisionCalibrationProgress: Codable {
    private enum CodingKeys: String, CodingKey {
        case active
        case mode
        case remainingSec
        case totalSec
        case startedAt
        case calibrationId
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        active = try container.decode(Bool.self, forKey: .active)
        mode = try container.decode(VisionActiveMode.self, forKey: .mode)
        remainingSec = Self.decodeRemaining(container)
        totalSec = try container.decode(Double.self, forKey: .totalSec)
        startedAt = try container.decode(String.self, forKey: .startedAt)
        calibrationId = try container.decodeIfPresent(String.self, forKey: .calibrationId)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(active, forKey: .active)
        try container.encode(mode, forKey: .mode)
        try container.encode(remainingSec, forKey: .remainingSec)
        try container.encode(totalSec, forKey: .totalSec)
        try container.encode(startedAt, forKey: .startedAt)
        try container.encodeIfPresent(calibrationId, forKey: .calibrationId)
    }

    private static func decodeRemaining(_ container: KeyedDecodingContainer<CodingKeys>) -> Int {
        if let value = try? container.decode(Int.self, forKey: .remainingSec) {
            return max(0, value)
        }
        if let value = try? container.decode(Double.self, forKey: .remainingSec), value.isFinite {
            return max(0, Int(ceil(value)))
        }
        return 0
    }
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
    var seatState: VisionSeatState? = nil
    var study: VisionStudyProgress? = nil
    var seatedSeconds: Int
    var awaySeconds: Int
    var postureState: VisionPostureState
    var activeIssue: PostureIssueKind?
    var activeAlert: VisionAlertBanner?
    var liveMetrics: VisionLiveMetrics? = nil
    var previewActiveUntil: String? = nil
    var lastGesture: VisionGestureEvent? = nil
    var calibration: VisionCalibrationProgress?
    var calibrations: VisionCalibrationStore
    var padCalibrations: VisionCalibrationStore? = nil
    var activeSensorSource: VisionSensorSource? = nil
    var padLease: PadLeaseSnapshot? = nil
    var customSigns: [VisionCustomSignPhrase]? = nil
    var signRecording: VisionSignRecordingProgress? = nil
    var pauseUntil: String?
    var settings: VisionSettings
    var todayStats: VisionDailyStatStore
    var lastUpdatedAt: String?
    var reason: String?
    var terminalId: String? = nil

    var hostSnapshot: Self? {
        guard terminalId == nil || terminalId == "host",
              activeSensorSource != .pad, settings.activeSensorSource != .pad else { return nil }
        var snapshot = self
        snapshot.activeSensorSource = .local
        snapshot.settings.activeSensorSource = .local
        snapshot.padLease = nil
        snapshot.padCalibrations = nil
        return snapshot
    }
}

struct VisionCommandEvent: Codable, Equatable, Sendable {
    var id: String
    var action: VisionCommandAction
    var mode: VisionMode?
    var targetMode: VisionActiveMode?
    var calibrationId: String? = nil
    var pauseMinutes: Int?
    var previewSeconds: Int? = nil
    var settings: VisionSettings?
    var calibrations: VisionCalibrationStore?
    var padCalibrations: VisionCalibrationStore? = nil
    var sensorSource: VisionSensorSource? = nil
    var padLeaseId: String? = nil
    var customSigns: [VisionCustomSignPhrase]? = nil
    var signRecord: VisionCustomSignRecordRequest? = nil
    var issuedAt: String
    var terminalId: String? = nil

    var hostCommand: Self? {
        guard terminalId == nil || terminalId == "host", sensorSource != .pad, padLeaseId == nil else { return nil }
        var command = self
        command.settings?.activeSensorSource = .local
        command.padCalibrations = nil
        return command
    }
}

struct VisionAlertEventPayload: Codable, Equatable, Sendable {
    var kind: String
    var issue: PostureIssueKind?
    var severity: VisionAlertSeverity
    var message: String
    var triggeredAt: String?
}

struct VisionStateReportRequest: Equatable, Sendable {
    var reportId: String? = nil
    var reportSeq: Int? = nil
    var captureEpoch: Int? = nil
    var calibrationId: String? = nil
    var recordingId: String? = nil
    var mode: VisionMode
    var runtimeState: VisionRuntimeState
    var permission: VisionPermissionState
    var deviceName: String?
    var presence: VisionPresenceState
    var seatState: VisionSeatState? = nil
    var study: VisionStudyProgress? = nil
    var seatedSeconds: Int? = nil
    var awaySeconds: Int? = nil
    var postureState: VisionPostureState
    var activeIssue: PostureIssueKind?
    var liveMetrics: VisionLiveMetrics? = nil
    var calibration: VisionCalibrationProgress?
    var completedCalibration: VisionCalibrationBaseline?
    var sensorSource: VisionSensorSource? = nil
    var padLeaseId: String? = nil
    var alertEvent: VisionAlertEventPayload?
    var gestureEvent: VisionGestureEventReport? = nil
    var signRecording: VisionSignRecordingProgress? = nil
    var completedCustomSign: VisionCustomSignCreateRequest? = nil
    var pauseUntil: String?
    var deltaPresentSec: Int?
    var deltaGoodPostureSec: Int?
    var reason: String?
}

extension VisionStateReportRequest: Codable {
    private enum CodingKeys: String, CodingKey {
        case reportId
        case reportSeq
        case captureEpoch
        case calibrationId
        case recordingId
        case mode
        case runtimeState
        case permission
        case deviceName
        case presence
        case seatState
        case study
        case seatedSeconds
        case awaySeconds
        case postureState
        case activeIssue
        case liveMetrics
        case calibration
        case completedCalibration
        case sensorSource
        case padLeaseId
        case alertEvent
        case gestureEvent
        case signRecording
        case completedCustomSign
        case pauseUntil
        case deltaPresentSec
        case deltaGoodPostureSec
        case reason
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        reportId = try container.decodeIfPresent(String.self, forKey: .reportId)
        reportSeq = try container.decodeIfPresent(Int.self, forKey: .reportSeq)
        captureEpoch = try container.decodeIfPresent(Int.self, forKey: .captureEpoch)
        calibrationId = try container.decodeIfPresent(String.self, forKey: .calibrationId)
        recordingId = try container.decodeIfPresent(String.self, forKey: .recordingId)
        mode = try container.decode(VisionMode.self, forKey: .mode)
        runtimeState = try container.decode(VisionRuntimeState.self, forKey: .runtimeState)
        permission = try container.decode(VisionPermissionState.self, forKey: .permission)
        deviceName = try container.decodeIfPresent(String.self, forKey: .deviceName)
        presence = try container.decode(VisionPresenceState.self, forKey: .presence)
        seatState = try container.decodeIfPresent(VisionSeatState.self, forKey: .seatState)
        study = try container.decodeIfPresent(VisionStudyProgress.self, forKey: .study)
        seatedSeconds = try container.decodeIfPresent(Int.self, forKey: .seatedSeconds)
        awaySeconds = try container.decodeIfPresent(Int.self, forKey: .awaySeconds)
        postureState = try container.decode(VisionPostureState.self, forKey: .postureState)
        activeIssue = try container.decodeIfPresent(PostureIssueKind.self, forKey: .activeIssue)
        liveMetrics = try container.decodeIfPresent(VisionLiveMetrics.self, forKey: .liveMetrics)
        calibration = try container.decodeIfPresent(VisionCalibrationProgress.self, forKey: .calibration)
        completedCalibration = try container.decodeIfPresent(VisionCalibrationBaseline.self, forKey: .completedCalibration)
        sensorSource = try container.decodeIfPresent(VisionSensorSource.self, forKey: .sensorSource)
        padLeaseId = try container.decodeIfPresent(String.self, forKey: .padLeaseId)
        alertEvent = try container.decodeIfPresent(VisionAlertEventPayload.self, forKey: .alertEvent)
        gestureEvent = try container.decodeIfPresent(VisionGestureEventReport.self, forKey: .gestureEvent)
        signRecording = try container.decodeIfPresent(VisionSignRecordingProgress.self, forKey: .signRecording)
        completedCustomSign = try container.decodeIfPresent(VisionCustomSignCreateRequest.self, forKey: .completedCustomSign)
        pauseUntil = try container.decodeIfPresent(String.self, forKey: .pauseUntil)
        deltaPresentSec = try container.decodeIfPresent(Int.self, forKey: .deltaPresentSec)
        deltaGoodPostureSec = try container.decodeIfPresent(Int.self, forKey: .deltaGoodPostureSec)
        reason = try container.decodeIfPresent(String.self, forKey: .reason)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(reportId, forKey: .reportId)
        try container.encodeIfPresent(reportSeq, forKey: .reportSeq)
        try container.encodeIfPresent(captureEpoch, forKey: .captureEpoch)
        try container.encodeIfPresent(calibrationId, forKey: .calibrationId)
        try container.encodeIfPresent(recordingId, forKey: .recordingId)
        try container.encode(mode, forKey: .mode)
        try container.encode(runtimeState, forKey: .runtimeState)
        try container.encode(permission, forKey: .permission)
        try container.encode(deviceName, forKey: .deviceName)
        try container.encode(presence, forKey: .presence)
        if let seatState {
            try container.encode(seatState, forKey: .seatState)
            try container.encode(study, forKey: .study)
            try container.encodeIfPresent(seatedSeconds, forKey: .seatedSeconds)
            try container.encodeIfPresent(awaySeconds, forKey: .awaySeconds)
        }
        try container.encode(postureState, forKey: .postureState)
        try container.encode(activeIssue, forKey: .activeIssue)
        try container.encodeIfPresent(liveMetrics, forKey: .liveMetrics)
        try container.encode(calibration, forKey: .calibration)
        try container.encode(completedCalibration, forKey: .completedCalibration)
        try container.encodeIfPresent(sensorSource, forKey: .sensorSource)
        if sensorSource == .pad || padLeaseId != nil {
            try container.encode(padLeaseId, forKey: .padLeaseId)
        }
        try container.encode(alertEvent, forKey: .alertEvent)
        try container.encodeIfPresent(gestureEvent, forKey: .gestureEvent)
        try container.encodeIfPresent(signRecording, forKey: .signRecording)
        try container.encodeIfPresent(completedCustomSign, forKey: .completedCustomSign)
        try container.encode(pauseUntil, forKey: .pauseUntil)
        try container.encodeIfPresent(deltaPresentSec, forKey: .deltaPresentSec)
        try container.encodeIfPresent(deltaGoodPostureSec, forKey: .deltaGoodPostureSec)
        try container.encodeIfPresent(reason, forKey: .reason)
    }

    var hasUnsentContent: Bool {
        completedCalibration != nil || alertEvent != nil || gestureEvent != nil || completedCustomSign != nil
            || (deltaPresentSec ?? 0) > 0 || (deltaGoodPostureSec ?? 0) > 0
    }
}

struct VisionModeRequest: Codable, Equatable, Sendable {
    var mode: VisionMode
    var sendReportOnEnd: Bool?
    var source: String?
}

struct VisionCalibrateRequest: Codable, Equatable, Sendable {
    var calibrationId: String? = nil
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

struct VisionSettingsUpdateRequest: Codable, Equatable, Sendable {
    var gesturesEnabled: Bool?
}

enum VisionStateDelivery: Equatable, Sendable {
    case accepted
    case retryable
    case permanentRejection

    /// `400`/`409`/`422` are permanent client rejections. Auth, rate limits,
    /// server errors, transport failures, and stale cursors stay retryable.
    static func classify(statusCode: Int?, reason: String?) -> VisionStateDelivery {
        if reason == "stale_report" || reason == "stale_pause_report" {
            return .retryable
        }
        guard let statusCode else { return .retryable }
        if (200..<300).contains(statusCode) { return .accepted }
        if statusCode == 400 || statusCode == 409 || statusCode == 422 { return .permanentRejection }
        return .retryable
    }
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

    static func resolve(
        mode: VisionMode,
        runtimeState: VisionRuntimeState,
        previewActive: Bool = false,
        activeSensorSource: VisionSensorSource = .local
    ) -> VisionCapturePlan {
        let hardBlocked: Set<VisionRuntimeState> = [.permissionDenied, .deviceMissing, .error]
        let blocked: Set<VisionRuntimeState> = [.off, .permissionDenied, .deviceMissing, .error]
        let running = activeSensorSource == .local && (
            (mode != .off && !blocked.contains(runtimeState)) || (previewActive && !hardBlocked.contains(runtimeState))
        )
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
    static let maximumPadJpegBytes = 163_840
    static let calibrationInterval: TimeInterval = 0.2
    static let presentInterval: TimeInterval = 0.5
    static let awayInterval: TimeInterval = 2.0
    static let gestureInterval: TimeInterval = 0.125
    static let staleFloor: TimeInterval = 6

    static func staleAfter(_ interval: TimeInterval) -> TimeInterval {
        max(staleFloor, interval * 3)
    }

    static func interval(
        runtimeState: VisionRuntimeState,
        presence: VisionPresenceState,
        gesturesEnabled: Bool = false,
        signRecording: Bool = false
    ) -> TimeInterval? {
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
            case .unknown:
                return presentInterval
            case .present:
                return (gesturesEnabled || signRecording) ? gestureInterval : presentInterval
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
    var frameAspectRatio: Double = 1.0
}

struct VisionPostureFrameSample: Equatable, Sendable {
    var confidence: Double
    var shoulderAngleDeg: Double
    var headTiltDeg: Double
    var headToShoulderRatio: Double
    var scaleMetric: Double
    var forwardLeanOffset: Double
    var seat: VisionSeatAnchor? = nil
    var hasReliableHead: Bool = true
    var hasHeadTilt: Bool = true
    var hasForwardLean: Bool = true
    var hasShoulderAngle: Bool = true
    var headForward: VisionHeadForward? = nil
    var shoulderHorizontalSpan: Double? = nil
}

struct VisionHeadForward: Codable, Equatable, Sendable {
    var noseX: Double
    var noseNeckOffset: Double

    func displacement(from reference: Self, shoulderWidth: Double, direction: VisionForwardDirection) -> Double {
        let travel = (noseX - reference.noseX) * direction.sign
        let extensionFromNeck = (noseNeckOffset - reference.noseNeckOffset) * direction.sign
        return min(travel, extensionFromNeck) / shoulderWidth
    }
}

struct VisionPartialPose: Equatable, Sendable {
    var anchor: VisionJoint
    var missingKeypoints: [String]
    var headForward: VisionHeadForward?
    var headTilt: Double?
    var shoulderAngle: Double?
    var shoulderHorizontalSpan: Double? = nil
}

enum VisionPoseMetrics {
    static let minimumConfidence = 0.30
    static let shoulderAngleMinimumConfidence = 0.45
    static let minimumShoulderHorizontalSpan = 0.08
    private static let minimumShoulderWidth = 0.02

    static func missingKeypoints(from input: VisionPoseMetricsInput?, personDetected: Bool) -> [String] {
        guard let input else {
            return personDetected ? ["left_shoulder", "right_shoulder", "nose"] : ["person"]
        }
        var missing: [String] = []
        if (input.leftShoulder?.confidence ?? 0) < minimumConfidence {
            missing.append("left_shoulder")
        }
        if (input.rightShoulder?.confidence ?? 0) < minimumConfidence {
            missing.append("right_shoulder")
        }
        if headAnchor(from: input) == nil {
            missing.append("nose")
        }
        return missing
    }

    static func sample(from input: VisionPoseMetricsInput) -> VisionPostureFrameSample? {
        guard let left = input.leftShoulder, let right = input.rightShoulder,
              let head = headAnchor(from: input) else {
            return nil
        }
        guard left.confidence >= minimumConfidence,
              right.confidence >= minimumConfidence,
              head.confidence >= minimumConfidence else {
            return nil
        }
        let shoulderWidth = hypot(right.x - left.x, right.y - left.y)
        guard shoulderWidth >= minimumShoulderWidth else { return nil }
        let shoulderMidX = (left.x + right.x) / 2
        let shoulderMidY = (left.y + right.y) / 2
        let aspectRatio = input.frameAspectRatio
        let shoulderHorizontalSpan = abs(right.x - left.x)
        let hasShoulderAngle = left.confidence >= shoulderAngleMinimumConfidence
            && right.confidence >= shoulderAngleMinimumConfidence
            && shoulderHorizontalSpan >= minimumShoulderHorizontalSpan
        let shoulderAngle = VisionAngle.undirectedLine(from: left, to: right, aspectRatio: aspectRatio)
        let ratio = (head.y - shoulderMidY) / shoulderWidth

        var headTilt = 0.0
        var hasHeadTilt = false
        var tiltConfidence = 1.0
        if let tilt = angle(input.leftEye, input.rightEye, aspectRatio: aspectRatio) {
            headTilt = tilt.degrees
            hasHeadTilt = true
            tiltConfidence = min(input.leftEye?.confidence ?? 0, input.rightEye?.confidence ?? 0)
        } else if let tilt = angle(input.leftEar, input.rightEar, aspectRatio: aspectRatio) {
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
        } else if let leftEye = input.leftEye, let rightEye = input.rightEye,
                  leftEye.confidence >= minimumConfidence, rightEye.confidence >= minimumConfidence {
            lean = (((leftEye.x + rightEye.x) / 2) - shoulderMidX) / shoulderWidth
            hasLean = true
            leanConfidence = min(leftEye.confidence, rightEye.confidence)
        }

        let scale: Double
        if let faceWidth = input.faceWidth, faceWidth > 0 {
            scale = 0.5 * shoulderWidth + 0.5 * faceWidth
        } else {
            scale = shoulderWidth
        }
        let confidence = min(left.confidence, right.confidence, head.confidence, tiltConfidence, leanConfidence)
        return VisionPostureFrameSample(
            confidence: confidence,
            shoulderAngleDeg: shoulderAngle,
            headTiltDeg: headTilt,
            headToShoulderRatio: ratio,
            scaleMetric: scale,
            forwardLeanOffset: lean,
            seat: VisionSeatAnchor(centerX: shoulderMidX, centerY: shoulderMidY, shoulderWidth: shoulderWidth),
            hasReliableHead: head == input.nose,
            hasHeadTilt: hasHeadTilt,
            hasForwardLean: hasLean,
            hasShoulderAngle: hasShoulderAngle,
            headForward: headForward(from: input),
            shoulderHorizontalSpan: shoulderHorizontalSpan
        )
    }

    static func partialSample(from input: VisionPoseMetricsInput) -> VisionPartialPose? {
        let left = reliable(input.leftShoulder)
        let right = reliable(input.rightShoulder)
        let neck = reliable(input.neck)
        let shoulders = midpoint(left, right)
        guard let anchor = shoulders ?? neck ?? left ?? right else { return nil }
        var missing: [String] = []
        if left == nil { missing.append("left_shoulder") }
        if right == nil { missing.append("right_shoulder") }
        if reliable(input.nose) == nil { missing.append("nose") }
        if neck == nil { missing.append("neck") }
        let aspectRatio = input.frameAspectRatio
        let shoulderHorizontalSpan: Double? = if let left, let right { abs(right.x - left.x) } else { nil }
        let shoulderAngle: Double? = if let left, let right,
                                         left.confidence >= shoulderAngleMinimumConfidence,
                                         right.confidence >= shoulderAngleMinimumConfidence,
                                         abs(right.x - left.x) >= minimumShoulderHorizontalSpan,
                                         hypot(right.x - left.x, right.y - left.y) >= minimumShoulderWidth {
            VisionAngle.undirectedLine(from: left, to: right, aspectRatio: aspectRatio)
        } else {
            nil
        }
        return VisionPartialPose(
            anchor: anchor,
            missingKeypoints: missing,
            headForward: headForward(from: input),
            headTilt: (angle(input.leftEye, input.rightEye, aspectRatio: aspectRatio)
                ?? angle(input.leftEar, input.rightEar, aspectRatio: aspectRatio))?.degrees,
            shoulderAngle: shoulderAngle,
            shoulderHorizontalSpan: shoulderHorizontalSpan
        )
    }

    private static func reliable(_ joint: VisionJoint?) -> VisionJoint? {
        guard let joint, joint.confidence >= minimumConfidence,
              (0...1).contains(joint.x), (0...1).contains(joint.y) else { return nil }
        return joint
    }

    private static func headForward(from input: VisionPoseMetricsInput) -> VisionHeadForward? {
        guard let nose = reliable(input.nose), let neck = reliable(input.neck),
              nose.y > neck.y else { return nil }
        return VisionHeadForward(noseX: nose.x, noseNeckOffset: nose.x - neck.x)
    }

    /// Uses nose when visible; falls back to eyes, ears, or neck when head is bowed during homework.
    private static func headAnchor(from input: VisionPoseMetricsInput) -> VisionJoint? {
        if let nose = input.nose, nose.confidence >= minimumConfidence {
            return nose
        }
        if let mid = midpoint(input.leftEye, input.rightEye) {
            return mid
        }
        if let eye = bestSingle(input.leftEye, input.rightEye) {
            return eye
        }
        if let mid = midpoint(input.leftEar, input.rightEar) {
            return mid
        }
        if let ear = bestSingle(input.leftEar, input.rightEar) {
            return ear
        }
        if let neck = input.neck, neck.confidence >= minimumConfidence {
            return neck
        }
        return nil
    }

    private static func midpoint(_ lhs: VisionJoint?, _ rhs: VisionJoint?) -> VisionJoint? {
        guard let lhs, let rhs,
              lhs.confidence >= minimumConfidence,
              rhs.confidence >= minimumConfidence else {
            return nil
        }
        return VisionJoint(
            x: (lhs.x + rhs.x) / 2,
            y: (lhs.y + rhs.y) / 2,
            confidence: min(lhs.confidence, rhs.confidence)
        )
    }

    private static func bestSingle(_ lhs: VisionJoint?, _ rhs: VisionJoint?) -> VisionJoint? {
        let candidates = [lhs, rhs].compactMap { $0 }.filter { $0.confidence >= minimumConfidence }
        return candidates.max { $0.confidence < $1.confidence }
    }

    private static func angle(
        _ left: VisionJoint?,
        _ right: VisionJoint?,
        aspectRatio: Double = 1.0
    ) -> (degrees: Double, confidence: Double)? {
        guard let left, let right,
              left.confidence >= minimumConfidence,
              right.confidence >= minimumConfidence else {
            return nil
        }
        let degrees = VisionAngle.undirectedLine(from: left, to: right, aspectRatio: aspectRatio)
        return (degrees, min(left.confidence, right.confidence))
    }
}

enum VisionAngle {
    /// Undirected line angle in [-90°, +90°]. Swapping the endpoints does not flip the sign.
    /// `aspectRatio` (`width / height`) converts normalized `[0,1]x[0,1]` deltas into square pixel proportions.
    static func undirectedLine(from start: VisionJoint, to end: VisionJoint, aspectRatio: Double = 1.0) -> Double {
        let scaleX = aspectRatio.isFinite && aspectRatio > 0 ? aspectRatio : 1.0
        let dx = (end.x - start.x) * scaleX
        let dy = end.y - start.y
        if dx < 0 || (dx == 0 && dy < 0) {
            return normalizeUndirected(atan2(-dy, -dx) * 180 / .pi)
        }
        return normalizeUndirected(atan2(dy, dx) * 180 / .pi)
    }

    static func undirectedDelta(_ lhs: Double, _ rhs: Double) -> Double {
        abs(normalizeUndirected(lhs - rhs))
    }

    static func normalizeUndirected(_ degrees: Double) -> Double {
        guard degrees.isFinite else { return 0 }
        var value = degrees.truncatingRemainder(dividingBy: 180)
        if value <= -90 { value += 180 }
        if value > 90 { value -= 180 }
        if value == -90 { value = 90 }
        return value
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
                calibratedAt: "1970-01-01T00:00:00.000Z",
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
                calibratedAt: "1970-01-01T00:00:00.000Z",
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
        if sample.hasHeadTilt, exceeds(VisionAngle.undirectedDelta(sample.headTiltDeg, baseline.headTiltDeg), 15) {
            found.append(.headTilt)
        }
        if sample.hasShoulderAngle, exceeds(VisionAngle.undirectedDelta(sample.shoulderAngleDeg, baseline.shoulderAngleDeg), 10) {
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
    private(set) var startedAt: Date
    let deviceName: String?
    let calibrationId: String?
    let requiresSeat: Bool
    private var waitingForFirstFrame: Bool
    private var samplingHoldUntil: Date?
    private(set) var acceptedCount = 0
    private var shoulder: [Double] = []
    private var tilt: [Double] = []
    private var ratio: [Double] = []
    private var scale: [Double] = []
    private var lean: [Double] = []
    private var seats: [VisionSeatAnchor] = []
    private var headForwardSamples: [VisionHeadForward] = []

    init(mode: VisionActiveMode, startedAt: Date, deviceName: String?, calibrationId: String? = nil,
         requiresSeat: Bool = false, waitingForFirstFrame: Bool = false, samplingHoldUntil: Date? = nil) {
        self.mode = mode
        self.startedAt = startedAt
        self.deviceName = deviceName
        self.calibrationId = calibrationId
        self.requiresSeat = requiresSeat
        self.waitingForFirstFrame = waitingForFirstFrame
        self.samplingHoldUntil = samplingHoldUntil
    }

    func isHoldingSampling(at time: Date) -> Bool {
        if let holdUntil = samplingHoldUntil {
            return time < holdUntil
        }
        return false
    }

    mutating func releaseSamplingHold(at time: Date) -> Bool {
        guard samplingHoldUntil != nil else { return false }
        samplingHoldUntil = nil
        startedAt = time
        return true
    }

    mutating func noteFrame(at time: Date) {
        if let holdUntil = samplingHoldUntil {
            guard time >= holdUntil else { return }
            samplingHoldUntil = nil
            waitingForFirstFrame = false
            startedAt = time
            return
        }
        guard waitingForFirstFrame, time >= startedAt else { return }
        waitingForFirstFrame = false
        startedAt = time
    }
    mutating func add(_ sample: VisionPostureFrameSample) {
        guard sample.confidence >= VisionPoseMetrics.minimumConfidence else { return }
        acceptedCount += 1
        if sample.hasShoulderAngle { shoulder.append(sample.shoulderAngleDeg) }
        if sample.hasHeadTilt { tilt.append(sample.headTiltDeg) }
        if sample.hasReliableHead { ratio.append(sample.headToShoulderRatio) }
        scale.append(sample.scaleMetric)
        if sample.hasForwardLean { lean.append(sample.forwardLeanOffset) }
        if let headForward = sample.headForward { headForwardSamples.append(headForward) }
        if let seat = sample.seat,
           (0...1).contains(seat.centerX), (0...1).contains(seat.centerY), (0.02...1.5).contains(seat.shoulderWidth) {
            seats.append(seat)
        }
    }

    func progress(at now: Date) -> VisionCalibrationProgress {
        let holding = isHoldingSampling(at: now)
        let elapsed = (waitingForFirstFrame || holding) ? 0 : max(0, now.timeIntervalSince(startedAt))
        let remaining = max(0, Self.duration - elapsed)
        let ceiled = remaining.isFinite ? ceil(remaining) : 0
        return VisionCalibrationProgress(
            active: true,
            mode: mode,
            remainingSec: max(0, Int(ceiled)),
            totalSec: Self.duration,
            startedAt: VisionTime.string(from: startedAt),
            calibrationId: calibrationId
        )
    }

    func finalize(at now: Date) -> VisionCalibrationResult {
        if let holdUntil = samplingHoldUntil {
            if now < holdUntil { return .pending }
            // Hold expired without an intervening frame; wait for duration from holdUntil.
            return now.timeIntervalSince(holdUntil) >= Self.duration ? .failed : .pending
        }
        if waitingForFirstFrame {
            return now.timeIntervalSince(startedAt) >= 8 ? .failed : .pending
        }
        guard now.timeIntervalSince(startedAt) >= Self.duration else { return .pending }
        guard acceptedCount > 0, !requiresSeat || seats.count >= 3 else { return .failed }
        let fallback = VisionPostureDefaults.baseline(for: mode, deviceName: deviceName)
        let seat: VisionSeatAnchor?
        if let x = VisionStats.median(seats.map(\.centerX)), let y = VisionStats.median(seats.map(\.centerY)),
           let width = VisionStats.median(seats.map(\.shoulderWidth)) {
            seat = VisionSeatAnchor(centerX: x, centerY: y, shoulderWidth: width)
        } else {
            seat = nil
        }
        let headForward: VisionHeadForward?
        if seat != nil, headForwardSamples.count >= 3,
           let noseX = VisionStats.median(headForwardSamples.map(\.noseX)),
           let offset = VisionStats.median(headForwardSamples.map(\.noseNeckOffset)) {
            headForward = VisionHeadForward(noseX: noseX, noseNeckOffset: offset)
        } else {
            headForward = nil
        }
        return .completed(VisionCalibrationBaseline(
            mode: mode,
            shoulderAngleDeg: VisionStats.median(shoulder) ?? fallback.shoulderAngleDeg,
            headTiltDeg: VisionStats.median(tilt) ?? fallback.headTiltDeg,
            headToShoulderRatio: VisionStats.median(ratio) ?? (seat == nil ? fallback.headToShoulderRatio : 0),
            scaleMetric: VisionStats.median(scale) ?? fallback.scaleMetric,
            forwardLeanOffset: VisionStats.median(lean) ?? fallback.forwardLeanOffset,
            calibratedAt: VisionTime.string(from: now),
            deviceName: deviceName,
            seat: seat,
            headForward: headForward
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
    static let unknownGraceSec: TimeInterval = 2.5

    private var issue: PostureIssueKind?
    private var since: Date?
    private var visualAt: Date?
    private var unknownSince: Date?
    private var cooldownUntil: Date?

    mutating func reset() {
        issue = nil
        since = nil
        visualAt = nil
        unknownSince = nil
        cooldownUntil = nil
    }

    /// The same posture was acknowledged locally. The cooldown blocks an immediate re-alert.
    mutating func acknowledge(until deadline: Date) {
        cooldownUntil = deadline
        issue = nil
        since = nil
        visualAt = nil
        unknownSince = nil
    }

    mutating func observe(
        issue next: PostureIssueKind?,
        at now: Date,
        config: VisionModeConfig,
        mode: VisionActiveMode,
        isUnknown: Bool = false
    ) -> VisionAlertEmission? {
        if let cooldownUntil, now < cooldownUntil {
            unknownSince = nil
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
            if isUnknown, since != nil {
                if unknownSince == nil {
                    unknownSince = now
                    return nil
                }
                if let unknownSince, now.timeIntervalSince(unknownSince) <= Self.unknownGraceSec {
                    return nil
                }
            }
            issue = nil
            since = nil
            visualAt = nil
            unknownSince = nil
            return nil
        }
        if let unknownSince {
            self.unknownSince = nil
            if now.timeIntervalSince(unknownSince) > Self.unknownGraceSec {
                issue = next
                since = now
                visualAt = nil
                return nil
            }
        }
        // Keep the continuous bad-posture streak alive when switching between bad posture kinds
        // (e.g. head_low -> slouch -> too_close) so voice escalation is not endlessly reset.
        if since == nil {
            issue = next
            since = now
            visualAt = nil
            return nil
        }
        issue = next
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
        self.unknownSince = nil
        return VisionAlertEmission(
            kind: "posture",
            issue: next,
            severity: .voice,
            message: VisionAlertCopy.message(mode: mode, issue: next, severity: .voice)
        )
    }

    func telemetry(
        at now: Date,
        config: VisionModeConfig,
        hasSample: Bool,
        hasIssue: Bool
    ) -> (issueDurationSec: Double, visualThresholdSec: Int, voiceThresholdSec: Int, cooldownRemainingSec: Double, stage: VisionEscalationStage) {
        let visualThreshold = max(1, config.alertDelaySec)
        let voiceThreshold = max(visualThreshold + 1, config.alertDelaySec + config.voiceEscalationSec)
        if let cooldownUntil, now < cooldownUntil {
            return (
                issueDurationSec: 0,
                visualThresholdSec: visualThreshold,
                voiceThresholdSec: voiceThreshold,
                cooldownRemainingSec: max(0, cooldownUntil.timeIntervalSince(now)),
                stage: .cooldown
            )
        }
        let duration = since.map { max(0, now.timeIntervalSince($0)) } ?? 0
        if !hasSample {
            return (
                issueDurationSec: duration,
                visualThresholdSec: visualThreshold,
                voiceThresholdSec: voiceThreshold,
                cooldownRemainingSec: 0,
                stage: .unknown
            )
        }
        if !hasIssue {
            return (
                issueDurationSec: 0,
                visualThresholdSec: visualThreshold,
                voiceThresholdSec: voiceThreshold,
                cooldownRemainingSec: 0,
                stage: .good
            )
        }
        let stage: VisionEscalationStage = visualAt != nil ? .visual : .warning
        return (
            issueDurationSec: duration,
            visualThresholdSec: visualThreshold,
            voiceThresholdSec: voiceThreshold,
            cooldownRemainingSec: 0,
            stage: stage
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
            case .postureObscured: return "未看清双肩或头部，请坐正入镜"
            }
        case .voice:
            if mode == .homework, issue != .postureObscured { return "坐直一点、眼睛离书本远一点哦" }
            switch issue {
            case .headLow: return "头低得有点久了，轻轻抬起来哦"
            case .headTilt: return "头有点歪，轻轻摆正哦"
            case .shoulderUneven: return "肩膀有点不平，放松一下哦"
            case .tooClose: return "离屏幕有点近了，往后坐一点哦"
            case .slouch: return "含胸有点久了，挺直腰板哦"
            case .postureObscured:
                return mode == .homework ? "摄像头没看清你的肩膀或坐姿，请坐正露出双肩哦" : "摄像头没看清你的肩膀或坐姿，请坐正一点哦"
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
    static func shouldSuppress(homeworkMute: Bool, role: DeskRole?, hasVisionCommand: Bool) -> Bool {
        guard homeworkMute, !hasVisionCommand else { return false }
        return role == .work
    }
}

// MARK: - Offline commands

enum VisionOfflineAction: Equatable, Sendable {
    case setMode(VisionMode)
    case pause(minutes: Int)
    case resume
    case calibrate(VisionActiveMode?)
    case queryStatus
    case setGestures(Bool)
    case startBreak
}

func parseOfflineVisionCommand(_ text: String) -> VisionOfflineAction? {
    VisionOfflineParser.parse(text)
}

enum VisionOfflineParser {
    private static let commands: [String: VisionOfflineAction] = [
        "开始休息": .startBreak,
        "重新校准写作业坐姿": .calibrate(.homework),
        "校准写作业坐姿": .calibrate(.homework),
        "重新校准作业坐姿": .calibrate(.homework),
        "重新校准写作业模式": .calibrate(.homework),
        "校准写作业模式": .calibrate(.homework),
        "重新校准写作业": .calibrate(.homework),
        "校准写作业": .calibrate(.homework),
        "写作业模式校准": .calibrate(.homework),
        "写作业校准": .calibrate(.homework),
        "作业模式校准": .calibrate(.homework),
        "写作业坐姿校准": .calibrate(.homework),
        "写作业姿态校准": .calibrate(.homework),
        "写作业模式坐姿校准": .calibrate(.homework),
        "写作业模式姿态校准": .calibrate(.homework),
        "写作业模式的坐姿校准": .calibrate(.homework),
        "写作业模式的姿态校准": .calibrate(.homework),
        "开始写作业模式校准": .calibrate(.homework),
        "开始校准写作业模式": .calibrate(.homework),
        "开始校准写作业坐姿": .calibrate(.homework),
        "重新校准电脑坐姿": .calibrate(.computer),
        "校准电脑坐姿": .calibrate(.computer),
        "重新校准电脑模式": .calibrate(.computer),
        "校准电脑模式": .calibrate(.computer),
        "重新校准电脑": .calibrate(.computer),
        "校准电脑": .calibrate(.computer),
        "电脑模式校准": .calibrate(.computer),
        "电脑校准": .calibrate(.computer),
        "电脑坐姿校准": .calibrate(.computer),
        "电脑姿态校准": .calibrate(.computer),
        "电脑模式坐姿校准": .calibrate(.computer),
        "电脑模式姿态校准": .calibrate(.computer),
        "电脑模式的坐姿校准": .calibrate(.computer),
        "电脑模式的姿态校准": .calibrate(.computer),
        "开始电脑模式校准": .calibrate(.computer),
        "开始校准电脑模式": .calibrate(.computer),
        "开始校准电脑坐姿": .calibrate(.computer),
        "校准坐姿": .calibrate(nil),
        "坐姿校准": .calibrate(nil),
        "姿态校准": .calibrate(nil),
        "重新校准坐姿": .calibrate(nil),
        "重新坐姿校准": .calibrate(nil),
        "重新姿态校准": .calibrate(nil),
        "重新校准": .calibrate(nil),
        "开始校准坐姿": .calibrate(nil),
        "开始坐姿校准": .calibrate(nil),
        "开始姿态校准": .calibrate(nil),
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
        "关闭视觉": .setMode(.off),
        "关掉视觉": .setMode(.off),
        "停止视觉感知": .setMode(.off),
        "关闭视觉感知功能": .setMode(.off),
        "关掉视觉感知功能": .setMode(.off),
        "关闭视觉感知模式": .setMode(.off),
        "关闭感知模式": .setMode(.off),
        "关闭感知": .setMode(.off),
        "结束写作业": .setMode(.off),
        "关闭监控": .setMode(.off),
        "停止监控": .setMode(.off),
        "关掉监控": .setMode(.off),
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
        "摄像头": .queryStatus,
        "摄像头开了吗": .queryStatus,
        "查询视觉感知状态": .queryStatus,
        "视觉感知状态": .queryStatus,
        "感知模式状态": .queryStatus,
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
        "打开感知": .setMode(.computer),
        "开启感知": .setMode(.computer),
        "打开感知模式": .setMode(.computer),
        "开启感知模式": .setMode(.computer),
        "打开视觉感知": .setMode(.computer),
        "开启视觉感知": .setMode(.computer),
        "打开视觉": .setMode(.computer),
        "开启视觉": .setMode(.computer),
        "打开视觉感知功能": .setMode(.computer),
        "开启视觉感知功能": .setMode(.computer),
        "打开视觉感知模式": .setMode(.computer),
        "开启视觉感知模式": .setMode(.computer),
        "打开手势控制": .setGestures(true),
        "开启手势控制": .setGestures(true),
        "关闭手势控制": .setGestures(false),
        "关掉手势控制": .setGestures(false),
    ]

    static func parse(_ raw: String) -> VisionOfflineAction? {
        let text = normalize(raw)
        guard !text.isEmpty, text.count <= 24 else { return nil }
        if let exact = commands[text] { return exact }
        if text.wholeMatch(of: /把(?:视觉感知|坐姿检测|摄像头)(?:关了|关掉|关闭)/) != nil { return .setMode(.off) }
        return pauseMinutes(in: text).map { .pause(minutes: $0) }
    }

    static func normalize(_ raw: String) -> String {
        let mapped = raw.precomposedStringWithCompatibilityMapping.lowercased()
        let chars = Array(mapped)
        var text = ""
        text.reserveCapacity(chars.count)
        for index in chars.indices {
            let character = chars[index]
            if character.isLetter || character.isNumber {
                text.append(character)
                continue
            }
            let prevDigit = index > 0 && isDigit(chars[index - 1])
            let nextDigit = index + 1 < chars.count && isDigit(chars[index + 1])
            // Keep a decimal point or a leading sign only when it belongs to a number.
            // Sentence punctuation (`关闭摄像头.` / `暂停检测10分钟.`) is stripped.
            if isDecimalDot(character), prevDigit, nextDigit {
                text.append(character)
            } else if isSignDash(character), nextDigit, !prevDigit {
                text.append(character)
            }
        }
        let prefixes = ["你好小桌", "请你帮我", "请帮我", "帮我", "请你", "请", "小桌", "嗯", "啊"]
        let suffixes = ["一下", "谢谢", "吧", "呀", "啊", "呢", "哦"]
        text = text.replacingOccurrences(of: "较准", with: "校准")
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

    private static func isDigit(_ character: Character) -> Bool {
        character.unicodeScalars.allSatisfy { scalar in
            (48...57).contains(scalar.value) || (0xFF10...0xFF19).contains(scalar.value)
        }
    }

    private static func isDecimalDot(_ character: Character) -> Bool {
        character == "." || character == "．"
    }

    private static func isSignDash(_ character: Character) -> Bool {
        character == "-" || character == "−" || character == "－"
    }

    private static func parseNumber(_ token: String) -> Int? {
        if token.contains(".") || token.contains("．") || token.hasPrefix("-") || token.hasPrefix("−") || token.hasPrefix("－") {
            return nil
        }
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
    static func runtimeStatus(_ state: VisionRuntimeState) -> String {
        switch state {
        case .off: return "视觉感知现在是关闭的"
        case .starting: return "摄像头正在启动"
        case .active: return "摄像头正在检测"
        case .calibrating: return "正在进行坐姿校准"
        case .paused: return "检测已暂停"
        case .occluded: return "镜头已遮挡，检测已暂停"
        case .permissionDenied: return "没有摄像头权限"
        case .deviceMissing: return "摄像头未连接或没有画面"
        case .error: return "摄像头暂不可用"
        }
    }

    static func confirmation(for action: VisionOfflineAction, engine: VisionEngine) -> String {
        switch action {
        case .setMode(.off):
            return "已关闭视觉感知。"
        case .setMode(.computer):
            return "已选择电脑模式，\(runtimeStatus(engine.runtimeState))。"
        case .setMode(.homework):
            return "已选择写作业模式，\(runtimeStatus(engine.runtimeState))。"
        case .pause(let minutes):
            return "已暂停检测\(minutes)分钟。"
        case .resume:
            return "已恢复坐姿检测。"
        case .startBreak:
            return "抬头或起身后开始休息计时。"
        case .calibrate(let target):
            if engine.settings.reminderLevels != nil {
                return (target ?? engine.activeMode) == .homework
                    ? "按平时写字的姿势坐好，保持三秒。"
                    : "按平时看屏幕的姿势坐好，保持三秒。"
            }
            return "请按标准姿势坐好，保持 3 秒。"
        case .queryStatus:
            return engine.statusSpeech()
        case .setGestures(let enabled):
            return enabled ? "已打开手势控制。" : "已关闭手势控制。"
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
    var analysisFailed: Bool
    var hand: VisionHandSample? = nil
    /// False when this frame skipped body pose so a fast hand sample cannot clear a posture issue.
    var bodyPoseEvaluated: Bool = true
    var missingKeypoints: [String] = []
    var regions: [VisionPersonRegion] = []
    var otherPostures: [VisionPostureFrameSample] = []
    var partialPoses: [VisionPartialPose] = []
    var cameraRotate180: Bool? = nil

    var postures: [VisionPostureFrameSample] {
        (posture.map { [$0] } ?? []) + otherPostures
    }

    init(
        at: Date,
        lumaMean: Double,
        lumaStdDev: Double,
        personDetected: Bool,
        posture: VisionPostureFrameSample?,
        analysisFailed: Bool = false,
        hand: VisionHandSample? = nil,
        bodyPoseEvaluated: Bool = true,
        missingKeypoints: [String] = [],
        regions: [VisionPersonRegion] = [],
        otherPostures: [VisionPostureFrameSample] = [],
        partialPoses: [VisionPartialPose] = [],
        cameraRotate180: Bool? = nil
    ) {
        self.at = at
        self.lumaMean = lumaMean
        self.lumaStdDev = lumaStdDev
        self.personDetected = personDetected
        self.posture = posture
        self.analysisFailed = analysisFailed
        self.hand = hand
        self.bodyPoseEvaluated = bodyPoseEvaluated
        self.missingKeypoints = missingKeypoints
        self.regions = regions
        self.otherPostures = otherPostures
        self.partialPoses = partialPoses
        self.cameraRotate180 = cameraRotate180
    }
}

enum VisionStatDelta {
    static func clamp(present: Int, good: Int) -> (present: Int, good: Int) {
        let presentDelta = max(0, present)
        return (presentDelta, min(max(0, good), presentDelta))
    }
}

enum VisionFrameAnalysis {
    static func failed(at date: Date) -> VisionFrameObservation {
        VisionFrameObservation(
            at: date,
            lumaMean: 0,
            lumaStdDev: 0,
            personDetected: false,
            posture: nil,
            analysisFailed: true
        )
    }
}

struct VisionEngineEffect: Equatable, Sendable {
    var voicePrompt: String?
    var changed: Bool
    var gesture: VisionGestureEvent? = nil
    var gestureSideEffect: VisionGestureSideEffect? = nil
    var speechKind: PadSpeechKind = .voicePrompt

    static let none = VisionEngineEffect(voicePrompt: nil, changed: false)
}

struct VisionEngine: Equatable, Sendable {
    private(set) var mode: VisionMode = .off
    private(set) var runtimeState: VisionRuntimeState = .off
    private var localPermission: VisionPermissionState = .notDetermined
    private var localDeviceName: String?
    private(set) var presence: VisionPresenceState = .unknown
    private(set) var postureState: VisionPostureState = .unknown
    private(set) var activeIssue: PostureIssueKind?
    private(set) var liveMetrics: VisionLiveMetrics?
    private(set) var previewActiveUntil: Date?
    private(set) var settings = VisionSettings.defaults
    private(set) var calibrations = VisionCalibrationStore()
    private(set) var padCalibrations = VisionCalibrationStore()
    private(set) var padLease: PadLeaseSnapshot?
    private(set) var pauseUntil: String?
    private(set) var calibration: VisionCalibrationProgress?
    private(set) var activeAlert: VisionAlertBanner?
    private(set) var reason: String?
    private(set) var seatedSeconds = 0
    private(set) var awaySeconds = 0
    private(set) var goodPostureSeconds = 0
    fileprivate(set) var todayStats = VisionDailyStatStore()

    private var occlusion = VisionOcclusionTracker()
    private var presenceDebouncer = VisionPresenceDebouncer()
    private var escalator = VisionAlertEscalator()
    private var reminders = VisionReminderCoordinator()
    private var calibrationSession: VisionCalibrationSession?
    private var pauseDeadline: Date?
    private var lastClock: Date?
    private var lastValidFrameAt: Date?
    private var awaitingFrameSince: Date?
    private var timingFrozen = false
    private var stashedReports: [VisionMode: VisionStateReportRequest] = [:]
    private var presentAccumulated: TimeInterval = 0
    private var awayAccumulated: TimeInterval = 0
    private var goodAccumulated: TimeInterval = 0
    /// Monotonic seated time. An away-reset clears `seatedSeconds` only.
    private(set) var cumulativePresentSeconds: TimeInterval = 0
    /// Monotonic good-posture time. An away-reset never clears this.
    private(set) var cumulativeGoodPostureSeconds: TimeInterval = 0
    private var reportedPresent = 0
    private var reportedGood = 0
    private var pendingAlert: VisionAlertEmission?
    private var pendingAlertTriggeredAt: String?
    private var pendingCompleted: VisionCalibrationBaseline?
    private(set) var captureEpoch = max(1, Int(Date().timeIntervalSince1970 * 1_000_000))
    private var reportSeq = 0
    private var pendingReportId: String?
    private var pendingReportFingerprint: String?
    private var acknowledgedReportIds: [String] = []
    private var inflightReport: VisionStateReportRequest?
    private var boundCalibrationId: String?
    private var boundRecordingId: String?
    private var sedentaryStage = SedentaryStage.idle
    private var sedentaryVisualAt: Date?
    private var sedentaryCooldownUntil: Date?
    private(set) var customSigns: [VisionCustomSignPhrase] = []
    private(set) var signRecording: VisionSignRecordingProgress?
    private(set) var lastGesture: VisionGestureEvent?
    private var signSession: VisionSignRecordingSession?
    private var gestureTracker = VisionGestureTracker()
    private var pendingGesture: VisionGestureEventReport?
    private var pendingCompletedSign: VisionCustomSignCreateRequest?
    private var lastPostureEval: Date?

    private enum SedentaryStage: Equatable, Sendable {
        case idle
        case visual
        case cooling
    }

    init(settings: VisionSettings = .defaults) {
        self.settings = settings
    }

    var usesReminderLevels: Bool { settings.reminderLevels != nil }

    var activeSensorSource: VisionSensorSource { settings.activeSensorSource ?? .local }
    var activePadLeaseId: String? {
        guard activeSensorSource == .pad, padLease?.status == .active else { return nil }
        return padLease?.leaseId
    }
    var permission: VisionPermissionState {
        activeSensorSource == .pad ? (activePadLeaseId == nil ? .unavailable : .granted) : localPermission
    }
    var deviceName: String? {
        activeSensorSource == .pad ? padLease?.deviceLabel : localDeviceName
    }
    private var activeCalibrations: VisionCalibrationStore {
        activeSensorSource == .pad ? padCalibrations : calibrations
    }

    private var seatState: VisionSeatState? {
        guard usesReminderLevels else { return nil }
        return runtimeState == .active ? reminders.seat.state : .unknown
    }

    private var studyProgress: VisionStudyProgress? {
        guard usesReminderLevels, mode == .homework else { return nil }
        var value = reminders.study.snapshot(at: reminders.now)
        if runtimeState != .active { value.phase = value.remainingSeconds == nil ? .unknown : .restPaused }
        return value
    }

    private func reminderLevel(for mode: VisionActiveMode) -> VisionReminderLevel {
        settings.reminderLevels?[mode] ?? .relaxed
    }

    func nextReminder(at now: TimeInterval) -> VisionReminderIntent? {
        guard usesReminderLevels, !timingFrozen, let activeMode, runtimeState == .active else { return nil }
        return reminders.next(mode: activeMode, level: reminderLevel(for: activeMode), seatedSeconds: seatedSeconds,
                              sedentaryMinutes: config(for: activeMode).sedentaryMinutes, at: now)
    }

    mutating func reserveReminder(_ intent: VisionReminderIntent) -> UUID {
        reminders.reserve(intent)
    }

    mutating func cancelReminderReservation(_ token: UUID) {
        reminders.cancelReservation(token)
    }

    mutating func reminderStarted(_ intent: VisionReminderIntent, at now: Date) {
        let kind: String
        let issue: PostureIssueKind?
        switch intent.kind {
        case .away: (kind, issue) = ("away", nil)
        case .study: (kind, issue) = ("study_break", nil)
        case .posture(let value): (kind, issue) = ("posture", value)
        case .sedentary: (kind, issue) = ("sedentary", nil)
        }
        if issue != nil { postureState = .alert }
        record(VisionAlertEmission(kind: kind, issue: issue, severity: .voice, message: intent.message), at: now)
    }

    mutating func reminderFinished(_ token: UUID, played: Bool, at now: TimeInterval) {
        reminders.didFinish(token, played: played, at: now)
    }

    mutating func startStudyBreak() -> String {
        guard mode == .homework, usesReminderLevels else { return "请先打开写作业模式。" }
        reminders.startBreak()
        return "好，抬头或起身后开始休息计时。"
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
            gesturesEnabled: settings.gesturesEnabled,
            signRecording: signSession != nil
        )
    }

    var shouldRunHandPose: Bool {
        VisionFramePlan.shouldRunHandPose(
            runtimeState: runtimeState,
            presence: presence,
            gesturesEnabled: settings.gesturesEnabled,
            signRecording: signSession != nil
        )
    }

    var isPreviewActive: Bool {
        previewActiveUntil != nil
    }

    var capturePlan: VisionCapturePlan {
        VisionCapturePlan.resolve(mode: mode, runtimeState: runtimeState, previewActive: isPreviewActive,
                                  activeSensorSource: activeSensorSource)
    }

    var mutesWorkVoice: Bool {
        mode == .homework && settings.muteWorkVoiceInHomework
    }

    var isPaused: Bool { runtimeState == .paused }

    mutating func setMode(_ next: VisionMode, at now: Date) -> String {
        guard next != mode || (next == .off && runtimeState != .off) else {
            return VisionSpeech.confirmation(for: .setMode(next), engine: self)
        }
        stashLiveBatch()
        reminders = VisionReminderCoordinator()
        pendingAlert = nil
        pendingCompleted = nil
        pendingGesture = nil
        pendingCompletedSign = nil
        boundCalibrationId = nil
        boundRecordingId = nil
        mode = next
        clearTransientTracking(resetPresence: true)
        bumpCaptureEpoch()
        lastClock = now
        lastValidFrameAt = nil
        timingFrozen = false
        awaitingFrameSince = next == .off ? nil : now
        if next == .off {
            runtimeState = .off
            presence = .unknown
            postureState = .unknown
            reason = nil
        } else {
            applyPermissionGate()
        }
        return VisionSpeech.confirmation(for: .setMode(next), engine: self)
    }

    mutating func pause(minutes: Int, at now: Date, preserveQuietFingerLatch: Bool = false) -> String {
        guard mode != .off else { return "视觉感知现在是关闭的。" }
        let clamped = min(60, max(1, minutes))
        let deadline = now.addingTimeInterval(Double(clamped) * 60)
        return pause(
            until: deadline,
            raw: VisionTime.string(from: deadline),
            at: now,
            minutes: clamped,
            preserveQuietFingerLatch: preserveQuietFingerLatch
        )
    }

    mutating func pause(until deadline: Date, raw: String, at now: Date) -> String {
        let minutes = max(1, min(60, Int((max(0, deadline.timeIntervalSince(now)) / 60).rounded(.up))))
        return pause(until: deadline, raw: raw, at: now, minutes: minutes, preserveQuietFingerLatch: false)
    }

    mutating func resume(at now: Date) -> String {
        guard mode != .off else { return "视觉感知现在是关闭的。" }
        let leavingPause = runtimeState == .paused || pauseDeadline != nil
        pauseDeadline = nil
        pauseUntil = nil
        lastClock = now
        timingFrozen = false
        switch permission {
        case .denied, .restricted, .unavailable:
            applyPermissionGate()
        case .granted, .notDetermined:
            if activeSensorSource == .pad {
                applyPermissionGate()
            } else {
                runtimeState = .active
                reason = nil
                if lastValidFrameAt == nil { awaitingFrameSince = now }
            }
        }
        if leavingPause { bumpCaptureEpoch() }
        return VisionSpeech.confirmation(for: .resume, engine: self)
    }

    mutating func beginCalibration(target: VisionActiveMode?, deviceName explicitDevice: String? = nil,
                                   calibrationId: String? = nil, waitForCamera: Bool = false,
                                   holdSamplingUntil: Date? = nil, at now: Date) -> String {
        guard let resolved = target ?? activeMode else {
            return "请先打开电脑模式或写作业模式。"
        }
        guard activeSensorSource == .local || activePadLeaseId != nil else { return "" }
        if let existing = calibrationSession,
           existing.mode == resolved,
           existing.calibrationId == calibrationId,
           abs(existing.startedAt.timeIntervalSince(now)) < 0.001 {
            calibration = existing.progress(at: now)
            runtimeState = .calibrating
            timingFrozen = activeSensorSource == .pad
            lastClock = now
            return VisionSpeech.confirmation(for: .calibrate(resolved), engine: self)
        }
        let cameraNeedsFrames = (waitForCamera || activeSensorSource == .pad)
            && (mode == .off || lastValidFrameAt.map { now.timeIntervalSince($0) > 2 } ?? true)
        if mode == .off || activeMode != resolved {
            reminders = VisionReminderCoordinator()
            if mode != .off && activeMode != resolved {
                preserveUnackedEvents()
                pendingAlert = nil
                pendingCompleted = nil
                pendingGesture = nil
                pendingCompletedSign = nil
            }
            mode = resolved == .computer ? .computer : .homework
        }
        pauseDeadline = nil
        pauseUntil = nil
        clearTransientTracking(resetPresence: false)
        let session = VisionCalibrationSession(
            mode: resolved,
            startedAt: now,
            deviceName: explicitDevice ?? deviceName,
            calibrationId: calibrationId,
            requiresSeat: usesReminderLevels,
            waitingForFirstFrame: cameraNeedsFrames,
            samplingHoldUntil: holdSamplingUntil
        )
        calibrationSession = session
        reminders.freeze()
        calibration = session.progress(at: now)
        pendingCompleted = nil
        boundCalibrationId = calibrationId
        runtimeState = .calibrating
        reason = nil
        lastClock = now
        timingFrozen = activeSensorSource == .pad
        if timingFrozen { presence = .unknown }
        awaitingFrameSince = now
        bumpCaptureEpoch()
        return VisionSpeech.confirmation(for: .calibrate(resolved), engine: self)
    }

    @discardableResult
    mutating func releaseCalibrationHold(at now: Date) -> Bool {
        guard var session = calibrationSession else { return false }
        guard session.releaseSamplingHold(at: now) else { return false }
        calibrationSession = session
        calibration = session.progress(at: now)
        return true
    }

    mutating func apply(_ command: VisionCommandEvent, holdSamplingUntil: Date? = nil, at now: Date) -> String {
        switch command.action {
        case .setMode:
            guard let requested = command.mode else { return "" }
            return setMode(requested, at: now)
        case .calibrate:
            let issued = VisionTime.date(from: command.issuedAt) ?? now
            let started = command.calibrationId == nil ? issued : max(issued, now)
            return beginCalibration(target: command.targetMode, calibrationId: command.calibrationId,
                                    waitForCamera: command.calibrationId != nil,
                                    holdSamplingUntil: holdSamplingUntil, at: started)
        case .pause:
            let minutes = min(60, max(1, command.pauseMinutes ?? 10))
            if let issued = VisionTime.date(from: command.issuedAt) {
                let deadline = issued.addingTimeInterval(Double(minutes) * 60)
                return pause(until: deadline, raw: VisionTime.string(from: deadline), at: now, minutes: minutes)
            }
            return pause(minutes: minutes, at: now)
        case .resume:
            return resume(at: now)
        case .updateSettings:
            if let settings = command.settings { replaceSettings(settings, at: now) }
            if let incoming = command.customSigns { replaceCustomSigns(incoming) }
            if let incoming = command.calibrations { replaceCalibrations(incoming) }
            if let incoming = command.padCalibrations { replaceCalibrations(incoming, source: .pad) }
            return ""
        case .recordSign:
            guard let request = command.signRecord else { return "" }
            let started = VisionTime.date(from: command.issuedAt) ?? now
            beginSignRecording(request, recordingId: command.id, at: started)
            return ""
        case .startPreview:
            let seconds = min(300, max(15, command.previewSeconds ?? 120))
            let started = VisionTime.date(from: command.issuedAt) ?? now
            previewActiveUntil = started.addingTimeInterval(Double(seconds))
            return ""
        case .stopPreview:
            previewActiveUntil = nil
            return ""
        case .startBreak:
            return startStudyBreak()
        case .testVoice:
            return "坐姿语音提醒测试正常，如果姿势偏移，我会这样提醒你。"
        }
    }

    mutating func syncPreviewDeadline(_ raw: String?, at now: Date) -> Bool {
        let nextDeadline: Date? = {
            guard let raw, let date = VisionTime.date(from: raw), date > now else { return nil }
            return date
        }()
        if previewActiveUntil == nextDeadline { return false }
        previewActiveUntil = nextDeadline
        return true
    }

    mutating func stopPreview() {
        previewActiveUntil = nil
    }

    mutating func setGesturesEnabled(_ enabled: Bool) -> (speech: String, changed: Bool) {
        guard settings.gesturesEnabled != enabled else {
            return (enabled ? "手势控制已经开着。" : "手势控制已经关着。", false)
        }
        settings.gesturesEnabled = enabled
        if !enabled { gestureTracker.reset() }
        return (enabled ? "已打开手势控制。" : "已关闭手势控制。", true)
    }

    mutating func replaceCustomSigns(_ signs: [VisionCustomSignPhrase]) {
        customSigns = Array(signs.prefix(VisionCustomSignLimits.maxSigns))
    }

    mutating func replaceSettings(_ next: VisionSettings, at now: Date = Date()) {
        let previousSource = activeSensorSource
        let wasEnabled = settings.gesturesEnabled
        let localRotationChanged = settings.cameraRotate180 != next.cameraRotate180
        let padRotationChanged = (settings.padCameraRotate180 ?? false) != (next.padCameraRotate180 ?? false)
        if let activeMode, settings.reminderLevels?[activeMode] != next.reminderLevels?[activeMode]
            || settings.forwardDirections?[activeMode] != next.forwardDirections?[activeMode] {
            reminders.resetPostureTracking()
            activeIssue = nil
            liveMetrics = nil
            if activeAlert?.kind == "posture" { activeAlert = nil }
        }
        settings = next
        if wasEnabled && !next.gesturesEnabled { gestureTracker.reset() }
        if localRotationChanged { calibrations = VisionCalibrationStore() }
        if padRotationChanged { padCalibrations = VisionCalibrationStore() }
        if previousSource != activeSensorSource {
            padLease = nil
            resetSensorObservation(at: now)
        } else if activeSensorSource == .pad && padRotationChanged {
            resetSensorObservation(at: now)
        } else if activeSensorSource == .local && localRotationChanged {
            pendingCompleted = nil
            boundCalibrationId = nil
            reminders.freeze()
            bumpCaptureEpoch()
            escalator.reset()
            gestureTracker.reset()
            calibrationSession = nil
            calibration = nil
            liveMetrics = nil
            activeIssue = nil
            postureState = .unknown
            if runtimeState == .calibrating {
                runtimeState = .active
            }
        }
    }

    mutating func replaceCalibrations(_ store: VisionCalibrationStore, source: VisionSensorSource = .local) {
        var currentStore = source == .pad ? padCalibrations : calibrations
        for mode in [VisionActiveMode.computer, .homework] {
            guard let incoming = store[mode], incoming.source == nil || incoming.source == source else { continue }
            if let current = currentStore[mode], let currentAt = VisionTime.date(from: current.calibratedAt),
               let incomingAt = VisionTime.date(from: incoming.calibratedAt), incomingAt < currentAt { continue }
            if currentStore[mode] != incoming, activeMode == mode, activeSensorSource == source { reminders.freeze() }
            currentStore[mode] = incoming
        }
        if source == .pad { padCalibrations = currentStore } else { calibrations = currentStore }
    }

    mutating func notePadLease(_ lease: PadLeaseSnapshot?, at now: Date) {
        let previousId = activePadLeaseId
        padLease = lease
        guard activeSensorSource == .pad, activePadLeaseId != previousId else { return }
        resetSensorObservation(at: now)
    }

    mutating func notePadSuspended(at now: Date) {
        guard activeSensorSource == .pad else { return }
        resetSensorObservation(at: now)
        if mode != .off, runtimeState != .paused {
            reason = "pad_suspended"
        }
        awaitingFrameSince = nil
    }

    private mutating func resetSensorObservation(at now: Date) {
        let oldBatch = inflightReport
        cancelCalibrationSampling()
        pendingCompleted = nil
        boundCalibrationId = nil
        cancelSignRecording()
        bumpCaptureEpoch()
        freezeTiming(at: now)
        lastValidFrameAt = nil
        awaitingFrameSince = nil
        presenceDebouncer.reset()
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        activeAlert = nil
        liveMetrics = nil
        lastGesture = nil
        pendingAlert = nil
        lastPostureEval = nil
        escalator.reset()
        occlusion = VisionOcclusionTracker()
        if sedentaryStage == .visual {
            sedentaryStage = .idle
            sedentaryVisualAt = nil
        }
        if mode != .off, runtimeState != .paused { applyPermissionGate() }
        for mode in Array(stashedReports.keys) {
            stashedReports[mode]?.completedCalibration = nil
            stashedReports[mode]?.alertEvent = nil
            if stashedReports[mode]?.hasUnsentContent == false { stashedReports[mode] = nil }
        }
        if let oldBatch, let presentDelta = oldBatch.deltaPresentSec, presentDelta > 0 {
            // Preserve the timing receipt across a change of lease or source. A lost reply
            // may have followed a successful commit, so retrying under a new ID could double-count.
            var batch = makeReport(presentDelta: presentDelta, goodDelta: oldBatch.deltaGoodPostureSec ?? 0,
                                   calibration: nil, alert: nil, gesture: nil, completedSign: nil, signRecording: nil)
            batch.reportId = oldBatch.reportId
            batch.reportSeq = 1
            batch.captureEpoch = captureEpoch
            reportSeq = 1
            pendingReportId = batch.reportId
            pendingReportFingerprint = reportFingerprint(batch)
            inflightReport = batch
        }
    }

    mutating func notePermission(_ next: VisionPermissionState) {
        localPermission = next
        guard activeSensorSource == .local, mode != .off else { return }
        switch next {
        case .denied, .restricted:
            runtimeState = .permissionDenied
            reason = "没有摄像头权限"
            presence = .unknown
            calibrationSession = nil
            calibration = nil
            cancelSignRecording()
            freezeTiming(at: lastClock ?? Date())
        case .unavailable:
            runtimeState = .error
            reason = "摄像头不可用"
            presence = .unknown
            cancelSignRecording()
            freezeTiming(at: lastClock ?? Date())
        case .granted, .notDetermined:
            if runtimeState == .permissionDenied || runtimeState == .error {
                runtimeState = .starting
                reason = nil
                timingFrozen = false
                awaitingFrameSince = lastClock
            }
        }
    }

    mutating func noteDevice(name: String?) {
        let cleaned = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        localDeviceName = (cleaned?.isEmpty == false) ? cleaned : nil
        guard mode != .off else { return }
        if runtimeState == .deviceMissing {
            runtimeState = .starting
            reason = nil
            timingFrozen = false
            awaitingFrameSince = lastClock
        }
    }

    mutating func noteDeviceMissing() {
        noteDeviceDisconnected(at: lastClock ?? Date())
    }

    mutating func noteDeviceDisconnected(at now: Date) {
        guard mode != .off else { return }
        localDeviceName = nil
        runtimeState = .deviceMissing
        reason = "未找到摄像头"
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        calibrationSession = nil
        calibration = nil
        escalator.reset()
        presenceDebouncer.reset()
        cancelSignRecording()
        freezeTiming(at: now)
    }

    mutating func noteCaptureFailed(_ message: String) {
        guard mode != .off else { return }
        cancelCalibrationSampling()
        runtimeState = .error
        reason = message.isEmpty ? "摄像头打开失败" : message
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        escalator.reset()
        cancelSignRecording()
        freezeTiming(at: lastClock ?? Date())
    }

    mutating func noteCaptureRunning() {
        noteCaptureRunning(true)
    }

    mutating func noteCaptureRunning(_ running: Bool) {
        if running {
            guard mode != .off else { return }
            switch permission {
            case .denied, .restricted:
                runtimeState = .permissionDenied
                reason = "没有摄像头权限"
                presence = .unknown
                return
            case .unavailable:
                runtimeState = .error
                reason = "摄像头不可用"
                presence = .unknown
                return
            case .granted, .notDetermined:
                break
            }
            if runtimeState == .starting || runtimeState == .error || runtimeState == .deviceMissing {
                runtimeState = calibrationSession == nil ? .active : .calibrating
                reason = nil
                timingFrozen = false
                if lastValidFrameAt == nil { awaitingFrameSince = lastClock }
            }
        } else {
            noteCaptureStopped(at: lastClock ?? Date())
        }
    }

    mutating func noteCaptureStopped(at now: Date) {
        guard mode != .off else { return }
        cancelCalibrationSampling()
        freezeTiming(at: now)
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        escalator.reset()
        cancelSignRecording()
        if runtimeState == .deviceMissing || runtimeState == .permissionDenied || runtimeState == .off {
            return
        }
        runtimeState = .error
        reason = "摄像头已停止"
    }

    mutating func noteSessionInterrupted(at now: Date) {
        guard mode != .off else { return }
        cancelCalibrationSampling()
        runtimeState = .error
        reason = "摄像头被中断"
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        escalator.reset()
        presenceDebouncer.reset()
        cancelSignRecording()
        freezeTiming(at: now)
    }

    private mutating func cancelCalibrationSampling() {
        guard calibrationSession != nil else { return }
        calibrationSession = nil
        calibration = nil
        boundCalibrationId = nil
    }

    mutating func noteSessionInterruptionEnded(at now: Date) {
        guard mode != .off else { return }
        timingFrozen = false
        lastClock = now
        lastValidFrameAt = nil
        awaitingFrameSince = now
        switch permission {
        case .denied, .restricted:
            runtimeState = .permissionDenied
            reason = "没有摄像头权限"
            presence = .unknown
        case .unavailable:
            runtimeState = .error
            reason = "摄像头不可用"
            presence = .unknown
        case .granted, .notDetermined:
            runtimeState = .starting
            reason = nil
            presence = .unknown
        }
    }

    mutating func forgetClockGap(at now: Date) {
        lastClock = now
        if usesReminderLevels {
            reminders.freeze()
            presence = .unknown
            activeIssue = nil
            activeAlert = nil
            liveMetrics = nil
            postureState = .unknown
        }
    }

    mutating func ingest(_ frame: VisionFrameObservation, monotonicAt: TimeInterval? = nil) -> VisionEngineEffect {
        guard mode != .off, runtimeState != .paused, runtimeState != .permissionDenied else {
            return .none
        }
        guard activeSensorSource == .local || activePadLeaseId != nil else { return .none }
        if frame.analysisFailed {
            return observeUncertainFrame(at: frame.at, monotonicAt: monotonicAt)
        }
        let padResumed = activeSensorSource == .pad && (runtimeState == .starting || timingFrozen)
        if padResumed {
            lastClock = frame.at
            timingFrozen = false
            if runtimeState == .starting { runtimeState = .active }
            reason = nil
        }
        let recovered = recoverIfFrameReturned(at: frame.at)
        guard runtimeState != .deviceMissing, runtimeState != .error else {
            return recovered
        }
        lastValidFrameAt = frame.at
        let wasOccluded = occlusion.occluded
        let dark = VisionOcclusionTracker.isDark(mean: frame.lumaMean, stdDev: frame.lumaStdDev)
        let nowOccluded = occlusion.observe(mean: frame.lumaMean, stdDev: frame.lumaStdDev)
        if dark {
            gestureTracker.noteRelease(at: frame.at)
            if nowOccluded {
                reminders.freeze()
                if usesReminderLevels { presence = .unknown }
                if calibrationSession != nil {
                    calibrationSession = nil
                    calibration = nil
                }
                cancelSignRecording()
                runtimeState = .occluded
                activeIssue = nil
                postureState = .unknown
                if activeAlert?.kind == "posture" { activeAlert = nil }
                escalator.reset()
                reason = "镜头已遮挡"
                return VisionEngineEffect(voicePrompt: nil, changed: !wasOccluded)
            }
            return usesReminderLevels ? observeUncertainFrame(at: frame.at, monotonicAt: monotonicAt) : .none
        }
        if wasOccluded || runtimeState == .occluded {
            runtimeState = calibrationSession == nil ? .active : .calibrating
            if reason == "镜头已遮挡" { reason = nil }
        }

        let previousSeat = seatState
        let previousStudy = studyProgress
        if usesReminderLevels {
            if calibrationSession == nil, frame.bodyPoseEvaluated, let activeMode {
                if runtimeState == .starting { runtimeState = .active }
                reminders.observe(frame: frame, mode: activeMode, baseline: activeCalibrations[activeMode],
                                  level: reminderLevel(for: activeMode), direction: settings.forwardDirections?[activeMode],
                                  at: monotonicAt ?? frame.at.timeIntervalSinceReferenceDate)
                presence = reminders.seat.state.presence
            }
        } else {
            presence = presenceDebouncer.observe(person: frame.personDetected, at: frame.at)
        }
        let reminderChange = VisionEngineEffect(
            voicePrompt: nil, changed: padResumed || previousSeat != seatState || previousStudy != studyProgress
        )
        let clockEffect = advanceClock(to: frame.at)
        let recordingEffect = advanceSignRecording(hand: frame.hand, at: frame.at)
        if let session = calibrationSession {
            return merge(recovered, clockEffect, recordingEffect, ingestCalibration(frame, session: session, clockChanged: false))
        }
        let postureEffect = evaluatePostureIfDue(frame)
        let sedentaryEffect = evaluateSedentary(at: frame.at)
        let gestureEffect = evaluateGestures(frame)
        let suppressAlertVoice = gestureEffect.gesture?.kind == .okSign || gestureEffect.gesture?.kind == .openPalm
        let finalPosture = suppressAlertVoice
            ? VisionEngineEffect(voicePrompt: nil, changed: postureEffect.changed)
            : postureEffect
        let finalSedentary = suppressAlertVoice
            ? VisionEngineEffect(voicePrompt: nil, changed: sedentaryEffect.changed)
            : sedentaryEffect
        return merge(recovered, reminderChange, clockEffect, finalPosture, finalSedentary, recordingEffect, gestureEffect)
    }

    mutating func tick(at now: Date) -> VisionEngineEffect {
        if let stale = noteStaleIfNeeded(at: now) {
            return stale
        }
        let recordingEffect = advanceSignRecording(hand: nil, at: now)
        var changed = false
        var prompt: String?
        var promptKind: PadSpeechKind = .voicePrompt
        if let deadline = previewActiveUntil, now >= deadline {
            previewActiveUntil = nil
            changed = true
        }
        if runtimeState == .paused, let deadline = pauseDeadline, now >= deadline {
            _ = resume(at: now)
            changed = true
        }
        if let session = calibrationSession {
            let result = session.finalize(at: now)
            switch result {
            case .pending:
                calibration = session.progress(at: now)
            case .completed(var baseline):
                baseline.source = activeSensorSource
                pendingCompleted = baseline
                calibrationSession = nil
                calibration = nil
                pendingAlert = nil
                if runtimeState == .calibrating { runtimeState = .active }
                changed = true
            case .failed:
                calibrationSession = nil
                calibration = nil
                if runtimeState == .calibrating { runtimeState = .active }
                reason = "calibration_no_pose"
                prompt = "没有看清坐姿，请再校准一次。"
                promptKind = .calibration
                changed = true
            }
        }
        if mode != .off, runtimeState != .occluded {
            let clock = advanceClock(to: now)
            changed = changed || clock.changed
            if clock.voicePrompt != nil {
                prompt = clock.voicePrompt
                promptKind = clock.speechKind
            }
            let sedentary = evaluateSedentary(at: now)
            changed = changed || sedentary.changed
            if sedentary.voicePrompt != nil {
                prompt = sedentary.voicePrompt
                promptKind = sedentary.speechKind
            }
        }
        return merge(VisionEngineEffect(voicePrompt: prompt, changed: changed, speechKind: promptKind), recordingEffect)
    }

    mutating func peekReport() -> VisionStateReportRequest {
        if runtimeState == .occluded {
            var occludedReport = makeReport(
                presentDelta: 0,
                goodDelta: 0,
                calibration: nil,
                alert: nil,
                gesture: nil,
                completedSign: nil,
                signRecording: nil
            )
            reportSeq += 1
            occludedReport.reportId = UUID().uuidString
            occludedReport.reportSeq = reportSeq
            occludedReport.captureEpoch = captureEpoch
            occludedReport.calibrationId = boundCalibrationId
            return occludedReport
        }
        if var latched = inflightReport,
           latched.mode == mode,
           latched.captureEpoch == captureEpoch
        {
            if let latchedSeq = latched.reportSeq, reportSeq >= latchedSeq {
                reportSeq += 1
                latched.reportSeq = reportSeq
            }
            latched.permission = permission
            latched.deviceName = deviceName
            latched.presence = presence
            latched.seatState = seatState
            latched.study = studyProgress
            latched.seatedSeconds = min(86_400, seatedSeconds)
            latched.awaySeconds = min(86_400, awaySeconds)
            latched.postureState = postureState
            latched.activeIssue = activeIssue
            latched.liveMetrics = liveMetrics
            latched.calibration = calibration
            let holdsQuietFinger = latched.mode == .homework && latched.gestureEvent?.kind == .quietFinger
            if holdsQuietFinger {
                latched.runtimeState = .active
                latched.pauseUntil = nil
            } else {
                latched.runtimeState = runtimeState
                latched.pauseUntil = pauseUntil
                latched.recordingId = boundRecordingId
            }
            // A failure requires its own report identity after this batch is acknowledged.
            if reason != "calibration_no_pose" { latched.reason = reason }
            latched.signRecording = holdsQuietFinger ? latched.signRecording : signRecording
            inflightReport = latched
            return latched
        }
        let livePresent = max(0, floored(cumulativePresentSeconds) - reportedPresent)
        let liveGood = max(0, floored(cumulativeGoodPostureSeconds) - reportedGood)
        let stash = stashedReports[mode]
        let matchingScope = stash?.sensorSource == activeSensorSource && stash?.padLeaseId == activePadLeaseId
        let clamped = VisionStatDelta.clamp(
            present: (stash?.deltaPresentSec ?? 0) + livePresent,
            good: (stash?.deltaGoodPostureSec ?? 0) + liveGood
        )
        var report = makeReport(
            presentDelta: clamped.present,
            goodDelta: clamped.good,
            calibration: pendingCompleted ?? (matchingScope ? stash?.completedCalibration : nil),
            alert: pendingAlertPayload() ?? (matchingScope ? stash?.alertEvent : nil),
            gesture: pendingGesture,
            completedSign: pendingCompletedSign,
            signRecording: signRecording
        )
        assignReportIdentity(&report)
        if report.hasUnsentContent {
            inflightReport = report
        }
        return report
    }

    fileprivate mutating func prepareReportRetry(_ report: VisionStateReportRequest) {
        // A state-only report can use a fresh cursor if the server accepted it before the reply was lost.
        if !report.hasUnsentContent, report.reportId == pendingReportId { pendingReportId = nil }
    }

    func stashedReport(for mode: VisionMode) -> VisionStateReportRequest? {
        stashedReports[mode]
    }

    mutating func acknowledge(_ report: VisionStateReportRequest) {
        if let reportId = report.reportId {
            if acknowledgedReportIds.contains(reportId) { return }
            acknowledgedReportIds.append(reportId)
            if acknowledgedReportIds.count > 32 {
                acknowledgedReportIds.removeFirst(acknowledgedReportIds.count - 32)
            }
        }
        let sentPresent = max(0, report.deltaPresentSec ?? 0)
        let sentGood = min(max(0, report.deltaGoodPostureSec ?? 0), sentPresent)
        if report.mode == mode {
            acknowledgeCurrent(report, sentPresent: sentPresent, sentGood: sentGood)
        } else if stashedReports[report.mode] != nil {
            reduceStash(mode: report.mode, report: report, sentPresent: sentPresent, sentGood: sentGood)
        }
        if let reportId = report.reportId, reportId == inflightReport?.reportId {
            inflightReport = nil
        }
        if let reportId = report.reportId, reportId == pendingReportId {
            pendingReportId = nil
            pendingReportFingerprint = nil
        }
    }

    mutating func confirmCalibrationPersistence(_ report: VisionStateReportRequest, saved: VisionCalibrationStore?) -> String? {
        let source = report.sensorSource ?? .local
        guard let sent = report.completedCalibration, pendingCompleted == sent, report.mode == mode,
              source == activeSensorSource, report.padLeaseId == activePadLeaseId else { return nil }
        if let saved, saved[sent.mode]?.calibratedAt == sent.calibratedAt {
            replaceCalibrations(saved, source: source)
            return "坐姿校准完成。"
        }
        return "坐姿校准结果未保存，请再校准一次。"
    }

    /// Drops a payload the server permanently rejected (`400`/`409`/`422`).
    /// One-shot gestures and completed signs are discarded so the next report can
    /// carry posture, presence, and a later sign. Numeric deltas stay unacked.
    mutating func dropRejectedOneShot(_ report: VisionStateReportRequest) {
        if let rejected = report.completedCalibration, pendingCompleted == rejected {
            pendingCompleted = nil
            if calibrationSession == nil { boundCalibrationId = nil }
        }
        if let rejected = report.gestureEvent, pendingGesture == rejected {
            pendingGesture = nil
        }
        if report.completedCustomSign != nil, pendingCompletedSign == report.completedCustomSign {
            pendingCompletedSign = nil
            if signSession == nil { boundRecordingId = nil }
        }
        for key in Array(stashedReports.keys) {
            guard var stash = stashedReports[key] else { continue }
            if report.completedCalibration != nil, stash.completedCalibration == report.completedCalibration {
                stash.completedCalibration = nil
            }
            if report.gestureEvent != nil, stash.gestureEvent == report.gestureEvent {
                stash.gestureEvent = nil
            }
            if report.completedCustomSign != nil, stash.completedCustomSign == report.completedCustomSign {
                stash.completedCustomSign = nil
            }
            stashedReports[key] = stash.hasUnsentContent ? stash : nil
        }
        if inflightReport?.reportId == report.reportId
            || (report.gestureEvent != nil && inflightReport?.gestureEvent == report.gestureEvent)
            || (report.completedCustomSign != nil && inflightReport?.completedCustomSign == report.completedCustomSign) {
            inflightReport = nil
        }
        if pendingReportId == report.reportId {
            pendingReportId = nil
            pendingReportFingerprint = nil
        }
    }

    mutating func consumeReport() -> VisionStateReportRequest {
        let report = peekReport()
        acknowledge(report)
        return report
    }

    mutating func seedStatAccumulators(present: TimeInterval, good: TimeInterval, ackedPresent: Int, ackedGood: Int) {
        presentAccumulated = present
        goodAccumulated = good
        cumulativePresentSeconds = present
        cumulativeGoodPostureSeconds = good
        reportedPresent = ackedPresent
        reportedGood = ackedGood
        publishDurations()
    }

    private mutating func pause(
        until deadline: Date,
        raw: String,
        at now: Date,
        minutes: Int,
        preserveQuietFingerLatch: Bool = false
    ) -> String {
        if runtimeState == .paused, pauseUntil == raw, pauseDeadline == deadline {
            return VisionSpeech.confirmation(for: .pause(minutes: minutes), engine: self)
        }
        let alreadyPausedWithInflight = runtimeState == .paused && inflightReport != nil
        let quietLatch = preserveQuietFingerLatch ? homeworkQuietFingerLatch() : nil
        pauseDeadline = deadline
        pauseUntil = raw
        if calibrationSession != nil, pendingCompleted == nil { boundCalibrationId = nil }
        calibrationSession = nil
        calibration = nil
        pendingGesture = nil
        pendingCompletedSign = nil
        cancelSignRecording()
        runtimeState = .paused
        reminders.freeze()
        if alreadyPausedWithInflight && !preserveQuietFingerLatch {
            // Convert the quiet-finger latch to a paused report with the EXACT SAME reportId
            // (and a bumped reportSeq in the same epoch). If the server already committed this
            // reportId (genuine pause echo with lost HTTP reply), resending hits duplicate_report
            // with zero double-count; if an unrelated manual pause beat the quiet-finger report
            // to the server, resending commits the 3s presence delta once while staying paused;
            // if the original HTTP 200 returns normally, acknowledge() clears this same reportId.
            if var kept = inflightReport {
                kept.runtimeState = .paused
                kept.pauseUntil = raw
                kept.gestureEvent = nil
                kept.completedCustomSign = nil
                kept.recordingId = nil
                kept.signRecording = nil
                kept.captureEpoch = captureEpoch
                reportSeq = max(reportSeq, kept.reportSeq ?? 0) + 1
                kept.reportSeq = reportSeq
                inflightReport = kept
                pendingReportId = kept.reportId
                pendingReportFingerprint = reportFingerprint(kept)
            }
        } else if let quietLatch {
            // Keep the pre-pause captureEpoch so a concurrent manual pause on the server
            // classifies this report as stale_pause_report instead of letting it clear the pause.
            installHomeworkQuietFingerLatch(quietLatch)
        } else {
            bumpCaptureEpoch()
        }
        activeIssue = nil
        postureState = .unknown
        escalator.reset()
        reason = "暂停\(minutes)分钟"
        lastClock = now
        return VisionSpeech.confirmation(for: .pause(minutes: minutes), engine: self)
    }

    /// Builds the quiet-finger report before local pause changes runtime or epoch.
    private mutating func latchHomeworkQuietFingerBeforePause() {
        let gesture = pendingGesture
        if inflightReport == nil || inflightReport?.mode != mode || inflightReport?.captureEpoch != captureEpoch {
            _ = peekReport()
        }
        guard var latched = inflightReport else { return }
        latched.gestureEvent = gesture ?? latched.gestureEvent
        latched.completedCustomSign = nil
        latched.recordingId = nil
        latched.signRecording = nil
        latched.runtimeState = .active
        latched.pauseUntil = nil
        inflightReport = latched
    }

    /// The homework quiet-finger report must leave while runtime is still active.
    /// The server commits the gesture and the 5-minute pause together.
    private func homeworkQuietFingerLatch() -> VisionStateReportRequest? {
        guard var latched = inflightReport,
              latched.mode == .homework,
              latched.gestureEvent?.kind == .quietFinger else { return nil }
        latched.runtimeState = .active
        latched.pauseUntil = nil
        return latched
    }

    private mutating func installHomeworkQuietFingerLatch(_ report: VisionStateReportRequest) {
        var kept = report
        kept.captureEpoch = captureEpoch
        kept.runtimeState = .active
        kept.pauseUntil = nil
        reportSeq = max(reportSeq, 0) + 1
        kept.reportSeq = reportSeq
        kept.reportId = UUID().uuidString
        inflightReport = kept
        pendingReportId = kept.reportId
        pendingReportFingerprint = reportFingerprint(kept)
    }

    private mutating func applyPermissionGate() {
        if activeSensorSource == .pad {
            runtimeState = .starting
            presence = .unknown
            postureState = .unknown
            timingFrozen = true
            awaitingFrameSince = activePadLeaseId == nil ? nil : lastClock
            reason = activePadLeaseId == nil ? "pad_suspended" : nil
            return
        }
        switch permission {
        case .denied, .restricted:
            runtimeState = .permissionDenied
            reason = "没有摄像头权限"
            presence = .unknown
            postureState = .unknown
        case .unavailable:
            runtimeState = .error
            reason = "摄像头不可用"
            presence = .unknown
            postureState = .unknown
        case .granted, .notDetermined:
            runtimeState = .starting
            presence = .unknown
            postureState = .unknown
            reason = nil
        }
    }

    private mutating func freezeTiming(at now: Date) {
        reminders.freeze()
        timingFrozen = true
        lastClock = now
    }

    private mutating func observeUncertainFrame(at now: Date, monotonicAt: TimeInterval?) -> VisionEngineEffect {
        let wasStudy = studyProgress
        let wasPresence = presence
        let wasIssue = activeIssue
        if usesReminderLevels { reminders.observeUnknown(at: monotonicAt ?? now.timeIntervalSinceReferenceDate) }
        presence = usesReminderLevels ? reminders.seat.state.presence : .unknown
        activeIssue = nil
        postureState = .unknown
        if wasIssue == .postureObscured {
            liveMetrics = nil
            if activeAlert?.issue == .postureObscured { activeAlert = nil }
        }
        if let activeMode {
            _ = escalator.observe(issue: nil, at: now, config: config(for: activeMode), mode: activeMode)
        } else {
            escalator.reset()
        }
        return VisionEngineEffect(voicePrompt: nil, changed: wasPresence != presence || wasIssue != nil || wasStudy != studyProgress)
    }

    private mutating func recoverIfFrameReturned(at now: Date) -> VisionEngineEffect {
        let staleCamera = runtimeState == .deviceMissing && reason == "摄像头无画面"
        let interrupted = runtimeState == .error
            && (reason == "摄像头被中断" || reason == "摄像头已停止" || reason == "摄像头打开失败")
        guard staleCamera || interrupted else { return .none }
        timingFrozen = false
        lastClock = now
        lastValidFrameAt = now
        awaitingFrameSince = nil
        presenceDebouncer.reset()
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        escalator.reset()
        runtimeState = calibrationSession == nil ? .active : .calibrating
        reason = nil
        return VisionEngineEffect(voicePrompt: nil, changed: true)
    }

    private mutating func noteStaleIfNeeded(at now: Date) -> VisionEngineEffect? {
        guard mode != .off, let interval = samplingInterval else { return nil }
        if activeSensorSource == .pad {
            guard runtimeState != .paused, let anchor = lastValidFrameAt ?? awaitingFrameSince,
                  now.timeIntervalSince(anchor) >= VisionSampling.staleFloor else { return nil }
            notePadSuspended(at: now)
            return VisionEngineEffect(voicePrompt: nil, changed: true)
        }
        guard !timingFrozen else { return nil }
        let anchor = lastValidFrameAt ?? awaitingFrameSince
        guard let anchor else { return nil }
        guard now.timeIntervalSince(anchor) >= VisionSampling.staleAfter(interval) else { return nil }
        presenceDebouncer.reset()
        presence = .unknown
        postureState = .unknown
        activeIssue = nil
        escalator.reset()
        runtimeState = .deviceMissing
        reason = "摄像头无画面"
        cancelSignRecording()
        freezeTiming(at: now)
        return VisionEngineEffect(voicePrompt: nil, changed: true)
    }

    private func pendingAlertPayload() -> VisionAlertEventPayload? {
        pendingAlert.map {
            VisionAlertEventPayload(
                kind: $0.kind,
                issue: $0.issue,
                severity: $0.severity,
                message: $0.message,
                triggeredAt: pendingAlertTriggeredAt
            )
        }
    }

    private func makeReport(
        presentDelta: Int,
        goodDelta: Int,
        calibration completed: VisionCalibrationBaseline?,
        alert: VisionAlertEventPayload?,
        gesture: VisionGestureEventReport?,
        completedSign: VisionCustomSignCreateRequest?,
        signRecording recording: VisionSignRecordingProgress?
    ) -> VisionStateReportRequest {
        VisionStateReportRequest(
            recordingId: boundRecordingId,
            mode: mode,
            runtimeState: runtimeState,
            permission: permission,
            deviceName: deviceName,
            presence: presence,
            seatState: seatState,
            study: studyProgress,
            seatedSeconds: min(86_400, seatedSeconds),
            awaySeconds: min(86_400, awaySeconds),
            postureState: postureState,
            activeIssue: activeIssue,
            liveMetrics: runtimeState == .occluded ? nil : liveMetrics,
            calibration: calibration,
            completedCalibration: completed,
            sensorSource: activeSensorSource,
            padLeaseId: activePadLeaseId,
            alertEvent: alert,
            gestureEvent: gesture,
            signRecording: recording,
            completedCustomSign: completedSign,
            pauseUntil: pauseUntil,
            deltaPresentSec: presentDelta > 0 ? presentDelta : nil,
            deltaGoodPostureSec: goodDelta > 0 ? goodDelta : nil,
            reason: reason
        )
    }

    private mutating func stashLiveBatch() {
        var snapshot = peekReport()
        snapshot.gestureEvent = nil
        snapshot.completedCustomSign = nil
        guard snapshot.hasUnsentContent else { return }
        stashedReports[mode] = snapshot
    }

    private mutating func preserveUnackedEvents() {
        guard pendingCompleted != nil || pendingAlert != nil else { return }
        var stash = stashedReports[mode] ?? makeReport(
            presentDelta: 0,
            goodDelta: 0,
            calibration: nil,
            alert: nil,
            gesture: nil,
            completedSign: nil,
            signRecording: nil
        )
        if stash.completedCalibration == nil { stash.completedCalibration = pendingCompleted }
        if stash.alertEvent == nil { stash.alertEvent = pendingAlertPayload() }
        stash.gestureEvent = nil
        stash.completedCustomSign = nil
        guard stash.hasUnsentContent else { return }
        assignReportIdentity(&stash)
        stashedReports[mode] = stash
    }

    private mutating func acknowledgeCurrent(
        _ report: VisionStateReportRequest,
        sentPresent: Int,
        sentGood: Int
    ) {
        let stashPresent = stashedReports[mode]?.deltaPresentSec ?? 0
        let stashGood = stashedReports[mode]?.deltaGoodPostureSec ?? 0
        let fromStashPresent = min(stashPresent, sentPresent)
        let fromStashGood = min(stashGood, sentGood)
        reportedPresent += sentPresent - fromStashPresent
        reportedGood += sentGood - fromStashGood
        if stashedReports[mode] != nil {
            reduceStash(mode: mode, report: report, sentPresent: fromStashPresent, sentGood: fromStashGood)
        }
        if let sent = report.completedCalibration, pendingCompleted == sent {
            pendingCompleted = nil
            if calibrationSession == nil { boundCalibrationId = nil }
        }
        if report.reason == "calibration_no_pose", reason == report.reason,
           report.calibrationId == boundCalibrationId, report.captureEpoch == captureEpoch,
           calibrationSession == nil, pendingCompleted == nil {
            reason = nil
            boundCalibrationId = nil
        }
        if let sent = report.alertEvent, pendingAlertPayload() == sent {
            pendingAlert = nil
        }
        if let sent = report.gestureEvent, pendingGesture == sent {
            pendingGesture = nil
        }
        if let sent = report.completedCustomSign, pendingCompletedSign == sent {
            pendingCompletedSign = nil
            if signSession == nil { boundRecordingId = nil }
        }
    }

    private mutating func reduceStash(
        mode stashMode: VisionMode,
        report: VisionStateReportRequest,
        sentPresent: Int,
        sentGood: Int
    ) {
        guard var stash = stashedReports[stashMode] else { return }
        let remainPresent = max(0, (stash.deltaPresentSec ?? 0) - sentPresent)
        let remainGood = min(max(0, (stash.deltaGoodPostureSec ?? 0) - sentGood), remainPresent)
        stash.deltaPresentSec = remainPresent > 0 ? remainPresent : nil
        stash.deltaGoodPostureSec = remainGood > 0 ? remainGood : nil
        if report.completedCalibration != nil, stash.completedCalibration == report.completedCalibration {
            stash.completedCalibration = nil
        }
        if report.alertEvent != nil, stash.alertEvent == report.alertEvent {
            stash.alertEvent = nil
        }
        stash.gestureEvent = nil
        stash.completedCustomSign = nil
        stashedReports[stashMode] = stash.hasUnsentContent ? stash : nil
    }

    func statusSpeech() -> String {
        let captureStatus = VisionSpeech.runtimeStatus(runtimeState)
        switch mode {
        case .off:
            return "视觉感知现在是关闭的。"
        case .computer:
            return runtimeState == .active
                ? "现在是电脑模式，\(captureStatus)，\(presencePhrase())，已在座约\(max(seatedSeconds / 60, 0))分钟。"
                : "现在是电脑模式，\(captureStatus)。"
        case .homework:
            return runtimeState == .active
                ? "现在是写作业模式，\(captureStatus)，\(presencePhrase())，今天已学习约\(max(seatedSeconds / 60, 0))分钟。"
                : "现在是写作业模式，\(captureStatus)。"
        }
    }

    func snapshot(at now: Date) -> VisionSnapshot {
        VisionSnapshot(
            mode: mode,
            runtimeState: runtimeState,
            permission: permission,
            deviceName: deviceName,
            presence: presence,
            seatState: seatState,
            study: studyProgress,
            seatedSeconds: seatedSeconds,
            awaySeconds: awaySeconds,
            postureState: postureState,
            activeIssue: activeIssue,
            activeAlert: activeAlert,
            liveMetrics: liveMetrics,
            previewActiveUntil: previewActiveUntil.map(VisionTime.string(from:)),
            lastGesture: lastGesture,
            calibration: calibration,
            calibrations: calibrations,
            padCalibrations: padCalibrations,
            activeSensorSource: activeSensorSource,
            padLease: padLease,
            customSigns: customSigns,
            signRecording: signRecording,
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
        reminders.freeze()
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
        cancelSignRecording()
        liveMetrics = nil
        lastPostureEval = nil
        if resetPresence {
            presenceDebouncer.reset()
            presence = .unknown
            presentAccumulated = 0
            awayAccumulated = 0
            goodAccumulated = 0
            cumulativePresentSeconds = 0
            cumulativeGoodPostureSeconds = 0
            seatedSeconds = 0
            awaySeconds = 0
            goodPostureSeconds = 0
            reportedPresent = 0
            reportedGood = 0
        }
    }

    private mutating func bumpCaptureEpoch() {
        pendingGesture = nil
        pendingCompletedSign = nil
        if signSession == nil { boundRecordingId = nil }
        captureEpoch = max(captureEpoch + 1, Int(Date().timeIntervalSince1970 * 1_000_000))
        reportSeq = 0
        pendingReportId = nil
        pendingReportFingerprint = nil
        inflightReport = nil
    }

    private func floored(_ seconds: TimeInterval) -> Int {
        Int(seconds.rounded(.down))
    }

    private mutating func assignReportIdentity(_ report: inout VisionStateReportRequest) {
        report.calibrationId = boundCalibrationId
        report.recordingId = boundRecordingId
        let fingerprint = reportFingerprint(report)
        if pendingReportId == nil || pendingReportFingerprint != fingerprint {
            reportSeq += 1
            pendingReportId = UUID().uuidString
            pendingReportFingerprint = fingerprint
        }
        report.reportId = pendingReportId
        report.reportSeq = reportSeq
        report.captureEpoch = captureEpoch
    }

    /// Identity follows the unsent batch. Live fields such as remaining seconds can
    /// change between retries without minting a new id.
    private func reportFingerprint(_ report: VisionStateReportRequest) -> String {
        [
            report.mode.rawValue,
            String(report.deltaPresentSec ?? 0),
            String(report.deltaGoodPostureSec ?? 0),
            report.alertEvent?.kind ?? "",
            report.alertEvent?.issue?.rawValue ?? "",
            report.alertEvent?.severity.rawValue ?? "",
            report.alertEvent?.message ?? "",
            report.alertEvent?.triggeredAt ?? "",
            report.completedCalibration?.mode.rawValue ?? "",
            report.completedCalibration?.calibratedAt ?? "",
            report.gestureEvent?.id ?? "",
            report.completedCustomSign?.name ?? "",
            report.completedCustomSign?.phrase ?? "",
            report.completedCustomSign.map { Self.vectorChecksum($0.templateVector) } ?? "",
            report.recordingId ?? "",
            report.signRecording?.recordingId ?? "",
            report.signRecording?.startedAt ?? "",
            report.pauseUntil ?? "",
            report.calibration?.startedAt ?? "",
            report.calibrationId ?? "",
            report.reason == "calibration_no_pose" ? "calibration_no_pose" : "",
        ].joined(separator: "\u{1f}")
    }

    private static func vectorChecksum(_ vector: [Double]) -> String {
        var total = 0
        for value in vector where value.isFinite {
            total = total &+ Int((value * 1000).rounded())
        }
        return "\(vector.count):\(total)"
    }

    private mutating func ingestCalibration(
        _ frame: VisionFrameObservation,
        session: VisionCalibrationSession,
        clockChanged: Bool
    ) -> VisionEngineEffect {
        var session = session
        session.noteFrame(at: frame.at)
        if !session.isHoldingSampling(at: frame.at),
           frame.at >= session.startedAt, frame.personDetected, let posture = frame.posture {
            session.add(posture)
        }
        calibrationSession = session
        switch session.finalize(at: frame.at) {
        case .pending:
            calibration = session.progress(at: frame.at)
            return VisionEngineEffect(voicePrompt: nil, changed: clockChanged)
        case .completed(var baseline):
            baseline.source = activeSensorSource
            pendingCompleted = baseline
            calibrationSession = nil
            calibration = nil
            runtimeState = .active
            pendingAlert = nil
            return VisionEngineEffect(voicePrompt: nil, changed: true)
        case .failed:
            calibrationSession = nil
            calibration = nil
            runtimeState = .active
            reason = "calibration_no_pose"
            return VisionEngineEffect(voicePrompt: "没有看清坐姿，请再校准一次。", changed: true, speechKind: .calibration)
        }
    }

    private mutating func evaluatePosture(_ frame: VisionFrameObservation) -> VisionEngineEffect {
        guard runtimeState == .active || runtimeState == .starting, let activeMode else {
            return .none
        }
        let activeConfig = config(for: activeMode)
        let appliedLevel = usesReminderLevels ? reminderLevel(for: activeMode) : nil
        let posture = usesReminderLevels ? reminders.currentPosture : frame.posture
        let partial = usesReminderLevels ? reminders.currentPartialPose : nil
        let obscured = usesReminderLevels && reminders.issues.contains(.postureObscured)
        let wasObscured = activeIssue == .postureObscured
        guard obscured || (presence == .present && (posture != nil || partial != nil)) else {
            activeIssue = nil
            postureState = .unknown
            if usesReminderLevels, activeAlert?.kind == "posture" { activeAlert = nil }
            _ = escalator.observe(
                issue: nil,
                at: frame.at,
                config: activeConfig,
                mode: activeMode,
                isUnknown: presence == .present
            )
            let progress = escalator.telemetry(
                at: frame.at,
                config: activeConfig,
                hasSample: false,
                hasIssue: false
            )
            let missing = frame.missingKeypoints.isEmpty
                ? (frame.personDetected ? nil : ["person"])
                : frame.missingKeypoints
            liveMetrics = VisionLiveMetrics(
                confidence: 0,
                shoulderAngleDeg: 0,
                headTiltDeg: 0,
                headToShoulderRatio: 0,
                scaleMetric: 0,
                forwardLeanOffset: 0,
                hasHeadTilt: false,
                hasForwardLean: false,
                hasShoulderAngle: false,
                missingKeypoints: missing,
                issueDurationSec: progress.issueDurationSec,
                visualThresholdSec: progress.visualThresholdSec,
                voiceThresholdSec: progress.voiceThresholdSec,
                cooldownRemainingSec: progress.cooldownRemainingSec,
                stage: progress.stage,
                activeIssues: [],
                appliedReminderLevel: appliedLevel
            )
            return VisionEngineEffect(voicePrompt: nil, changed: wasObscured)
        }
        if runtimeState == .starting { runtimeState = .active }
        let baseline = activeCalibrations[activeMode] ?? VisionPostureDefaults.baseline(for: activeMode, deviceName: deviceName)
        let issues = usesReminderLevels ? reminders.issues : posture.map {
            VisionPostureEvaluator.issues(sample: $0, baseline: baseline, mode: activeMode)
        } ?? []
        activeIssue = issues.first
        if usesReminderLevels, let due = reminders.firstDueIssue(level: reminderLevel(for: activeMode), at: reminders.now) {
            activeIssue = due
        }
        if usesReminderLevels, let alert = activeAlert, alert.kind == "posture",
           alert.issue.map({ !issues.contains($0) }) ?? true { activeAlert = nil }
        if issues.isEmpty {
            postureState = partial == nil ? .good : .unknown
        } else if activeAlert?.kind == "posture" {
            postureState = .alert
        } else {
            postureState = .warning
        }
        let emission = usesReminderLevels ? nil : escalator.observe(
            issue: activeIssue,
            at: frame.at,
            config: activeConfig,
            mode: activeMode,
            isUnknown: false
        )
        var progress = escalator.telemetry(
            at: frame.at,
            config: activeConfig,
            hasSample: posture != nil,
            hasIssue: !issues.isEmpty
        )
        if let level = appliedLevel, let issue = activeIssue {
            let threshold = level.duration(for: issue)
            let visualThreshold = obscured ? Int(VisionReminderCoordinator.obscuredConfirmSeconds) : threshold
            let held = reminders.durations[issue] ?? 0
            let cooldown = reminders.lastPostureVoice[issue].map { max(0, level.repeatSeconds - (reminders.now - $0)) } ?? 0
            progress = (held, visualThreshold, threshold, cooldown, cooldown > 0 ? .cooldown : held >= Double(threshold) ? .visual : .warning)
        }
        let stage: VisionEscalationStage = emission?.severity == .voice ? .voice : progress.stage
        let missing = obscured ? reminders.obscuredMissingKeypoints : partial?.missingKeypoints ?? []
        liveMetrics = VisionLiveMetrics(
            confidence: min(1, max(0, posture?.confidence ?? partial?.anchor.confidence ?? 0)),
            shoulderAngleDeg: posture?.shoulderAngleDeg ?? partial?.shoulderAngle ?? 0,
            headTiltDeg: posture?.headTiltDeg ?? partial?.headTilt ?? 0,
            headToShoulderRatio: posture?.headToShoulderRatio ?? 0,
            scaleMetric: posture?.scaleMetric ?? 0,
            forwardLeanOffset: posture?.forwardLeanOffset ?? 0,
            hasHeadTilt: posture?.hasHeadTilt ?? (partial?.headTilt != nil),
            hasForwardLean: posture?.hasForwardLean ?? false,
            hasShoulderAngle: posture?.hasShoulderAngle ?? (partial?.shoulderAngle != nil),
            missingKeypoints: missing.isEmpty ? nil : missing,
            issueDurationSec: progress.issueDurationSec,
            visualThresholdSec: progress.visualThresholdSec,
            voiceThresholdSec: progress.voiceThresholdSec,
            cooldownRemainingSec: progress.cooldownRemainingSec,
            stage: stage,
            activeIssues: issues,
            shoulderWidth: posture?.seat?.shoulderWidth,
            hasReliableHead: posture?.hasReliableHead,
            appliedReminderLevel: appliedLevel,
            partialPose: partial.map { _ in true },
            headForwardDelta: partial == nil ? nil : reminders.headForwardDelta
        )
        guard let emission else { return VisionEngineEffect(voicePrompt: nil, changed: wasObscured != obscured) }
        record(emission, at: frame.at)
        postureState = .alert
        return VisionEngineEffect(voicePrompt: emission.severity == .voice ? emission.message : nil,
                                  changed: true, speechKind: .posture)
    }

    private mutating func evaluateSedentary(at now: Date) -> VisionEngineEffect {
        guard !usesReminderLevels, let activeMode, runtimeState == .active, presence == .present, activeIssue == nil else {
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
            return VisionEngineEffect(voicePrompt: emission.message, changed: true, speechKind: .sedentary)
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
        pendingAlertTriggeredAt = triggered
    }

    private mutating func advanceClock(to now: Date) -> VisionEngineEffect {
        guard let previous = lastClock else {
            lastClock = now
            publishDurations()
            return .none
        }
        guard now >= previous else { return .none }
        let delta = min(3600, now.timeIntervalSince(previous))
        lastClock = now
        if timingFrozen {
            publishDurations()
            return .none
        }
        guard mode != .off, (runtimeState == .active || runtimeState == .calibrating || runtimeState == .paused) else {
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
            cumulativePresentSeconds += delta
            if postureState == .good {
                goodAccumulated += delta
                cumulativeGoodPostureSeconds += delta
            }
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
        let speech = effects.last { $0.voicePrompt != nil }
        return VisionEngineEffect(
            voicePrompt: speech?.voicePrompt,
            changed: effects.contains { $0.changed },
            gesture: effects.compactMap(\.gesture).last,
            gestureSideEffect: effects.compactMap(\.gestureSideEffect).last,
            speechKind: speech?.speechKind ?? .voicePrompt
        )
    }

    private mutating func beginSignRecording(
        _ request: VisionCustomSignRecordRequest,
        recordingId: String,
        at now: Date
    ) {
        guard canStartSignRecording else { return }
        if let existing = signSession,
           existing.recordingId == recordingId,
           existing.name == request.name,
           existing.phrase == request.phrase,
           existing.action == request.action,
           abs(existing.startedAt.timeIntervalSince(now)) < 0.001 {
            signRecording = existing.progress(at: now)
            return
        }
        pendingCompletedSign = nil
        boundRecordingId = recordingId
        if var latched = inflightReport, latched.completedCustomSign != nil {
            latched.completedCustomSign = nil
            inflightReport = latched.hasUnsentContent ? latched : nil
            pendingReportId = nil
            pendingReportFingerprint = nil
        }
        signSession = VisionSignRecordingSession(
            name: request.name,
            phrase: request.phrase,
            action: request.action,
            startedAt: now,
            recordingId: recordingId
        )
        signRecording = signSession?.progress(at: now)
        gestureTracker.reset()
    }

    private var canStartSignRecording: Bool {
        guard mode != .off else { return false }
        switch runtimeState {
        case .paused, .occluded, .permissionDenied, .deviceMissing, .error:
            return false
        case .off, .starting, .active, .calibrating:
            return true
        }
    }

    /// Drops an in-progress recording without a failure prompt or a completed template.
    private mutating func cancelSignRecording() {
        signSession = nil
        signRecording = nil
        if pendingCompletedSign == nil { boundRecordingId = nil }
        gestureTracker.reset()
    }

    private mutating func advanceSignRecording(hand: VisionHandSample?, at now: Date) -> VisionEngineEffect {
        guard canStartSignRecording else { return .none }
        guard var session = signSession else { return .none }
        if let hand {
            switch session.addIfValid(hand, at: now) {
            case .broken:
                return failSignRecording()
            case .accepted, .ignored:
                break
            }
        } else if session.holdBroken(at: now) {
            return failSignRecording()
        }
        switch session.outcome(at: now) {
        case .pending:
            signSession = session
            signRecording = session.progress(at: now)
            return .none
        case .completed(let request):
            signSession = nil
            signRecording = nil
            pendingCompletedSign = request
            gestureTracker.reset()
            return VisionEngineEffect(voicePrompt: nil, changed: true)
        case .failed:
            return failSignRecording()
        }
    }

    private mutating func failSignRecording() -> VisionEngineEffect {
        signSession = nil
        signRecording = nil
        if pendingCompletedSign == nil { boundRecordingId = nil }
        gestureTracker.reset()
        return VisionEngineEffect(voicePrompt: "没有看清手势，请再录一次。", changed: true)
    }

    private mutating func evaluatePostureIfDue(_ frame: VisionFrameObservation) -> VisionEngineEffect {
        guard frame.bodyPoseEvaluated else { return .none }
        if shouldRunHandPose, let lastPostureEval, frame.at.timeIntervalSince(lastPostureEval) < 0.5 {
            return .none
        }
        let effect = evaluatePosture(frame)
        lastPostureEval = frame.at
        return effect
    }

    private mutating func evaluateGestures(_ frame: VisionFrameObservation) -> VisionEngineEffect {
        let eligible = settings.gesturesEnabled
            && runtimeState == .active
            && presence == .present
            && calibrationSession == nil
            && signSession == nil
        guard eligible else {
            gestureTracker.noteRelease(at: frame.at)
            return .none
        }
        guard let hand = frame.hand, VisionGestureGuard.accepts(hand) else {
            gestureTracker.noteRelease(at: frame.at)
            return .none
        }
        let candidate = VisionGestureClassifier.classify(hand, signs: customSigns)
        guard gestureTracker.observe(hand: hand, candidate: candidate, at: frame.at), let candidate else {
            return .none
        }
        return applyTriggered(candidate, at: frame.at)
    }

    private mutating func applyTriggered(_ candidate: VisionGestureCandidate, at now: Date) -> VisionEngineEffect {
        let event = VisionGestureEvent(
            id: UUID().uuidString,
            kind: candidate.kind,
            label: candidate.label,
            action: candidate.action,
            customSignId: candidate.customSignId,
            phrase: candidate.phrase,
            confidence: candidate.confidence,
            triggeredAt: VisionTime.string(from: now),
            expiresAt: VisionTime.string(from: now.addingTimeInterval(4))
        )
        lastGesture = event
        pendingGesture = event.report
        var prompt: String?
        var side: VisionGestureSideEffect?
        switch candidate.kind {
        case .openPalm:
            side = .stopAlarmAndSpeech
        case .okSign:
            let dismissSedentary = sedentaryStage == .visual || activeAlert?.kind == "sedentary"
            if usesReminderLevels { reminders.acknowledgePosture(activeAlert?.issue ?? activeIssue, dismissSedentary: dismissSedentary) }
            activeAlert = nil
            if let activeMode {
                let cooldown = Double(config(for: activeMode).cooldownSec)
                escalator.acknowledge(until: now.addingTimeInterval(cooldown))
                if dismissSedentary {
                    sedentaryStage = .cooling
                    sedentaryCooldownUntil = now.addingTimeInterval(cooldown)
                    sedentaryVisualAt = nil
                }
            }
        case .quietFinger:
            if mode == .homework {
                latchHomeworkQuietFingerBeforePause()
                prompt = pause(minutes: 5, at: now, preserveQuietFingerLatch: true)
            } else {
                side = .toggleVoiceMute
            }
        case .victory:
            if mode == .homework {
                side = .speak(studyProgressSpeech())
            }
        case .customSign:
            if candidate.action == .speakPhrase, let phrase = candidate.phrase, !phrase.isEmpty {
                side = .speak(phrase)
            }
        }
        return VisionEngineEffect(voicePrompt: prompt, changed: true, gesture: event, gestureSideEffect: side)
    }

    private func studyProgressSpeech() -> String {
        if let progress = studyProgress {
            if let seconds = progress.remainingSeconds {
                return progress.phase == .resting ? "本轮休息还剩\(seconds)秒。" : "抬头或起身后继续休息，还需要\(seconds)秒。"
            }
            let minutes = progress.focusedSeconds / 60
            switch progress.phase {
            case .unknown: return "本轮已伏案约\(minutes)分钟，计时暂停。"
            case .complete: return "休息完成，回座后开始新一轮。"
            case .waiting: return "本轮已伏案约\(minutes)分钟，可以抬头休息一下。"
            default:
                let remain = max(0, (1_200 - progress.focusedSeconds + 59) / 60)
                return "本轮已伏案约\(minutes)分钟，距离休息提醒还有约\(remain)分钟。"
            }
        }
        let minutes = max(0, seatedSeconds / 60)
        let remain = max(0, config(for: .homework).sedentaryMinutes - minutes)
        return "已学习约\(minutes)分钟，距离下次休息还有约\(remain)分钟。"
    }
}

enum VisionTime {
    static func string(from date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"
        return formatter.string(from: date)
    }

    static func date(from text: String) -> Date? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = TimeZone(secondsFromGMT: 0)
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"
        if let date = formatter.date(from: text) { return date }
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss'Z'"
        if let date = formatter.date(from: text) { return date }
        let iso = ISO8601DateFormatter()
        iso.timeZone = TimeZone(secondsFromGMT: 0)
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = iso.date(from: text) { return date }
        iso.formatOptions = [.withInternetDateTime]
        return iso.date(from: text)
    }
}

enum VisionShutdown {
    static let stopWaitSeconds: TimeInterval = 0.45
    static let stopWaitMilliseconds = 450
}

enum VisionCaptureRace {
    static func shouldRunStart(token: UInt64, generation: UInt64) -> Bool {
        token == generation
    }

    static func shouldAcceptFrame(token: UInt64, generation: UInt64) -> Bool {
        token == generation
    }
}

enum VisionStreamReconnect {
    static func delay(afterFailure attempt: Int) -> TimeInterval {
        let step = min(max(attempt, 0), 4)
        return min(16, pow(2, Double(step)))
    }
}

enum VisionStreamEvent: Equatable, Sendable {
    case command(VisionCommandEvent)
    case snapshot(VisionSnapshot)
    case ignored
}

enum VisionStreamDecoder {
    private struct Envelope: Decodable {
        var kind: String
        var command: VisionCommandEvent?
        var vision: VisionSnapshot?
    }

    static func decode(_ data: Data) -> VisionStreamEvent {
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: data) else { return .ignored }
        switch envelope.kind {
        case "vision_command":
            if let command = envelope.command { return .command(command) }
        case "vision":
            if let vision = envelope.vision { return .snapshot(vision) }
        default:
            break
        }
        return .ignored
    }
}

enum VisionControlKind: Equatable, Sendable {
    case setMode(VisionMode)
    case pause(minutes: Int)
    case resume
    case calibrate(VisionActiveMode?)
}

enum VisionDeviceRecovery {
    static let interval: TimeInterval = 10

    static func shouldReconcile(
        mode: VisionMode,
        runtimeState: VisionRuntimeState,
        secondsSinceLastAttempt: TimeInterval,
        deviceConnected: Bool
    ) -> Bool {
        guard mode != .off, runtimeState == .deviceMissing else { return false }
        if deviceConnected { return true }
        return secondsSinceLastAttempt >= interval
    }
}

enum VisionCaptureTeardown {
    /// A stop that finds the session already idle must not emit `onRunning(false)`.
    static func shouldEmitStopped(wasRunning: Bool) -> Bool {
        wasRunning
    }
}

/// Main-actor handoff stand-in. Callbacks carry the generation they were queued
/// with and are dropped when `currentGeneration` has already moved on.
final class VisionCaptureDelivery {
    private(set) var currentGeneration: UInt64 = 0
    private var queued: [(UInt64, String)] = []
    private(set) var applied: [String] = []
    private(set) var stoppedCallbacks = 0
    private(set) var statePosts = 0
    private var running = false

    @discardableResult
    func start() -> UInt64 {
        currentGeneration += 1
        running = true
        return currentGeneration
    }

    /// Stop or mode switch. Queued callbacks from the previous generation are stale.
    func stopOrSwitchMode() {
        currentGeneration += 1
        running = false
    }

    func enqueue(generation: UInt64, name: String) {
        queued.append((generation, name))
    }

    func drainMain() {
        let batch = queued
        queued.removeAll()
        for item in batch where VisionCaptureRace.shouldAcceptFrame(token: item.0, generation: currentGeneration) {
            applied.append(item.1)
        }
    }

    /// Reconcile while the session is off. Already-idle teardown is silent.
    func reconcileWhileOff() {
        let wasRunning = running
        running = false
        currentGeneration += 1
        guard VisionCaptureTeardown.shouldEmitStopped(wasRunning: wasRunning) else { return }
        stoppedCallbacks += 1
        statePosts += 1
    }
}

/// Serial session-queue stand-in. A start or frame runs only when its token
/// still matches the generation at execution time, so a stop queued behind a
/// blocking start discards that start and any frame it already captured.
final class VisionSessionDouble {
    private(set) var generation: UInt64 = 0
    private var pending: [(String, UInt64)] = []

    @discardableResult
    func enqueueStart() -> UInt64 {
        generation += 1
        pending.append(("start", generation))
        return generation
    }

    @discardableResult
    func enqueueStop() -> UInt64 {
        generation += 1
        pending.append(("stop", generation))
        return generation
    }

    func enqueueFrame(capturedAt token: UInt64) {
        pending.append(("frame", token))
    }

    func drain() -> [String] {
        var running = false
        var log: [String] = []
        for item in pending {
            switch item.0 {
            case "start":
                if VisionCaptureRace.shouldRunStart(token: item.1, generation: generation) {
                    running = true
                    log.append("start")
                } else {
                    log.append("drop-start")
                }
            case "stop":
                running = false
                log.append("stop")
            default:
                if running, VisionCaptureRace.shouldAcceptFrame(token: item.1, generation: generation) {
                    log.append("frame")
                } else {
                    log.append("drop-frame")
                }
            }
        }
        pending.removeAll()
        return log
    }
}

final class VisionControlGate {
    private(set) var epoch: UInt64 = 0
    private var inflightEpochs: Set<UInt64> = []
    private(set) var localOffGuard = false
    private(set) var localOffRequestedAt: Date?
    private(set) var lastAppliedSnapshotAt: Date?
    private(set) var serverMode: VisionMode = .off
    private(set) var modeAckPending = false
    private var calibrationKey: String?
    private var legacyCalibrationCommand: (mode: VisionActiveMode, issued: Date)?
    private var lastAppliedControlCommandAt: Date?
    private var deduper = VisionCommandDeduper()

    var inflight: Int { inflightEpochs.count }

    func canReport(engineMode: VisionMode) -> Bool {
        !modeAckPending && engineMode == serverMode
    }

    func admitsSnapshot(requestedAt requested: UInt64) -> Bool {
        requested == epoch && inflightEpochs.isEmpty && !localOffGuard
    }

    @discardableResult
    func begin(_ kind: VisionControlKind, at now: Date = Date()) -> UInt64 {
        epoch += 1
        inflightEpochs.insert(epoch)
        switch kind {
        case .setMode(.off):
            localOffGuard = true
            localOffRequestedAt = now
            modeAckPending = true
        case .setMode:
            localOffGuard = false
            modeAckPending = true
        case .pause, .resume, .calibrate:
            break
        }
        return epoch
    }

    func beginRetryIfNeeded(mode: VisionMode) -> UInt64? {
        guard modeAckPending, inflightEpochs.isEmpty else { return nil }
        epoch += 1
        inflightEpochs.insert(epoch)
        if mode == .off { localOffGuard = true }
        return epoch
    }

    func complete(epoch started: UInt64, kind: VisionControlKind, succeeded: Bool) {
        inflightEpochs.remove(started)
        guard started == epoch else { return }
        switch kind {
        case .setMode(let mode):
            if succeeded {
                serverMode = mode
                modeAckPending = false
            } else {
                modeAckPending = true
                if mode == .off { localOffGuard = true }
            }
        case .calibrate, .pause, .resume:
            break
        }
    }

    func noteEchoedCommand(id: String) {
        _ = deduper.accept(id)
    }

    private func calibrationIdentity(_ progress: VisionCalibrationProgress) -> String {
        progress.calibrationId ?? "\(progress.startedAt)|\(progress.mode.rawValue)"
    }

    private func canCalibrateAfterOff(issued: Date?) -> Bool {
        guard !modeAckPending, serverMode == .off, let issued, let offAt = localOffRequestedAt else { return false }
        return issued > offAt
    }

    @discardableResult
    func apply(command: VisionCommandEvent, holdSamplingUntil: Date? = nil, to engine: inout VisionEngine, at now: Date) -> Bool {
        if command.action == .calibrate {
            guard command.sensorSource == nil || command.sensorSource == engine.activeSensorSource,
                  command.padLeaseId == nil || command.padLeaseId == engine.activePadLeaseId,
                  engine.activeSensorSource == .local || engine.activePadLeaseId != nil else { return false }
        }
        guard deduper.accept(command.id) else { return false }
        if isStaleAgainstSnapshot(command) {
            return false
        }
        if localOffGuard {
            if command.action == .startPreview || command.action == .stopPreview || command.action == .testVoice || command.action == .updateSettings {
                _ = engine.apply(command, at: now)
                return true
            }
            let activates = command.action == .setMode && command.mode != nil && command.mode != .off
            let issued = VisionTime.date(from: command.issuedAt)
            let strictlyNewer = issued != nil && localOffRequestedAt != nil && issued! > localOffRequestedAt!
            let calibrates = command.action == .calibrate && command.targetMode != nil && canCalibrateAfterOff(issued: issued)
            guard (activates && strictlyNewer) || calibrates else { return false }
            localOffGuard = false
        }
        if command.action == .startPreview || command.action == .stopPreview || command.action == .testVoice
            || command.action == .startBreak {
            _ = engine.apply(command, at: now)
            return true
        }
        if command.action == .calibrate, let id = command.calibrationId, calibrationKey == id { return false }
        epoch += 1
        inflightEpochs.removeAll()
        _ = engine.apply(command, holdSamplingUntil: holdSamplingUntil, at: now)
        if (command.action == .setMode || command.action == .calibrate || command.action == .pause || command.action == .resume),
           let issued = VisionTime.date(from: command.issuedAt) {
            lastAppliedControlCommandAt = issued
        }
        if command.action == .setMode, let mode = command.mode {
            serverMode = mode
            modeAckPending = false
        }
        if command.action == .calibrate, let progress = engine.calibration {
            calibrationKey = calibrationIdentity(progress)
            if progress.calibrationId == nil, let issued = VisionTime.date(from: command.issuedAt) {
                legacyCalibrationCommand = (progress.mode, issued)
            } else {
                legacyCalibrationCommand = nil
            }
            serverMode = engine.mode
            modeAckPending = false
        }
        return true
    }

    private func isStaleAgainstSnapshot(_ command: VisionCommandEvent) -> Bool {
        switch command.action {
        case .setMode, .pause, .resume, .calibrate:
            break
        case .updateSettings, .recordSign, .startPreview, .stopPreview, .testVoice, .startBreak:
            return false
        }
        guard let issued = VisionTime.date(from: command.issuedAt) else { return false }
        return lastAppliedSnapshotAt.map { issued <= $0 } == true
            || lastAppliedControlCommandAt.map { issued <= $0 } == true
    }

    @discardableResult
    func apply(
        snapshot: VisionSnapshot,
        requestedAt requested: UInt64,
        holdSamplingUntil: Date? = nil,
        to engine: inout VisionEngine,
        at now: Date
    ) -> Bool {
        let canResumeForCalibration = snapshot.calibration.map {
            $0.active && canCalibrateAfterOff(issued: VisionTime.date(from: $0.startedAt))
        } ?? false
        guard requested == epoch, inflightEpochs.isEmpty, !localOffGuard || canResumeForCalibration else { return false }
        if let raw = snapshot.lastUpdatedAt, let stamp = VisionTime.date(from: raw) {
            guard lastAppliedSnapshotAt.map({ stamp >= $0 }) ?? true,
                  lastAppliedControlCommandAt.map({ stamp >= $0 }) ?? true else { return false }
            lastAppliedSnapshotAt = stamp
        }
        if canResumeForCalibration { localOffGuard = false }
        var changed = false
        var settings = snapshot.settings
        if let source = snapshot.activeSensorSource { settings.activeSensorSource = source }
        if settings != engine.settings {
            engine.replaceSettings(settings, at: now)
            changed = true
        }
        let previousPadLease = engine.padLease
        engine.notePadLease(snapshot.padLease, at: now)
        if engine.padLease != previousPadLease { changed = true }
        let calibrationsBefore = engine.calibrations
        engine.replaceCalibrations(snapshot.calibrations)
        if engine.calibrations != calibrationsBefore { changed = true }
        if let padCalibrations = snapshot.padCalibrations {
            let previous = engine.padCalibrations
            engine.replaceCalibrations(padCalibrations, source: .pad)
            if engine.padCalibrations != previous { changed = true }
        }
        if let signs = snapshot.customSigns, signs != engine.customSigns {
            engine.replaceCustomSigns(signs)
            changed = true
        }
        if snapshot.mode != engine.mode {
            _ = engine.setMode(snapshot.mode, at: now)
            changed = true
        }
        if serverMode != snapshot.mode || modeAckPending {
            serverMode = snapshot.mode
            modeAckPending = false
            changed = true
        }
        if let progress = snapshot.calibration, progress.active {
            if syncCalibration(progress, holdSamplingUntil: holdSamplingUntil, to: &engine, at: now) { changed = true }
        } else if syncPause(snapshot, to: &engine, at: now) {
            changed = true
        }
        if engine.syncPreviewDeadline(snapshot.previewActiveUntil, at: now) {
            changed = true
        }
        return changed
    }

    private func syncPause(_ snapshot: VisionSnapshot, to engine: inout VisionEngine, at now: Date) -> Bool {
        if let raw = snapshot.pauseUntil, let deadline = VisionTime.date(from: raw), deadline > now {
            if engine.pauseUntil == raw, engine.isPaused { return false }
            _ = engine.pause(until: deadline, raw: raw, at: now)
            return true
        }
        if snapshot.pauseUntil == nil, engine.isPaused, snapshot.mode == engine.mode {
            _ = engine.resume(at: now)
            return true
        }
        return false
    }

    private func syncCalibration(
        _ progress: VisionCalibrationProgress,
        holdSamplingUntil: Date? = nil,
        to engine: inout VisionEngine,
        at now: Date
    ) -> Bool {
        guard progress.active, let issued = VisionTime.date(from: progress.startedAt),
              engine.activeSensorSource == .local || engine.activePadLeaseId != nil else { return false }
        let key = calibrationIdentity(progress)
        guard key != calibrationKey else { return false }
        if progress.calibrationId == nil, let legacy = legacyCalibrationCommand, progress.mode == legacy.mode,
           (0...0.1).contains(legacy.issued.timeIntervalSince(issued)) { return false }
        calibrationKey = key
        legacyCalibrationCommand = nil
        let started = progress.calibrationId == nil ? issued : max(issued, now)
        _ = engine.beginCalibration(target: progress.mode, calibrationId: progress.calibrationId,
                                    waitForCamera: progress.calibrationId != nil,
                                    holdSamplingUntil: holdSamplingUntil, at: started)
        return true
    }
}

enum VisionAPIRequestBuilder {
    static func stateRequest(
        origin: LoopbackOrigin,
        token: String,
        payload: VisionStateReportRequest,
        terminalId: String? = nil
    ) throws -> URLRequest {
        var request = try post(
            origin: origin,
            path: "/api/v1/vision/state",
            token: token,
            body: JSONEncoder().encode(payload),
            timeout: 5
        )
        request.setValue(terminalId, forHTTPHeaderField: "X-AI-Desk-Terminal-Id")
        return request
    }

    static func previewIngestRequest(
        origin: LoopbackOrigin,
        token: String,
        jpegData: Data
    ) throws -> URLRequest {
        guard let url = VoiceAPIRequestBuilder.endpointURL(origin: origin, path: "/api/v1/vision/preview-ingest") else {
            throw VoiceAPIError.invalidEndpoint
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        request.httpMethod = "POST"
        request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.httpBody = jpegData
        return request
    }

    static func streamURL(origin: LoopbackOrigin) -> URL? {
        var components = URLComponents()
        components.scheme = "ws"
        components.host = origin.host
        components.port = origin.port
        components.path = "/api/v1/stream"
        components.queryItems = [URLQueryItem(name: "after", value: "0")]
        guard let url = components.url, url.host == origin.host, url.port == origin.port else { return nil }
        return url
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
        source: String,
        calibrationId: String? = nil
    ) throws -> URLRequest {
        let payload = VisionCalibrateRequest(calibrationId: calibrationId, mode: mode, source: source)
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

    static func settingsRequest(
        origin: LoopbackOrigin,
        token: String,
        gesturesEnabled: Bool
    ) throws -> URLRequest {
        let payload = VisionSettingsUpdateRequest(gesturesEnabled: gesturesEnabled)
        return try post(
            origin: origin,
            path: "/api/v1/vision/settings",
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

// MARK: - Remote terminal vision

struct PadVisionFrame: Decodable, Sendable {
    let terminalId: String
    let frameId: String
    let leaseId: String
    let width: Int?
    let height: Int?
    let orientationAngle: Int
    let capturedAt: String
    let jpeg: Data

    private enum CodingKeys: String, CodingKey {
        case terminalId, frameId, leaseId, width, height, orientationAngle, capturedAt
        case jpeg = "jpegBase64"
    }
}

struct PadTerminalSession: Decodable, Sendable {
    let terminalId: String
    let leaseId: String
    let status: PadLeaseStatus
    let cameraActive: Bool
    let visionMode: VisionMode
    let deviceLabel: String
    let recommendedIntervalMs: Int
    let orientationAngle: Int?

    var canUseCamera: Bool { status == .active && cameraActive }

    var cameraLease: PadLeaseSnapshot {
        PadLeaseSnapshot(status: canUseCamera ? .active : .suspended, leaseId: leaseId, deviceLabel: deviceLabel,
                         claimedAt: nil, lastHeartbeatAt: nil, expiresAt: nil,
                         recommendedIntervalMs: recommendedIntervalMs, orientationAngle: orientationAngle)
    }
}

struct PadTerminalState: Decodable, Sendable {
    let terminalId: String
    let leaseId: String
    let session: PadTerminalSession?
    let vision: VisionSnapshot?
    let command: VisionCommandEvent?

    private enum CodingKeys: String, CodingKey {
        case terminalId, leaseId, session, vision, command
    }
}

extension PadTerminalState {
    init(from decoder: Decoder) throws {
        let fields = try decoder.container(keyedBy: CodingKeys.self)
        terminalId = try fields.decode(String.self, forKey: .terminalId)
        leaseId = try fields.decode(String.self, forKey: .leaseId)
        session = try fields.decode(PadTerminalSession?.self, forKey: .session)
        vision = try fields.decodeIfPresent(VisionSnapshot.self, forKey: .vision)
        command = try fields.decodeIfPresent(VisionCommandEvent.self, forKey: .command)
    }
}

struct TerminalSpeech: Encodable, Sendable {
    let kind = "terminal_speech"
    let terminalId: String
    let leaseId: String
    let speechKind: PadSpeechKind
    let text: String
    let generation: UUID

    private enum CodingKeys: String, CodingKey {
        case kind, terminalId, leaseId, speechKind, text
    }
}

@MainActor
final class RemoteTerminalVisionPool {
    struct Inference: Sendable {
        let frame: PadVisionFrame
        let detailed: Bool
        let runHandPose: Bool
        let runBodyPose: Bool
        let rotate180: Bool
        fileprivate let generation: UUID
        fileprivate let captureEpoch: Int
        fileprivate let capturedAt: Date
        fileprivate let receivedAt: Date
        fileprivate let monotonicAt: TimeInterval
    }

    private struct PendingFrame {
        let frame: PadVisionFrame
        let capturedAt: Date
        let receivedAt: Date
        let monotonicAt: TimeInterval

        func isFresh(at now: Date) -> Bool {
            (0..<VisionSampling.staleFloor).contains(now.timeIntervalSince(capturedAt))
        }
    }

    private final class Slot {
        var session: PadTerminalSession
        var generation = UUID()
        var engine: VisionEngine
        var commands = VisionCommandDeduper()
        var calibrationKey: String?
        var pending: PendingFrame?
        var lastBodyPoseAt = Date.distantPast
        var lastReportAt = Date.distantPast
        var reportNeeded = false
        var reportTask: Task<Void, Never>?

        init(_ session: PadTerminalSession) {
            self.session = session
            var settings = VisionSettings.current
            settings.activeSensorSource = .pad
            engine = VisionEngine(settings: settings)
        }

        func invalidateWork() {
            generation = UUID()
            reportTask?.cancel()
            reportTask = nil
            lastReportAt = .distantPast
            lastBodyPoseAt = .distantPast
            calibrationKey = nil
        }
    }

    typealias ReportSender = @MainActor (String, VisionStateReportRequest) async -> (VisionStateDelivery, VisionSnapshot?)
    var onSpeech: ((TerminalSpeech) -> Void)?
    private var slots: [String: Slot] = [:]
    private var terminalOrder: [String] = []
    private var lastServed: String?
    private var inferenceInFlight = false

    func apply(_ state: PadTerminalState, at now: Date) {
        let id = state.terminalId
        guard id.wholeMatch(of: /t-[a-f0-9]{12}/) != nil, !state.leaseId.isEmpty else { return }
        guard let session = state.session else {
            if slots[id]?.session.leaseId == state.leaseId { remove(id) }
            return
        }
        guard session.terminalId == id, session.leaseId == state.leaseId else { return }
        if slots[id]?.session.leaseId != session.leaseId { remove(id) }
        let slot: Slot
        if let existing = slots[id] {
            slot = existing
        } else {
            slot = Slot(session)
            slots[id] = slot
            terminalOrder.append(id)
        }
        let previous = slot.session
        if previous.status != session.status || previous.cameraActive != session.cameraActive {
            discardFrame(for: id)
            slot.invalidateWork()
        }
        slot.session = session
        let previousEpoch = slot.engine.captureEpoch
        let previousMode = slot.engine.mode
        let previousPause = slot.engine.pauseUntil
        slot.engine.notePadLease(session.cameraLease, at: now)

        let vision = state.vision.flatMap { $0.terminalId == nil || $0.terminalId == id ? $0 : nil }
        let mode = vision?.mode ?? session.visionMode
        if mode != slot.engine.mode { _ = slot.engine.setMode(mode, at: now) }
        if let vision {
            applySnapshot(vision, to: slot, at: now)
        }
        if let command = state.command, (command.terminalId == nil || command.terminalId == id),
           (command.padLeaseId == nil || command.padLeaseId == session.leaseId),
           command.sensorSource != .local, slot.commands.accept(command.id) {
            applyCommand(command, to: slot, snapshotPause: vision?.pauseUntil, at: now)
        }
        if slot.engine.captureEpoch != previousEpoch {
            discardFrame(for: id)
        }
        if slot.engine.mode != previousMode || slot.engine.pauseUntil != previousPause
            || slot.engine.captureEpoch != previousEpoch {
            slot.reportNeeded = true
        }
    }

    private func applySnapshot(_ vision: VisionSnapshot, to slot: Slot, at now: Date) {
        var settings = vision.settings
        settings.activeSensorSource = .pad
        if settings != slot.engine.settings { slot.engine.replaceSettings(settings, at: now) }
        slot.engine.replaceCalibrations(vision.padCalibrations ?? vision.calibrations, source: .pad)
        slot.engine.todayStats = vision.todayStats
        if let signs = vision.customSigns { slot.engine.replaceCustomSigns(signs) }

        if let raw = vision.pauseUntil, let deadline = VisionTime.date(from: raw), deadline > now {
            if slot.engine.pauseUntil != raw { _ = slot.engine.pause(until: deadline, raw: raw, at: now) }
        } else if slot.engine.isPaused {
            _ = slot.engine.resume(at: now)
        }
        if let calibration = vision.calibration, calibration.active {
            let key = calibration.calibrationId ?? calibration.startedAt
            beginCalibration(calibration.mode, id: calibration.calibrationId, key: key, in: slot, at: now)
        }
    }

    private func applyCommand(_ incoming: VisionCommandEvent, to slot: Slot, snapshotPause: String?, at now: Date) {
        if var settings = incoming.settings {
            settings.activeSensorSource = .pad
            if settings != slot.engine.settings { slot.engine.replaceSettings(settings, at: now) }
        }
        if let calibrations = incoming.padCalibrations ?? incoming.calibrations {
            slot.engine.replaceCalibrations(calibrations, source: .pad)
        }
        switch incoming.action {
        case .calibrate:
            beginCalibration(incoming.targetMode, id: incoming.calibrationId, key: incoming.calibrationId ?? incoming.id,
                             in: slot, at: now)
        case .testVoice:
            emit(slot.engine.apply(incoming, at: now), kind: .posture, from: slot)
        case .pause:
            if snapshotPause == nil || !slot.engine.isPaused { _ = slot.engine.apply(incoming, at: now) }
        case .resume:
            if slot.engine.isPaused { _ = slot.engine.apply(incoming, at: now) }
        case .setMode, .startBreak, .recordSign, .updateSettings:
            if incoming.action == .recordSign && !slot.session.canUseCamera { return }
            var command = incoming
            command.settings = nil
            command.calibrations = nil
            command.padCalibrations = nil
            _ = slot.engine.apply(command, at: now)
            slot.reportNeeded = true
        case .startPreview, .stopPreview:
            break
        }
    }

    private func beginCalibration(_ mode: VisionActiveMode?, id: String?, key: String, in slot: Slot, at now: Date) {
        guard slot.session.canUseCamera, slot.calibrationKey != key else { return }
        let text = slot.engine.beginCalibration(target: mode, calibrationId: id, waitForCamera: true, at: now)
        if slot.engine.calibration != nil { slot.calibrationKey = key }
        emit(text, kind: .calibration, from: slot)
    }

    func enqueue(_ frame: PadVisionFrame, at now: Date, monotonicAt: TimeInterval) {
        guard let slot = slots[frame.terminalId], slot.session.canUseCamera, slot.session.leaseId == frame.leaseId,
              slot.engine.samplingInterval != nil, (1...VisionSampling.maximumPadJpegBytes).contains(frame.jpeg.count),
              let capturedAt = VisionTime.date(from: frame.capturedAt) else { return }
        let pending = PendingFrame(frame: frame, capturedAt: capturedAt, receivedAt: now, monotonicAt: monotonicAt)
        guard pending.isFresh(at: now), slot.pending.map({ capturedAt >= $0.capturedAt }) ?? true else { return }
        slot.pending = pending
    }

    func nextInference(at now: Date) -> Inference? {
        guard !inferenceInFlight else { return nil }
        let start = lastServed.flatMap { terminalOrder.firstIndex(of: $0) }.map { $0 + 1 } ?? 0
        for offset in terminalOrder.indices {
            let terminalId = terminalOrder[(start + offset) % terminalOrder.count]
            guard let slot = slots[terminalId], let pending = slot.pending else { continue }
            slot.pending = nil
            guard pending.isFresh(at: now), slot.session.canUseCamera,
                  let interval = slot.engine.samplingInterval else { continue }
            let hand = slot.engine.shouldRunHandPose
            let body = !hand || now.timeIntervalSince(slot.lastBodyPoseAt) >= 0.5
            if body { slot.lastBodyPoseAt = now }
            lastServed = terminalId
            inferenceInFlight = true
            return Inference(frame: pending.frame, detailed: interval <= VisionSampling.presentInterval || slot.engine.usesReminderLevels,
                             runHandPose: hand, runBodyPose: body, rotate180: slot.engine.settings.padCameraRotate180 ?? false,
                             generation: slot.generation, captureEpoch: slot.engine.captureEpoch, capturedAt: pending.capturedAt,
                             receivedAt: pending.receivedAt, monotonicAt: pending.monotonicAt)
        }
        return nil
    }

    func finishInference(_ job: Inference, observation: VisionFrameObservation?, at now: Date) {
        inferenceInFlight = false
        guard var observation, let slot = slots[job.frame.terminalId], slot.generation == job.generation,
              slot.engine.captureEpoch == job.captureEpoch, slot.session.canUseCamera,
              (0..<VisionSampling.staleFloor).contains(now.timeIntervalSince(job.capturedAt)) else { return }
        observation.at = job.receivedAt
        let runtime = slot.engine.runtimeState
        let effect = slot.engine.ingest(observation, monotonicAt: job.monotonicAt)
        handle(effect, from: slot, at: now, monotonicAt: job.monotonicAt)
        if slot.engine.runtimeState != runtime { slot.reportNeeded = true }
    }

    func tick(at now: Date, monotonicAt: TimeInterval) {
        for slot in slots.values where slot.session.canUseCamera && slot.engine.mode != .off {
            let effect = slot.engine.tick(at: now)
            handle(effect, from: slot, at: now, monotonicAt: monotonicAt)
        }
    }

    func flushReports(at now: Date, send: @escaping ReportSender) {
        for (id, slot) in slots {
            guard slot.session.canUseCamera, slot.reportTask == nil, slot.reportNeeded || slot.engine.mode != .off else { continue }
            let active = slot.engine.runtimeState == .active && slot.engine.presence == .present
            let cadence: TimeInterval = slot.reportNeeded || active ? 1 : 5
            guard now.timeIntervalSince(slot.lastReportAt) >= cadence else { continue }
            let generation = slot.generation
            let payload = slot.engine.peekReport()
            slot.reportNeeded = false
            slot.lastReportAt = now
            slot.reportTask = Task { [weak self, weak slot] in
                guard !Task.isCancelled else { return }
                let (delivery, snapshot) = await send(id, payload)
                guard !Task.isCancelled, let self, let slot, slot.generation == generation else { return }
                slot.reportTask = nil
                switch delivery {
                case .accepted:
                    if let snapshot, snapshot.terminalId == nil || snapshot.terminalId == id {
                        slot.engine.todayStats = snapshot.todayStats
                        if let prompt = slot.engine.confirmCalibrationPersistence(
                            payload, saved: snapshot.padCalibrations ?? snapshot.calibrations
                        ) {
                            self.emit(prompt, kind: .calibration, from: slot)
                        }
                    }
                    slot.engine.acknowledge(payload)
                case .permanentRejection:
                    if let prompt = slot.engine.confirmCalibrationPersistence(payload, saved: nil) {
                        self.emit(prompt, kind: .calibration, from: slot)
                    }
                    slot.engine.dropRejectedOneShot(payload)
                case .retryable:
                    slot.engine.prepareReportRetry(payload)
                    slot.reportNeeded = true
                }
            }
        }
    }

    private func handle(_ effect: VisionEngineEffect, from slot: Slot, at now: Date, monotonicAt: TimeInterval) {
        if effect.changed { slot.reportNeeded = true }
        if let prompt = effect.voicePrompt { emit(prompt, kind: effect.speechKind, from: slot) }
        if case .speak(let text) = effect.gestureSideEffect { emit(text, kind: .voicePrompt, from: slot) }
        guard effect.gesture?.kind != .okSign, effect.gesture?.kind != .openPalm,
              let intent = slot.engine.nextReminder(at: monotonicAt), onSpeech != nil else { return }
        let kind: PadSpeechKind
        switch intent.kind {
        case .away: kind = .away
        case .study: kind = .studyBreak
        case .posture: kind = .posture
        case .sedentary: kind = .sedentary
        }
        let token = slot.engine.reserveReminder(intent)
        slot.engine.reminderStarted(intent, at: now)
        emit(intent.message, kind: kind, from: slot)
        slot.engine.reminderFinished(token, played: true, at: monotonicAt)
        slot.reportNeeded = true
    }

    private func emit(_ text: String, kind: PadSpeechKind, from slot: Slot) {
        guard !text.isEmpty, slot.session.status == .active else { return }
        onSpeech?(TerminalSpeech(terminalId: slot.session.terminalId, leaseId: slot.session.leaseId,
                                 speechKind: kind, text: text, generation: slot.generation))
    }

    func canSend(_ speech: TerminalSpeech) -> Bool {
        guard let slot = slots[speech.terminalId] else { return false }
        return slot.session.status == .active && slot.session.leaseId == speech.leaseId && slot.generation == speech.generation
    }

    func snapshot(for terminalId: String, at now: Date) -> VisionSnapshot? {
        slots[terminalId]?.engine.snapshot(at: now)
    }

    func removeAll() {
        for slot in slots.values { slot.invalidateWork() }
        slots.removeAll()
        terminalOrder.removeAll()
        lastServed = nil
        // The running Vision request may finish, but its generation no longer exists.
    }

    private func remove(_ terminalId: String) {
        slots.removeValue(forKey: terminalId)?.invalidateWork()
        terminalOrder.removeAll { $0 == terminalId }
    }

    private func discardFrame(for terminalId: String) {
        slots[terminalId]?.pending = nil
    }
}
