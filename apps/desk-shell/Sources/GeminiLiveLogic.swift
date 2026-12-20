import Foundation

enum GeminiLiveTriggerMatcher {
    private static let enterPhrases: Set<String> = [
        "开启实时对话", "打开实时对话", "进入实时对话", "实时对话模式",
        "开启实时多模态", "打开实时多模态", "进入实时多模态",
        "进入实时语音", "开启实时语音", "打开实时语音",
        "开启live", "打开live", "进入live", "进入live模式", "开启live模式", "打开live模式",
        "开启geminilive", "打开geminilive", "进入geminilive",
    ]
    private static let exitPhrases: Set<String> = [
        "退出实时对话", "结束实时对话", "退出实时模式", "退出live", "结束live",
        "退出实时语音", "结束实时语音", "退出实时多模态", "挂断", "结束通话",
    ]

    static func isEnterTrigger(_ text: String, wakeWords: [String] = VoiceWakeMatcher.defaultWakeWords) -> Bool {
        enterPhrases.contains(normalize(text, wakeWords: wakeWords))
    }

    static func isExitTrigger(_ text: String, wakeWords: [String] = VoiceWakeMatcher.defaultWakeWords) -> Bool {
        exitPhrases.contains(normalize(text, wakeWords: wakeWords))
    }

    private static func normalize(_ text: String, wakeWords: [String]) -> String {
        let command = VoiceWakeMatcher.matchAddress(
            transcript: text, wakeWords: wakeWords + ["小桌"], allowNonLeading: false
        )?.remainder ?? text
        return command.precomposedStringWithCompatibilityMapping.lowercased().unicodeScalars
            .filter { !CharacterSet.whitespacesAndNewlines.contains($0) && !CharacterSet.punctuationCharacters.contains($0) }
            .reduce(into: "") { $0.unicodeScalars.append($1) }
    }
}

struct GeminiLivePcm16Framer {
    static let sampleRate = 16_000
    static let frameBytes = 1_600
    static let maxPacketBytes = 16_000

    private var inputRate = 0.0
    private var inputIndex = 0
    private var outputIndex = 0
    private var previous: Float = 0
    private var frame = Data(capacity: frameBytes)

    /// The sample callback is synchronous, so audio tap memory never outlives its buffer.
    mutating func append(
        frameCount: Int, channelCount: Int, sampleRate: Double, gain: Float = 1,
        sample: (_ frame: Int, _ channel: Int) -> Float
    ) -> [Data] {
        guard frameCount > 0, channelCount > 0, sampleRate.isFinite, sampleRate >= 1 else { return [] }
        if inputRate != sampleRate {
            inputRate = sampleRate
            inputIndex = 0
            outputIndex = 0
        }

        var packets: [Data] = []
        for index in 0..<frameCount {
            var mono: Double = 0
            for channel in 0..<channelCount {
                let value = sample(index, channel)
                if value.isFinite { mono += Double(value) }
            }
            let current = Float(mono / Double(channelCount)) * gain
            if inputIndex == 0 { previous = current }

            // Compute phase from sample counts to avoid cumulative drift at 44.1 kHz.
            var position = Double(outputIndex) * inputRate / Double(Self.sampleRate)
            while position <= Double(inputIndex) {
                let fraction = Float(position - Double(inputIndex - 1))
                let interpolated = (1 - fraction) * previous + fraction * current
                appendSample(interpolated, packets: &packets)
                outputIndex += 1
                position = Double(outputIndex) * inputRate / Double(Self.sampleRate)
            }
            previous = current
            inputIndex += 1
        }
        return packets
    }

    private mutating func appendSample(_ value: Float, packets: inout [Data]) {
        let sample = value.isFinite ? min(max(value, -1), 1) : 0
        let scaled = (sample * (sample < 0 ? 32_768 : 32_767)).rounded()
        let bits = UInt16(bitPattern: Int16(scaled))
        frame.append(UInt8(truncatingIfNeeded: bits))
        frame.append(UInt8(bits >> 8))
        if frame.count == Self.frameBytes {
            packets.append(frame)
            frame = Data(capacity: Self.frameBytes)
        }
    }
}

enum GeminiLivePcm24Decoder {
    static let sampleRate = 24_000

