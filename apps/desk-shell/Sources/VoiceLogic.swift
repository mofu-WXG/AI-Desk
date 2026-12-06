import Darwin
import Foundation

enum VoiceLifecycleState: String, Codable, Equatable, Sendable {
    case idle
    case listening
    case thinking
    case speaking
    case muted
    case unavailable
}

enum VoicePermissionState: String, Codable, Equatable, Sendable {
    case granted
    case denied
    case notDetermined = "not_determined"
    case unavailable
}

enum VoiceTriggerSource: String, Codable, Equatable, Sendable {
    case wakeWord = "wake_word"
    case hotkey = "hotkey"
}

enum VoiceTtsVoice: String, CaseIterable, Codable, Equatable, Sendable {
    case xiaoxiao = "zh-CN-XiaoxiaoNeural"
    case yunxi = "zh-CN-YunxiNeural"

    var displayName: String {
        switch self {
        case .xiaoxiao:
            return "晓晓（自然女声）"
        case .yunxi:
            return "云希（温暖男声）"
        }
    }
}

struct VoiceWakeMatch: Equatable, Sendable {
    let matchedWord: String
    let remainder: String
}

enum VoiceEndpointTimings {
    static let silenceSubmitSeconds: TimeInterval = 1.05
    static let shortFragmentSubmitSeconds: TimeInterval = 1.65
    static let noSpeechTimeoutSeconds: TimeInterval = 8.0
    static let followUpListeningSeconds: TimeInterval = 6.5
    static let maxListeningSeconds: TimeInterval = 25.0
    static let wakeRolloverSeconds: TimeInterval = 45.0
    static let wakeCommandGraceMilliseconds = 280
    static let wakeRetryListeningSeconds: TimeInterval = 6.5
    static let postReminderEchoGuardMilliseconds: Int = 250
    static let postSpeechEchoGuardMilliseconds: Int = 350
    static let transcriptThrottleMilliseconds: Int = 250
    static let playbackCommandSettleMilliseconds = 300
    static let playbackPauseLimitSeconds = 60
}

enum VoiceGestureSilence {
    /// Open palm stops local reminder audio and speech only.
    /// `POST /api/v1/vision/state` is the one reminder-ack path, so the shell
    /// must not also POST `/api/v1/voice/reminders/ack-all`.
    static let postsSeparateReminderAck = false
}

enum VoicePlaybackCommand: Equatable, Sendable {
    case stop
    case pause
    case resume

    private static let phrases: [String: Self] = [
        "闭嘴": .stop, "马上闭嘴": .stop, "立即闭嘴": .stop, "先闭嘴": .stop,
        "停": .stop, "停止说话": .stop, "停止播报": .stop, "别说": .stop, "别说了": .stop, "不要再说了": .stop,
        "暂停": .pause, "暂停一下": .pause, "暂停说话": .pause, "暂停播报": .pause, "暂停回复": .pause, "暂停回复说话": .pause,
        "继续": .resume, "继续说": .resume, "继续说话": .resume, "继续播报": .resume, "恢复播报": .resume,
    ]

    static var hints: [String] { phrases.keys.sorted().map { "小桌" + $0 } }

    static func latestPhrase(
        _ transcript: String, segments: [(text: String, start: TimeInterval, duration: TimeInterval)]
    ) -> String {
        guard segments.count > 1 else { return transcript }
        // TTS and the user's interruption may arrive in the same recognition result.
        for index in (1..<segments.count).reversed() {
            let previous = segments[index - 1]
            if segments[index].start - (previous.start + previous.duration) > 0.4 {
                return segments[index...].map(\.text).joined(separator: " ")
            }
        }
        return transcript
    }

    static func match(_ transcript: String, audibleText: String = "") -> Self? {
        let normalized = compact(transcript)
        guard normalized.hasPrefix("小桌") else { return nil }
        var command = String(normalized.dropFirst(2))
        if command.hasPrefix("请") || command.hasPrefix("你") { command.removeFirst() }
        if command.hasSuffix("吧") { command.removeLast() }
        guard let match = phrases[command], !compact(audibleText).contains(normalized) else { return nil }
        return match
    }

    static func echoWindow(
        _ text: String, elapsed: TimeInterval, duration: TimeInterval
    ) -> String {
        guard elapsed.isFinite, duration.isFinite, duration > 0 else { return "" }
        // Edge audio has no word timeline here. Estimate the local position from
        // playback progress and include nearby text for pauses and variable speech rate.
        let words = compact(text)
        let count = Double(words.count)
        let start = Int(count * min(1, max(0, (elapsed - 2) / duration)))
        let end = Int(ceil(count * min(1, max(0, (elapsed + 2) / duration))))
        return String(words.dropFirst(start).prefix(end - start))
    }