    static func decode(_ base64: String) -> [Float] {
        guard let data = Data(base64Encoded: base64), !data.isEmpty, data.count.isMultiple(of: 2) else { return [] }
        return data.withUnsafeBytes { bytes in
            (0..<(bytes.count / 2)).map { index in
                let bits = UInt16(bytes[index * 2]) | (UInt16(bytes[index * 2 + 1]) << 8)
                return Float(Int16(bitPattern: bits)) / 32_768
            }
        }
    }
}

struct GeminiLiveDiagnostics: Equatable, Sendable {
    let voiceProcessingEnabled: Bool
    let chunksReceived: Int
    let underrunCount: Int
    let interruptCount: Int
}

/// Manages a jitter pre-buffer for streamed 24 kHz PCM playback on `AVAudioPlayerNode`
/// so WAN WebSocket arrival jitter does not cause micro-stutters between chunks.
struct GeminiLivePlaybackQueue {
    /// 200 ms @ 24 kHz absorbed before starting each assistant turn.
    static let initialPrebufferSamples = 4_800
    /// 120 ms @ 24 kHz absorbed after an unexpected mid-turn underrun.
    static let rebufferSamples = 2_880
    /// Upper bound before forcing playback of a short trailing/single-chunk turn.
    static let primeTimeoutMilliseconds = 260

    private(set) var isPlaying = false
    private(set) var queuedBuffers = 0
    private(set) var queuedSamples = 0
    private(set) var needsRebuffer = false
    private(set) var turnComplete = false
    private(set) var generation: UInt64 = 0
    private(set) var chunksReceived = 0
    private(set) var underrunCount = 0
    private(set) var interruptCount = 0

    /// Returns `true` when enough audio is buffered to start/resume playback immediately.
    mutating func enqueue(sampleCount: Int) -> Bool {
        guard sampleCount > 0 else { return false }
        turnComplete = false
        chunksReceived += 1
        queuedBuffers += 1
        queuedSamples += sampleCount
        if isPlaying { return false }
        let threshold = needsRebuffer ? Self.rebufferSamples : Self.initialPrebufferSamples
        if queuedSamples >= threshold {
            isPlaying = true
            needsRebuffer = false
            return true
        }
        return false
    }

    /// Forces playback start for short utterances (< 200 ms) when `turn_complete` or prime timeout fires.
    mutating func flushPending(markTurnComplete: Bool = false) -> Bool {
        if markTurnComplete { turnComplete = true }
        guard !isPlaying, queuedBuffers > 0 else { return false }
        isPlaying = true
        needsRebuffer = false
        return true
    }

    /// Returns `true` when the queue drained to zero and caller should pause playback until re-primed.
    mutating func bufferPlayed(sampleCount: Int, generation: UInt64) -> Bool {
        guard generation == self.generation else { return false }
        queuedBuffers = max(0, queuedBuffers - 1)
        queuedSamples = max(0, queuedSamples - sampleCount)
        if queuedBuffers == 0, isPlaying {
            isPlaying = false
            if !turnComplete {
                underrunCount += 1
                needsRebuffer = true
            } else {
                needsRebuffer = false
            }
            return true
        }
        return false
    }

    /// Flushes playback state on barge-in interruption and advances generation to discard stale callbacks.
    @discardableResult
    mutating func resetForInterrupt() -> UInt64 {
        interruptCount += 1
        generation &+= 1
        isPlaying = false
        queuedBuffers = 0
        queuedSamples = 0
        needsRebuffer = false
        turnComplete = false
        return generation
    }

    mutating func resetSession() {
        generation &+= 1
        isPlaying = false
        queuedBuffers = 0
        queuedSamples = 0
        needsRebuffer = false
        turnComplete = false
        chunksReceived = 0
        underrunCount = 0
        interruptCount = 0
    }
}

enum GeminiLiveStateMachine {
    static let enteredAnnouncement = "已进入实时对话"

    enum CloseReason: String, Encodable, Sendable {
        case userHangup = "user_hangup"
        case sleep, unmount
        case voiceExit = "voice_exit"
        case startFailed = "start_failed"
        case clientClosed = "client_closed"
    }

    enum End: Equatable, Sendable {
        case local(CloseReason)
        case server(String)
        case disconnected, microphonePermission, microphoneUnavailable, bridgeUnavailable, invalidResponse