    static func echoWindow(_ text: String, spokenRange: NSRange) -> String {
        guard let range = Range(spokenRange, in: text) else { return "" }
        let start = text.index(range.lowerBound, offsetBy: -12, limitedBy: text.startIndex) ?? text.startIndex
        let end = text.index(range.upperBound, offsetBy: 12, limitedBy: text.endIndex) ?? text.endIndex
        return String(text[start..<end])
    }

    private static func compact(_ text: String) -> String {
        text.precomposedStringWithCompatibilityMapping.lowercased().filter { $0.isLetter || $0.isNumber }
    }
}

enum VoiceWakeFeedback: String, Equatable {
    case ready = "嗯"
    case received = "收到了"
    case retry = "请重说"

    func commandText(from transcript: String) -> String {
        let ignored = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
        let text = VoiceTextCleaner.clean(transcript)
        let variants = self == .retry
            ? ["请重新说", "请重复说", "请再说一遍", "重新说", "重复说", "再说一遍", rawValue, "重说"]
            : [rawValue]
        let compact = String(String.UnicodeScalarView(text.unicodeScalars.filter { !ignored.contains($0) }))
        guard !compact.isEmpty else { return "" }
        if variants.contains(where: { $0.contains(compact) }) { return "" }
        let retryEcho = self == .retry
            ? compact.range(of: #"^(?:(?:嗯|好的)?请?(?:(?:重新|重复|重)说|再说)(?:一遍|一下)?)+"#, options: .regularExpression)
            : nil
        var remaining = retryEcho.map { compact[$0].unicodeScalars.count }
            ?? variants.first(where: compact.hasPrefix)?.unicodeScalars.count ?? 0
        guard remaining > 0 else { return text }
        var offset = text.unicodeScalars.startIndex
        while remaining > 0 {
            if !ignored.contains(text.unicodeScalars[offset]) { remaining -= 1 }
            text.unicodeScalars.formIndex(after: &offset)
        }
        return String(text.unicodeScalars[offset...]).trimmingCharacters(in: ignored)
    }
}

struct VoiceWakeExchange {
    private(set) var listeningFeedback: VoiceWakeFeedback?
    private var acknowledged = false

    init(hasQuestion: Bool) {
        listeningFeedback = hasQuestion ? nil : .ready
    }

    var replyAcknowledgement: VoiceWakeFeedback? { acknowledged ? nil : .received }

    mutating func markAcknowledged() { acknowledged = true }

    mutating func retryAfterMiss() -> Bool {
        guard listeningFeedback != .retry else { return false }
        listeningFeedback = .retry
        return true
    }
}

enum VoiceReminderKind: String, Codable, Equatable, Sendable {
    case alarm
    case reminder
}

struct VoiceReminderItem: Codable, Equatable, Sendable {
    let id: String
    let kind: VoiceReminderKind
    let label: String
    let fireAt: String
    let status: String
    let ringCount: Int
    let maxRepeats: Int
    let repeatIntervalSec: Int
    let nextRingAt: String?
}

struct VoiceReminderListResponse: Decodable, Sendable {
    let reminders: [VoiceReminderItem]
    let ringing: [VoiceReminderItem]
    let scheduledCount: Int
}

enum VoiceReminderSpeech {
    static func speechText(for item: VoiceReminderItem) -> String {
        switch item.kind {
        case .alarm:
            let announcement = "闹钟时间到了，\(item.label)。"
            return item.ringCount > 1 ? "第\(item.ringCount)次提醒，\(announcement)" : announcement
        case .reminder:
            if item.ringCount > 1 {
                return "第\(item.ringCount)次提醒，\(item.label)。"
            }
            return "时间到了，提醒你：\(item.label)。"
        }
    }
}

enum VoiceReminderAckMatch: Equatable, Sendable {
    case none
    case strong
    case short
}

enum VoiceReminderAckMatcher {
    private static let phrases = [
        "知道了", "我知道了", "好的", "好吧", "好滴", "收到", "停下", "停止", "别响了", "别叫了",
        "不要响了", "关掉", "关闭", "取消", "闭嘴", "我醒了", "醒了", "起来了", "行了", "嗯嗯",
    ]
    private static let exactShortReplies: Set<String> = [
        "停", "停一下", "停一停", "好", "好呀", "好啊", "好哦", "好嘞", "嗯", "嗯啊", "行", "行呀", "行啊", "行吧",
    ]
    private static let separators = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)

    static func match(transcript: String) -> VoiceReminderAckMatch {
        let lowercase = transcript.lowercased()
        let cleaned = lowercase.components(separatedBy: separators).joined()
        guard !cleaned.isEmpty else { return .none }
        if phrases.contains(where: { cleaned.contains($0) }) {
            return .strong
        }
        // Keep English word boundaries while allowing punctuation between "got" and "it".
        if lowercase.range(of: #"(?<![\p{Latin}\p{N}_])(?:okay|stop|dismiss|got[\p{P}\s]+it)(?![\p{Latin}\p{N}_])"#,
                           options: .regularExpression) != nil {
            return .strong
        }
        if exactShortReplies.contains(cleaned) {
            return .short
        }
        if cleaned == "ok" &&
            lowercase.range(of: #"(?<![\p{Latin}\p{N}_])ok(?![\p{Latin}\p{N}_])"#, options: .regularExpression) != nil {
            return .short
        }
        return .none
    }

    static func isAcknowledge(transcript: String) -> Bool {
        match(transcript: transcript) != .none
    }
}

struct VoiceReminderDeduplicator: Sendable {
    private(set) var lastPlayedKey: String?
    private var playedKeys: Set<String> = []

    mutating func shouldPlay(id: String, ringCount: Int) -> Bool {
        let key = "\(id):\(ringCount)"
        guard playedKeys.insert(key).inserted else { return false }
        lastPlayedKey = key
        return true
    }

    mutating func reset() {
        lastPlayedKey = nil
        playedKeys.removeAll()
    }
}

enum VoiceTextCleaner {
    private static let noiseSingleChars: Set<String> = [
        "小", "桌", "卓", "周", "酌", "洲", "猪", "左", "作", "嗯", "啊", "哦", "呃", "哈", "喂", "额", "唉", "诶",
    ]

    private static let dismissalPhrases: [String] = [
        "再见", "拜拜", "退下", "没事了", "好了没事", "不用了", "闭嘴", "停止对话", "先这样", "谢谢没事",
    ]

    static func isNoiseFragment(_ text: String) -> Bool {
        let cleaned = clean(text, maxLength: 64)
            .trimmingCharacters(in: CharacterSet(charactersIn: "，。！？、；：,.!? "))
        if cleaned.isEmpty { return true }
        return cleaned.count == 1 && noiseSingleChars.contains(cleaned)
    }

    static func isDismissalPhrase(_ text: String) -> Bool {
        let cleaned = clean(text, maxLength: 64)
            .trimmingCharacters(in: CharacterSet(charactersIn: "，。！？、；：,.!? "))
        guard !cleaned.isEmpty, cleaned.count <= 12 else { return false }
        return dismissalPhrases.contains(where: { cleaned.contains($0) })
    }