        var closeReason: CloseReason {
            switch self {
            case .local(let reason): reason
            case .server, .disconnected: .clientClosed
            case .microphonePermission, .microphoneUnavailable, .bridgeUnavailable, .invalidResponse: .startFailed
            }
        }

        var notice: String? {
            switch self {
            case .microphonePermission: "实时对话需要麦克风权限。"
            case .microphoneUnavailable: "实时对话无法启动麦克风或扬声器。"
            case .bridgeUnavailable: "实时对话无法连接 AI Desk 服务。"
            case .invalidResponse, .disconnected: "实时对话连接已中断。"
            case .server("live_not_configured"): "请先在控制台配置 Gemini Live 密钥。"
            case .server("live_disabled"): "请先在控制台启用 Gemini Live。"
            case .server("live_capacity_full"): "已有实时对话正在进行。"
            case .server("live_budget_exceeded"), .server("budget_exceeded"): "实时对话已达到今日额度。"
            case .server("idle_timeout"): "实时对话因静默已结束。"
            case .server("session_limit"): "实时对话已达到本次时长上限。"
            case .server("user_hangup"), .server("voice_exit"), .server("closed_by_admin"), .server("upstream_closed"), .local: nil
            case .server: "实时对话暂时不可用。"
            }
        }

        var exitAnnouncement: String? {
            switch self {
            case .local(.sleep), .local(.unmount):
                nil
            case .local(.userHangup), .local(.voiceExit), .server("user_hangup"), .server("voice_exit"),
                 .server("closed_by_admin"), .server("upstream_closed"):
                "已退出实时对话"
            case .server("idle_timeout"):
                "长时间未说话，已退出实时对话"
            case .server("session_limit"):
                "已达到时长上限，已退出实时对话"
            case .server("live_budget_exceeded"), .server("budget_exceeded"):
                "今日额度已用完，已退出实时对话"
            default:
                notice ?? "已退出实时对话"
            }
        }
    }

    struct Lifecycle {
        enum Phase: Equatable {
            case idle, starting(UUID), active(UUID), stopping(UUID)
        }

        private(set) var phase: Phase = .idle
        private(set) var playbackGeneration: UInt64 = 0

        mutating func start() -> UUID? {
            guard phase == .idle else { return nil }
            let id = UUID()
            phase = .starting(id)
            return id
        }

        func isRunning(_ id: UUID) -> Bool {
            phase == .starting(id) || phase == .active(id)
        }

        mutating func ready(_ id: UUID) -> Bool {
            guard phase == .starting(id) else { return false }
            phase = .active(id)
            return true
        }

        mutating func stop() -> UUID? {
            switch phase {
            case .starting(let id), .active(let id):
                phase = .stopping(id)
                interruptPlayback()
                return id
            case .idle, .stopping: return nil
            }
        }

        mutating func finish(_ id: UUID) -> Bool {
            guard phase == .stopping(id) else { return false }
            phase = .idle
            return true
        }

        @discardableResult
        mutating func interruptPlayback() -> UInt64 {
            playbackGeneration &+= 1
            return playbackGeneration
        }
    }
}

enum GeminiLiveWireCodec {
    struct Limits: Decodable, Equatable, Sendable {
        let maxSessionSeconds: Int
        let idleTimeoutSeconds: Int
        let maxVideoFps: Int
        let maxVideoFrameBytes: Int
        let heartbeatIntervalMs: Int
    }

    struct CreateRequest: Encodable {
        let profile = "desktop_voice"
        let videoMode = "none"
    }

    struct CreateResponse: Decodable, Sendable {
        let ok: Bool
        let liveSessionId: UUID?
        let wsPath: String?
        let wsUrl: String?
        let expiresAt: String?
        let limits: Limits?
        let model: String?
        let voiceName: String?
        let reason: String?

        func socketURL(origin: LoopbackOrigin, id: UUID) -> URL? {
            guard let endpoint = wsPath ?? wsUrl,
                  let raw = URLComponents(string: endpoint, encodingInvalidCharacters: false),
                  raw.path == "/api/v1/live/ws",
                  raw.user == nil, raw.password == nil, raw.fragment == nil,
                  let query = raw.queryItems, query.count == 1, query[0].name == "sessionId",
                  let value = query[0].value, UUID(uuidString: value) == id else { return nil }

            if raw.scheme != nil || raw.host != nil {
                guard raw.scheme == "ws", raw.host == origin.host, (raw.port ?? 80) == origin.port else { return nil }
            }

            var trusted = URLComponents()
            trusted.scheme = "ws"
            trusted.host = origin.host
            trusted.port = origin.port
            trusted.path = "/api/v1/live/ws"
            trusted.queryItems = [URLQueryItem(name: "sessionId", value: id.uuidString.lowercased())]
            return trusted.url
        }
    }