    static func clean(_ raw: String, maxLength: Int = 500) -> String {
        var normalized = String()
        normalized.reserveCapacity(raw.count)
        var lastWasSpace = true

        for scalar in raw.unicodeScalars {
            let value = scalar.value
            let isControl = value <= 0x1F || value == 0x7F
            let isWhitespace = CharacterSet.whitespacesAndNewlines.contains(scalar)
            if isControl || isWhitespace {
                if !lastWasSpace {
                    normalized.append(" ")
                    lastWasSpace = true
                }
            } else {
                normalized.unicodeScalars.append(scalar)
                lastWasSpace = false
            }
        }

        while normalized.last == " " {
            normalized.removeLast()
        }

        if normalized.count <= maxLength {
            return normalized
        }
        return String(normalized.prefix(maxLength)).trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum VoiceWakeMatcher {
    static let defaultWakeWords: [String] = [
        "你好小桌",
        "小桌小桌",
        "嘿小桌",
        "你好小卓",
        "小卓小卓",
        "嘿小卓",
        "你好小周",
        "小周小周",
        "嘿小周",
        "你好小酌",
        "小酌小酌",
        "你好小洲",
        "小洲小洲",
        "你好小猪",
        "小猪小猪",
        "嘿小猪",
        "你好小左",
        "小左小左",
        "你好小作",
        "小作小作",
        "AI Desk",
        "嘿 AI Desk",
    ]

    private static let repeatedAddressPrefixes: [String] = [
        "你好小桌", "小桌小桌", "嘿小桌", "小桌",
        "你好小卓", "小卓小卓", "嘿小卓", "小卓",
        "你好小周", "小周小周", "嘿小周", "小周",
        "你好小酌", "小酌小酌", "小酌",
        "你好小洲", "小洲小洲", "小洲",
        "你好小猪", "小猪小猪", "嘿小猪", "小猪",
        "你好小左", "小左小左", "小左",
        "你好小作", "小作小作", "小作",
    ]

    private static let ignoredPunctuation: Set<Unicode.Scalar> = Set("，。！？、；：,.!?".unicodeScalars)

    static func resolveWakeWords(environment: [String: String]) -> [String] {
        guard let raw = environment["AI_DESK_WAKE_WORDS"] else {
            return defaultWakeWords
        }
        let separators = CharacterSet(charactersIn: ",，")
        var seen = Set<String>()
        var resolved: [String] = []
        for piece in raw.components(separatedBy: separators) {
            let cleaned = VoiceTextCleaner.clean(piece, maxLength: 64)
            guard !cleaned.isEmpty else { continue }
            let dedupeKey = cleaned.lowercased()
            if seen.insert(dedupeKey).inserted {
                resolved.append(cleaned)
            }
        }
        return resolved.isEmpty ? defaultWakeWords : resolved
    }

    static func combinedWakeWords(defaults: [String], custom: [String]) -> [String] {
        var seen = Set<String>()
        return (defaults + custom).filter {
            seen.insert($0.precomposedStringWithCanonicalMapping.lowercased()).inserted
        }
    }

    static func matchAddress(transcript: String, wakeWords: [String]) -> VoiceWakeMatch? {
        if let match = match(transcript: transcript, wakeWords: wakeWords) { return match }
        let normalized = normalizeWithIndices(transcript)
        guard normalized.prefix(2).map(\.char) == ["小", "桌"] else { return nil }
        let end = normalized[1].range.upperBound
        guard end == transcript.endIndex || normalizeWithIndices(String(transcript[end])).isEmpty else { return nil }
        return match(transcript: transcript, wakeWords: ["小桌"])
    }

    static func match(transcript: String, wakeWords: [String] = defaultWakeWords) -> VoiceWakeMatch? {
        let normalizedTranscript = normalizeWithIndices(transcript)
        guard !normalizedTranscript.isEmpty else { return nil }

        struct Candidate {
            let original: String
            let order: Int
            let normalized: [Character]
            let startsWithASCIIAlnum: Bool
            let endsWithASCIIAlnum: Bool
        }

        let candidates: [Candidate] = wakeWords.enumerated().compactMap { index, word in
            let trimmed = VoiceTextCleaner.clean(word, maxLength: 64)
            guard !trimmed.isEmpty else { return nil }
            let chars = normalizeWithIndices(trimmed).map(\.char)
            guard !chars.isEmpty else { return nil }
            return Candidate(
                original: trimmed,
                order: index,
                normalized: chars,
                startsWithASCIIAlnum: isASCIIAlnum(chars.first!),
                endsWithASCIIAlnum: isASCIIAlnum(chars.last!)
            )
        }

        guard !candidates.isEmpty else { return nil }

        var bestMatch: (startOffset: Int, length: Int, order: Int, word: String, originalEnd: String.Index)?

        let transcriptChars = normalizedTranscript.map(\.char)
        for candidate in candidates {
            let needle = candidate.normalized
            let needleLen = needle.count
            guard needleLen <= transcriptChars.count else { continue }

            var start = 0
            while start + needleLen <= transcriptChars.count {
                var matched = true
                for i in 0..<needleLen where transcriptChars[start + i] != needle[i] {
                    matched = false
                    break
                }
                if matched {
                    let originalStart = normalizedTranscript[start].range.lowerBound
                    let originalEnd = normalizedTranscript[start + needleLen - 1].range.upperBound

                    let leadingBoundaryOK = !candidate.startsWithASCIIAlnum || !hasPrecedingASCIIAlnum(in: transcript, before: originalStart)
                    let trailingBoundaryOK = !candidate.endsWithASCIIAlnum || !hasFollowingASCIIAlnum(in: transcript, at: originalEnd)

                    if leadingBoundaryOK && trailingBoundaryOK {
                        let isBetter: Bool
                        if let current = bestMatch {
                            if start != current.startOffset {
                                isBetter = start < current.startOffset
                            } else if needleLen != current.length {
                                isBetter = needleLen > current.length
                            } else {
                                isBetter = candidate.order < current.order
                            }
                        } else {
                            isBetter = true
                        }
                        if isBetter {
                            bestMatch = (start, needleLen, candidate.order, candidate.original, originalEnd)
                        }
                        break
                    }
                }
                start += 1
            }
        }

        guard let bestMatch else { return nil }
        let rawRemainder = String(transcript[bestMatch.originalEnd...])
        var remainder = stripLeadingPunctuationAndWhitespace(rawRemainder)
        // Strip repeated wake/homophone address prefixes (e.g. "你好小桌，小猪今天天气" -> "今天天气").
        var strippedPrefix = true
        while strippedPrefix && !remainder.isEmpty {
            strippedPrefix = false
            for prefix in repeatedAddressPrefixes {
                if remainder.hasPrefix(prefix) {
                    remainder = stripLeadingPunctuationAndWhitespace(String(remainder.dropFirst(prefix.count)))
                    strippedPrefix = true
                    break
                }
            }
        }
        return VoiceWakeMatch(matchedWord: bestMatch.word, remainder: remainder)
    }

    private struct NormalizedEntry {
        let char: Character
        let range: Range<String.Index>
    }

    private static func normalizeWithIndices(_ text: String) -> [NormalizedEntry] {
        var entries: [NormalizedEntry] = []
        entries.reserveCapacity(text.count)
        var index = text.startIndex
        while index < text.endIndex {
            let nextIndex = text.index(after: index)
            let char = text[index]
            let isIgnored = char.unicodeScalars.allSatisfy { scalar in
                CharacterSet.whitespacesAndNewlines.contains(scalar)
                    || ignoredPunctuation.contains(scalar)
                    || scalar.value <= 0x1F
                    || scalar.value == 0x7F
            }
            if !isIgnored {
                for lowerChar in String(char).lowercased() {
                    entries.append(NormalizedEntry(char: lowerChar, range: index..<nextIndex))
                }
            }
            index = nextIndex
        }
        return entries
    }

    private static func stripLeadingPunctuationAndWhitespace(_ text: String) -> String {
        var start = text.startIndex
        while start < text.endIndex {
            let char = text[start]
            let shouldStrip = char.unicodeScalars.allSatisfy { scalar in
                CharacterSet.whitespacesAndNewlines.contains(scalar)
                    || ignoredPunctuation.contains(scalar)
                    || scalar.value <= 0x1F
                    || scalar.value == 0x7F
            }
            if shouldStrip {
                start = text.index(after: start)
            } else {
                break
            }
        }
        return VoiceTextCleaner.clean(String(text[start...]))
    }

    private static func isASCIIAlnum(_ char: Character) -> Bool {
        guard char.unicodeScalars.count == 1, let scalar = char.unicodeScalars.first else {
            return false
        }
        let v = scalar.value
        return (v >= 48 && v <= 57) || (v >= 65 && v <= 90) || (v >= 97 && v <= 122)
    }

    private static func hasPrecedingASCIIAlnum(in text: String, before index: String.Index) -> Bool {
        guard index > text.startIndex else { return false }
        let prev = text.index(before: index)
        return isASCIIAlnum(text[prev])
    }

    private static func hasFollowingASCIIAlnum(in text: String, at index: String.Index) -> Bool {
        guard index < text.endIndex else { return false }
        return isASCIIAlnum(text[index])
    }
}

struct VoiceStateUpdateRequest: Codable, Equatable, Sendable {
    let state: VoiceLifecycleState
    let wakeWordEnabled: Bool
    let wakeWord: String
    let micPermission: VoicePermissionState
    let speechPermission: VoicePermissionState
    let inputDeviceName: String?
    let liveTranscript: String?
    let reason: String?

    enum CodingKeys: String, CodingKey {
        case state
        case wakeWordEnabled
        case wakeWord
        case micPermission
        case speechPermission
        case inputDeviceName
        case liveTranscript
        case reason
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(state, forKey: .state)
        try container.encode(wakeWordEnabled, forKey: .wakeWordEnabled)
        try container.encode(wakeWord, forKey: .wakeWord)
        try container.encode(micPermission, forKey: .micPermission)
        try container.encode(speechPermission, forKey: .speechPermission)
        // Encode explicit null when nil so the server clears stale values.
        try container.encode(inputDeviceName, forKey: .inputDeviceName)
        try container.encode(liveTranscript, forKey: .liveTranscript)
        try container.encodeIfPresent(reason, forKey: .reason)
    }
}

enum DeskRole: String, Codable, Equatable, Sendable {
    case resources
    case work
    case home
    case other
}

struct VoiceTurnPresentation: Codable, Equatable, Sendable {
    var role: DeskRole
}

struct VoiceTurnRecord: Equatable, Sendable {
    var presentation: VoiceTurnPresentation?
}

extension VoiceTurnRecord: Codable {
    private enum CodingKeys: String, CodingKey {
        case presentation
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        presentation = try? container.decodeIfPresent(VoiceTurnPresentation.self, forKey: .presentation)
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(presentation, forKey: .presentation)
    }
}

struct VoiceTurnRequest: Codable, Equatable, Sendable {
    let text: String
    let source: VoiceTriggerSource
}

struct VoicePanelCommand: Codable, Equatable, Sendable {
    let id: String?
    let mode: String
    let panelId: String?
    let issuedAt: String?

    init(id: String? = nil, mode: String, panelId: String? = nil, issuedAt: String? = nil) {
        self.id = id
        self.mode = mode
        self.panelId = panelId
        self.issuedAt = issuedAt
    }

    var deskPanelCommand: DeskPanelCommand? {
        switch mode {
        case "auto":
            return .setMode(.automatic)
        case "lock":
            guard let panelId, let panel = DeskRightPanel(rawValue: panelId) else {
                return nil
            }
            return .setMode(.locked(panel))
        case "next":
            return .next
        default:
            return nil
        }
    }
}

struct VoiceTurnResponse: Codable, Equatable, Sendable {
    let ok: Bool
    let replyText: String
    let speechText: String
    let panelCommand: VoicePanelCommand?
    let visionCommand: VisionCommandEvent?
    let reason: String?
    let roleVoice: String?
    let turn: VoiceTurnRecord?

    var playbackVoice: VoiceTurnPlaybackVoice {
        if roleVoice == "macos" { return .local }
        if let roleVoice, let edgeVoice = VoiceTtsVoice(rawValue: roleVoice) {
            return .edge(edgeVoice)
        }
        return .edge(nil)
    }
}

enum VoiceTurnPlaybackVoice: Equatable, Sendable {
    case local
    case edge(VoiceTtsVoice?)
}

struct VoiceTtsRequest: Codable, Equatable, Sendable {
    let text: String
    let voice: VoiceTtsVoice?
}

struct VoiceSettingsUpdateRequest: Codable, Equatable, Sendable {
    let ttsVoice: VoiceTtsVoice
}

struct VoiceSnapshotSummary: Decodable, Equatable, Sendable {
    let ttsVoice: VoiceTtsVoice?

    private enum CodingKeys: String, CodingKey {
        case ttsVoice
    }

    init(ttsVoice: VoiceTtsVoice?) {
        self.ttsVoice = ttsVoice
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        if let raw = try container.decodeIfPresent(String.self, forKey: .ttsVoice) {
            self.ttsVoice = VoiceTtsVoice(rawValue: raw)
        } else {
            self.ttsVoice = nil
        }
    }
}

struct VoiceConsoleWakeWords: Decodable, Sendable {
    let words: [String]
}

enum VoiceBridgeToken {
    static var defaultURL: URL {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".ai-desk", isDirectory: true)
            .appendingPathComponent("voice-bridge.token", isDirectory: false)
    }

    static func validate(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count == 64 else { return nil }
        let isHex = trimmed.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 48 && v <= 57) || (v >= 65 && v <= 70) || (v >= 97 && v <= 102)
        }
        return isHex ? trimmed : nil
    }

    static func load(from url: URL = defaultURL) -> String? {
        guard url.isFileURL else { return nil }
        let path = url.path
        guard !path.isEmpty, !path.contains("\0") else { return nil }

        let fd = open(path, O_RDONLY | O_NOFOLLOW)
        guard fd >= 0 else { return nil }
        defer { close(fd) }

        var st = stat()
        guard fstat(fd, &st) == 0 else { return nil }
        guard (st.st_mode & S_IFMT) == S_IFREG else { return nil }
        guard (st.st_mode & 0o777) == 0o600 else { return nil }
        guard st.st_uid == getuid() else { return nil }
        guard st.st_size > 0 && st.st_size <= 1024 else { return nil }

        let expectedLength = Int(st.st_size)
        var buffer = [UInt8](repeating: 0, count: expectedLength)
        var totalRead = 0
        while totalRead < expectedLength {
            let remaining = expectedLength - totalRead
            let count = buffer.withUnsafeMutableBytes { rawBuffer in
                guard let base = rawBuffer.baseAddress else { return -1 }
                return read(fd, base.advanced(by: totalRead), remaining)
            }
            if count < 0 {
                if errno == EINTR { continue }
                return nil
            }
            if count == 0 { break }
            totalRead += count
        }

        guard let text = String(bytes: buffer.prefix(totalRead), encoding: .utf8) else {
            return nil
        }
        return validate(text)
    }
}

enum VoiceAPIError: Error, Equatable, Sendable {
    case invalidEndpoint
    case invalidToken
    case emptyText
}

enum VoiceAPIRequestBuilder {
    static func endpointURL(
        origin: LoopbackOrigin,
        path: String,
        queryItems: [URLQueryItem]? = nil
    ) -> URL? {
        var components = URLComponents()
        components.scheme = "http"
        components.host = origin.host
        components.port = origin.port
        components.path = path
        if let queryItems, !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let url = components.url, origin.allowsNavigation(to: url) else {
            return nil
        }
        return url
    }

    static func stateRequest(
        origin: LoopbackOrigin,
        token: String,
        payload: VoiceStateUpdateRequest
    ) throws -> URLRequest {
        try makePostRequest(
            origin: origin,
            path: "/api/v1/voice/state",
            token: token,
            timeout: 5,
            body: JSONEncoder().encode(payload)
        )
    }

    static func turnRequest(
        origin: LoopbackOrigin,
        token: String,
        payload: VoiceTurnRequest
    ) throws -> URLRequest {
        let cleaned = VoiceTextCleaner.clean(payload.text)
        guard !cleaned.isEmpty else {
            throw VoiceAPIError.emptyText
        }
        let sanitized = VoiceTurnRequest(text: cleaned, source: payload.source)
        return try makePostRequest(
            origin: origin,
            path: "/api/v1/voice/turn",
            token: token,
            timeout: 35,
            body: JSONEncoder().encode(sanitized)
        )
    }