    struct CloseRequest: Encodable {
        let reason: GeminiLiveStateMachine.CloseReason
    }

    enum ClientMessage {
        case audio(Data), ping(Int64), close(GeminiLiveStateMachine.CloseReason)
    }

    private struct Upload: Encodable {
        let kind = "audio_pcm16"
        let dataBase64: String
        let sampleRate = GeminiLivePcm16Framer.sampleRate
    }

    private struct Ping: Encodable {
        let kind = "ping"
        let ts: Int64
    }

    private struct Close: Encodable {
        let kind = "close"
        let reason: GeminiLiveStateMachine.CloseReason
    }

    static func encode(_ message: ClientMessage) throws -> String {
        let encoder = JSONEncoder()
        let data: Data
        switch message {
        case .audio(let pcm):
            guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= GeminiLivePcm16Framer.maxPacketBytes else {
                throw WireError.invalidAudio
            }
            data = try encoder.encode(Upload(dataBase64: pcm.base64EncodedString()))
        case .ping(let timestamp): data = try encoder.encode(Ping(ts: timestamp))
        case .close(let reason): data = try encoder.encode(Close(reason: reason))
        }
        return String(decoding: data, as: UTF8.self)
    }

    struct Ready: Decodable, Equatable {
        let liveSessionId: UUID
        let model: String
        let voiceName: String
        let limits: Limits
        let expiresAt: String
    }

    struct Audio: Decodable, Equatable {
        let dataBase64: String
        let sampleRate: Int
    }

    struct Transcript: Decodable, Equatable {
        enum Role: String, Decodable { case user, assistant }
        let role: Role
        let text: String
        let final: Bool?
    }

    struct ToolStatus: Decodable, Equatable {
        enum State: String, Decodable { case running, done, cancelled, failed }
        let toolName: String
        let label: String
        let state: State
    }

    struct Usage: Decodable, Equatable {
        let audioSeconds: Double
        let videoFrames: Int
        let totalTokens: Int
        let estimatedCostUsd: Double
        let remainingBudgetUsd: Double
        let remainingTokens: Int?
    }

    struct Warning: Decodable, Equatable {
        let code: String
        let message: String
        let remainingSec: Int?
    }

    struct Closed: Decodable, Equatable {
        let reason: String
        let message: String?
        let totalTokens: Int
        let estimatedCostUsd: Double
    }

    struct ServerError: Decodable, Equatable {
        let code: String
        let message: String
        let fatal: Bool?
    }

    private enum WireError: Error { case invalidAudio, invalidKind }

    enum ServerMessage: Decodable, Equatable {
        case ready(Ready), audio(Audio), interrupted, turnComplete, transcript(Transcript)
        case toolStatus(ToolStatus), usage(Usage), warning(Warning), closed(Closed), error(ServerError), pong(Int64)

        private enum Key: String, CodingKey { case kind, ts }

        init(from decoder: Decoder) throws {
            let header = try decoder.container(keyedBy: Key.self)
            switch try header.decode(String.self, forKey: .kind) {
            case "ready": self = .ready(try Ready(from: decoder))
            case "audio_pcm24":
                let audio = try Audio(from: decoder)
                guard audio.sampleRate == GeminiLivePcm24Decoder.sampleRate else { throw WireError.invalidAudio }
                self = .audio(audio)
            case "interrupted": self = .interrupted
            case "turn_complete": self = .turnComplete
            case "transcript": self = .transcript(try Transcript(from: decoder))
            case "tool_status": self = .toolStatus(try ToolStatus(from: decoder))
            case "usage": self = .usage(try Usage(from: decoder))
            case "warning": self = .warning(try Warning(from: decoder))
            case "closed": self = .closed(try Closed(from: decoder))
            case "error": self = .error(try ServerError(from: decoder))
            case "pong": self = .pong(try header.decode(Int64.self, forKey: .ts))
            default: throw WireError.invalidKind
            }
        }
    }
}