    static func buildTtsRequest(
        origin: LoopbackOrigin,
        text: String,
        voice: VoiceTtsVoice? = nil,
        token: String
    ) throws -> URLRequest {
        let cleaned = VoiceTextCleaner.clean(text, maxLength: 600)
        guard !cleaned.isEmpty else {
            throw VoiceAPIError.emptyText
        }
        let payload = VoiceTtsRequest(text: cleaned, voice: voice)
        var request = try makePostRequest(
            origin: origin,
            path: "/api/v1/voice/tts",
            token: token,
            timeout: 7.5,
            body: JSONEncoder().encode(payload)
        )
        request.setValue("audio/mpeg", forHTTPHeaderField: "Accept")
        return request
    }

    static func buildVoiceSettingsRequest(
        origin: LoopbackOrigin,
        voice: VoiceTtsVoice,
        token: String
    ) throws -> URLRequest {
        let payload = VoiceSettingsUpdateRequest(ttsVoice: voice)
        return try makePostRequest(
            origin: origin,
            path: "/api/v1/voice/settings",
            token: token,
            timeout: 5,
            body: JSONEncoder().encode(payload)
        )
    }

    static func buildConsoleWakeWordsRequest(origin: LoopbackOrigin) throws -> URLRequest {
        try makeGetRequest(
            origin: origin, path: "/api/v1/voice/wake-words", queryItems: nil, timeout: 1, accept: "application/json"
        )
    }

    static func buildVoiceSnapshotRequest(
        origin: LoopbackOrigin
    ) throws -> URLRequest {
        try makeGetRequest(
            origin: origin,
            path: "/api/v1/voice",
            queryItems: nil,
            timeout: 5,
            accept: "application/json"
        )
    }

    static func buildReminderListRequest(origin: LoopbackOrigin) throws -> URLRequest {
        try makeGetRequest(
            origin: origin,
            path: "/api/v1/voice/reminders",
            queryItems: nil,
            timeout: 1,
            accept: "application/json"
        )
    }

    static func buildReminderAckRequest(origin: LoopbackOrigin, reason: String, token: String) throws -> URLRequest {
        try makePostRequest(
            origin: origin,
            path: "/api/v1/voice/reminders/ack-all",
            token: token,
            timeout: 5,
            body: JSONEncoder().encode(["reason": reason])
        )
    }

    private static func makeGetRequest(
        origin: LoopbackOrigin,
        path: String,
        queryItems: [URLQueryItem]?,
        timeout: TimeInterval,
        accept: String
    ) throws -> URLRequest {
        guard let url = endpointURL(origin: origin, path: path, queryItems: queryItems) else {
            throw VoiceAPIError.invalidEndpoint
        }
        var request = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: timeout
        )
        request.httpMethod = "GET"
        request.setValue(accept, forHTTPHeaderField: "Accept")
        // Explicitly ensure no Origin header is sent by native desk-shell.
        request.setValue(nil, forHTTPHeaderField: "Origin")
        return request
    }

    private static func makePostRequest(
        origin: LoopbackOrigin,
        path: String,
        token: String,
        timeout: TimeInterval,
        body: Data
    ) throws -> URLRequest {
        guard let validToken = VoiceBridgeToken.validate(token) else {
            throw VoiceAPIError.invalidToken
        }
        guard let url = endpointURL(origin: origin, path: path) else {
            throw VoiceAPIError.invalidEndpoint
        }
        var request = URLRequest(
            url: url,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: timeout
        )
        request.httpMethod = "POST"
        request.httpBody = body
        request.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
        request.setValue("Bearer \(validToken)", forHTTPHeaderField: "Authorization")
        // Explicitly ensure no Origin header is sent by native desk-shell.
        request.setValue(nil, forHTTPHeaderField: "Origin")
        return request
    }
}

struct VoiceTranscriptDeduplicator: Sendable {
    private let windowSeconds: TimeInterval
    private var lastNormalizedText: String?
    private var lastSubmittedAt: Date?

    init(windowSeconds: TimeInterval = 3.0) {
        self.windowSeconds = windowSeconds
    }

    mutating func shouldSubmit(_ rawText: String, at now: Date) -> Bool {
        let cleaned = VoiceTextCleaner.clean(rawText)
        guard !cleaned.isEmpty else { return false }
        let normalized = Self.canonicalKey(cleaned)
        guard !normalized.isEmpty else { return false }

        if let lastNormalizedText,
           let lastSubmittedAt,
           lastNormalizedText == normalized,
           now.timeIntervalSince(lastSubmittedAt) >= 0,
           now.timeIntervalSince(lastSubmittedAt) < windowSeconds {
            return false
        }

        self.lastNormalizedText = normalized
        self.lastSubmittedAt = now
        return true
    }

    mutating func reset() {
        lastNormalizedText = nil
        lastSubmittedAt = nil
    }

    private static func canonicalKey(_ text: String) -> String {
        let ignored = Set("，。！？、；：,.!? ".unicodeScalars)
        return String(
            text.lowercased().unicodeScalars.filter { !ignored.contains($0) }
        )
    }
}

struct VoiceStandbyResolution: Equatable, Sendable {
    let state: VoiceLifecycleState
    let reason: String?
}

enum VoiceStatusResolver {
    static func canCapture(
        micPermission: VoicePermissionState,
        speechPermission: VoicePermissionState,
        recognizerAvailable: Bool
    ) -> Bool {
        micPermission == .granted && speechPermission == .granted && recognizerAvailable
    }

    static func resolveStandby(
        wakeWordEnabled: Bool,
        micPermission: VoicePermissionState,
        speechPermission: VoicePermissionState,
        recognizerAvailable: Bool,
        hasInputDevice: Bool = true
    ) -> VoiceStandbyResolution {
        if micPermission == .denied || speechPermission == .denied {
            let reason: String
            if micPermission == .denied && speechPermission == .denied {
                reason = "麦克风与语音识别权限被拒绝"
            } else if micPermission == .denied {
                reason = "麦克风权限被拒绝"
            } else {
                reason = "语音识别权限被拒绝"
            }
            return VoiceStandbyResolution(state: .unavailable, reason: reason)
        }
        if micPermission == .unavailable || speechPermission == .unavailable {
            return VoiceStandbyResolution(state: .unavailable, reason: "系统音频或语音权限不可用")
        }
        if micPermission == .notDetermined || speechPermission == .notDetermined {
            if !wakeWordEnabled {
                return VoiceStandbyResolution(state: .muted, reason: "已静音（尚未授权麦克风/语音识别）")
            }
            return VoiceStandbyResolution(state: .unavailable, reason: "等待麦克风与语音识别授权")
        }
        if !recognizerAvailable {
            return VoiceStandbyResolution(state: .unavailable, reason: "本地中文语音识别暂不可用")
        }
        if !wakeWordEnabled {
            return VoiceStandbyResolution(state: .muted, reason: nil)
        }
        if !hasInputDevice {
            return VoiceStandbyResolution(state: .unavailable, reason: "未检测到可用麦克风输入")
        }
        return VoiceStandbyResolution(state: .idle, reason: nil)
    }

    static func menuStatusTitle(
        state: VoiceLifecycleState,
        wakeWord: String,
        micPermission: VoicePermissionState,
        speechPermission: VoicePermissionState,
        reason: String?
    ) -> String {
        switch state {
        case .idle:
            return "状态：待命监听（\(wakeWord)）"
        case .listening:
            return "状态：正在聆听…"
        case .thinking:
            return "状态：思考中…"
        case .speaking:
            return "状态：正在播报…"
        case .muted:
            return "状态：已静音"
        case .unavailable:
            if micPermission == .notDetermined || speechPermission == .notDetermined {
                return "状态：等待麦克风授权"
            }
            if micPermission == .denied || speechPermission == .denied {
                return "状态：权限被拒绝"
            }
            if let reason, !reason.isEmpty {
                return "状态：不可用（\(reason)）"
            }
            return "状态：不可用"
        }
    }
}
