import AVFoundation
import AudioToolbox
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
    case pad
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
    static let completeQuestionSubmitSeconds: TimeInterval = 0.95
    static let silenceSubmitSeconds: TimeInterval = 1.55
    static let shortFragmentSubmitSeconds: TimeInterval = 2.0
    static let noSpeechTimeoutSeconds: TimeInterval = 8.0
    static let followUpListeningSeconds: TimeInterval = 8
    static let maxListeningSeconds: TimeInterval = 25.0
    static let wakeRolloverSeconds: TimeInterval = 45.0
    static let wakeCommandGraceMilliseconds = 280
    static let wakeSpeechExtendMilliseconds = 240
    static let wakeSpeechMaxExtensions = 3
    static let postReminderEchoGuardMilliseconds: Int = 200
    static let postWakeFeedbackEchoGuardMilliseconds = 120
    static let postSpeechEchoGuardMilliseconds: Int = 180
    static let normalRestartDelayMilliseconds: Int = 20
    static let preRollMaxSeconds: TimeInterval = 0.65
    static let transcriptThrottleMilliseconds = 250
    static let playbackCommandSettleMilliseconds = 300
    static let playbackPauseLimitSeconds = 60

    static func submissionDelay(for text: String) -> TimeInterval {
        let cleaned = VoiceTextCleaner.clean(text).trimmingCharacters(in: .punctuationCharacters)
        if cleaned.count <= 2 { return shortFragmentSubmitSeconds }
        if text.hasSuffix("？") || text.hasSuffix("?")
            || cleaned.range(of: #"(?:(?:多少|几)(?:度|点|个|台|次|条|分钟|秒)|怎么样|在哪里|在哪儿|是什么|了吗|了吗呢|对不对|好不好)$"#,
                             options: .regularExpression) != nil {
            return completeQuestionSubmitSeconds
        }
        return silenceSubmitSeconds
    }
}

enum VoiceSpeechHints {
    static let domainContextualStrings: [String] = [
        "感知", "书桌感知", "开启感知", "打开感知", "关闭感知", "视觉感知",
        "校准坐姿", "校验坐姿", "坐姿", "写作业模式", "电脑模式", "飞书推送",
        "客厅空调", "除湿", "制冷", "制热", "灯光", "窗帘", "智能家居",
        "闹钟", "提醒", "取消闹钟", "停止响铃", "备忘", "记住", "晓晓", "云希",
        "模型用量", "主机指标", "开启实时对话", "开启实时多模态", "进入实时语音", "开启 Live",
    ]
}

/// Edge responses may contain over a second of digital silence. Keep both the
/// encoded bytes and decoded PCM in memory, and leave unrecognised audio alone.
enum VoiceAudioSilenceTrimmer {
    private static let maxBytes = 8 * 1_024 * 1_024
    private static let maxSeconds = 45

    static func trimmedWAV(
        samples: [Int16], sampleRate: Int, channelCount: Int, leadPaddingMs: Int, trailPaddingMs: Int
    ) -> Data? {
        guard (8_000...192_000).contains(sampleRate), (1...2).contains(channelCount),
              samples.count <= maxBytes / 2, samples.count.isMultiple(of: channelCount),
              (0...45_000).contains(leadPaddingMs), (0...45_000).contains(trailPaddingMs) else { return nil }
        let frames = samples.count / channelCount
        let window = sampleRate / 100
        guard frames >= window, frames <= sampleRate * maxSeconds else { return nil }

        // Compare mean square to an RMS of 64 (~ -54 dBFS). Scan from both ends
        // on the same 10 ms grid so internal pauses and quiet consonants survive.
        func isActive(_ start: Int) -> Bool {
            let lower = start * channelCount
            let upper = min(start + window, frames) * channelCount
            var energy: Int64 = 0
            for index in lower..<upper {
                let sample = Int64(samples[index])
                energy += sample * sample
            }
            return energy >= Int64(upper - lower) * 64 * 64
        }
        guard let first = stride(from: 0, to: frames, by: window).first(where: isActive),
              let last = stride(from: (frames - 1) / window * window, through: first, by: -window)
                .first(where: isActive) else { return nil }
        let start = max(0, first - sampleRate * leadPaddingMs / 1_000)
        let speechEnd = min(frames, last + window)
        let end = min(frames, speechEnd + sampleRate * trailPaddingMs / 1_000)
        guard (start + frames - end) * 1_000 >= sampleRate * 40 else { return nil }

        var pcm = Array(samples[(start * channelCount)..<(end * channelCount)])
        // Only fade the retained tail, never attenuate a word that ends at EOF.
        let fade = min(end - speechEnd, sampleRate * 15 / 1_000)
        for offset in 0..<fade {
            for channel in 0..<channelCount {
                let index = pcm.count - (offset + 1) * channelCount + channel
                pcm[index] = Int16(Int(pcm[index]) * offset / fade)
            }
        }
        return encodeWAV(pcm, sampleRate: sampleRate, channelCount: channelCount)
    }

    private static func encodeWAV(_ pcm: [Int16], sampleRate: Int, channelCount: Int) -> Data {
        let size = pcm.count * 2
        var data = Data(capacity: 44 + size)
        func write<T: FixedWidthInteger>(_ value: T) {
            withUnsafeBytes(of: value.littleEndian) { data.append(contentsOf: $0) }
        }
        data.append(contentsOf: "RIFF".utf8)
        write(UInt32(36 + size))
        data.append(contentsOf: "WAVEfmt ".utf8)
        write(UInt32(16))
        write(UInt16(1))
        write(UInt16(channelCount))
        write(UInt32(sampleRate))
        write(UInt32(sampleRate * channelCount * 2))
        write(UInt16(channelCount * 2))
        write(UInt16(16))
        data.append(contentsOf: "data".utf8)
        write(UInt32(size))
        // Both supported macOS architectures use little-endian PCM.
        pcm.withUnsafeBytes { data.append(contentsOf: $0) }
        return data
    }

    private struct MemoryAudioSource {
        let baseAddress: UnsafeRawPointer
        let count: Int
    }

    static func trimmedWAV(encoded: Data, leadPaddingMs: Int, trailPaddingMs: Int) -> Data? {
        guard !encoded.isEmpty, encoded.count <= maxBytes else { return nil }
        return encoded.withUnsafeBytes { rawBuffer -> Data? in
            guard let baseAddress = rawBuffer.baseAddress else { return nil }
            var source = MemoryAudioSource(baseAddress: baseAddress, count: rawBuffer.count)
            return withUnsafePointer(to: &source) { sourcePtr -> Data? in
                var fileID: AudioFileID?
                let status = AudioFileOpenWithCallbacks(
                    UnsafeMutableRawPointer(mutating: sourcePtr),
                    { context, position, count, destination, actual in
                        let src = context.assumingMemoryBound(to: MemoryAudioSource.self).pointee
                        actual.pointee = 0
                        guard position >= 0 else { return kAudioFilePositionError }
                        guard position < src.count else { return noErr }
                        let length = min(Int(count), src.count - Int(position))
                        memcpy(destination, src.baseAddress.advanced(by: Int(position)), length)
                        actual.pointee = UInt32(length)
                        return noErr
                    }, nil,
                    { context in Int64(context.assumingMemoryBound(to: MemoryAudioSource.self).pointee.count) },
                    nil, 0, &fileID
                )
                guard status == noErr, let fileID else { return nil }
                defer { AudioFileClose(fileID) }
                var wrapped: ExtAudioFileRef?
                guard ExtAudioFileWrapAudioFileID(fileID, false, &wrapped) == noErr, let wrapped else { return nil }
                defer { ExtAudioFileDispose(wrapped) }

                var format = AudioStreamBasicDescription()
                let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
                var size = formatSize
                guard ExtAudioFileGetProperty(wrapped, kExtAudioFileProperty_FileDataFormat, &size, &format) == noErr,
                      (8_000...192_000).contains(format.mSampleRate), format.mSampleRate.rounded() == format.mSampleRate,
                      (1...2).contains(format.mChannelsPerFrame) else { return nil }
                let channels = Int(format.mChannelsPerFrame)
                let rate = Int(format.mSampleRate)
                let frameBytes = UInt32(channels * 2)
                var client = AudioStreamBasicDescription(
                    mSampleRate: format.mSampleRate, mFormatID: kAudioFormatLinearPCM,
                    mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
                    mBytesPerPacket: frameBytes, mFramesPerPacket: 1, mBytesPerFrame: frameBytes,
                    mChannelsPerFrame: format.mChannelsPerFrame, mBitsPerChannel: 16, mReserved: 0
                )
                guard ExtAudioFileSetProperty(wrapped, kExtAudioFileProperty_ClientDataFormat, formatSize, &client) == noErr
                else { return nil }

                // Bound actual decoded output even when compressed file length metadata is inaccurate.
                let limit = min(maxBytes / 2, rate * maxSeconds * channels)
                var samples = [Int16]()
                var chunk = [Int16](repeating: 0, count: 4_096 * channels)
                while true {
                    var frames: UInt32 = 4_096
                    let result = chunk.withUnsafeMutableBytes { buffer in
                        var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
                            mNumberChannels: format.mChannelsPerFrame, mDataByteSize: UInt32(buffer.count),
                            mData: buffer.baseAddress
                        ))
                        return ExtAudioFileRead(wrapped, &frames, &list)
                    }
                    guard result == noErr, frames <= 4_096 else { return nil }
                    if frames == 0 { break }
                    let count = Int(frames) * channels
                    guard samples.count + count <= limit else { return nil }
                    samples.append(contentsOf: chunk.prefix(count))
                }
                return trimmedWAV(samples: samples, sampleRate: rate, channelCount: channels,
                                  leadPaddingMs: leadPaddingMs, trailPaddingMs: trailPaddingMs)
            }
        }
    }
}

enum VoicePostPlaybackGuardState: Equatable, Sendable {
    case inactive, waitingForVoice, voiceDetected
}

enum VoiceFollowUpAudio {
    static let echoGuardSeconds = Double(VoiceEndpointTimings.postSpeechEchoGuardMilliseconds) / 1_000

    static func guardState(guardHostTime: UInt64, heardAfterGuard: Bool) -> VoicePostPlaybackGuardState {
        guard guardHostTime > 0 else { return .inactive }
        return heardAfterGuard ? .voiceDetected : .waitingForVoice
    }

    static func filterPostPlaybackTranscript(
        _ transcript: String?,
        tail: String?,
        guardState: VoicePostPlaybackGuardState,
        segments: [(text: String, range: NSRange, start: TimeInterval, duration: TimeInterval)],
        guardSeconds: TimeInterval = echoGuardSeconds
    ) -> (transcript: String?, blockedByPlayback: Bool, postPlaybackVoice: Bool?) {
        guard let tail, let transcript, !transcript.isEmpty, guardState != .inactive else {
            return (transcript, false, nil)
        }
        guard guardState == .voiceDetected else { return (nil, true, false) }
        let filtered = removePlaybackEcho(from: transcript, tail: tail, segments: segments, guardSeconds: guardSeconds)
        return (filtered, filtered == nil, true)
    }

    static func skippedFrames(gapNanoseconds: UInt64, sampleRate: Double, frameCount: Int) -> Int {
        guard sampleRate.isFinite, sampleRate > 0, frameCount > 0 else { return frameCount }
        let frames = (Double(gapNanoseconds) * sampleRate / 1_000_000_000).rounded(.up)
        return frames >= Double(frameCount) ? frameCount : Int(frames)
    }

    static func removePlaybackEcho(
        from transcript: String,
        tail: String,
        segments: [(text: String, range: NSRange, start: TimeInterval, duration: TimeInterval)],
        guardSeconds: TimeInterval
    ) -> String? {
        func compact(_ text: String) -> String {
            text.precomposedStringWithCompatibilityMapping.lowercased().filter { $0.isLetter || $0.isNumber }
        }
        let echo = String(compact(tail).suffix(4))
        let candidate = compact(transcript)
        guard !echo.isEmpty, !candidate.isEmpty else { return transcript }

        func matchesTail(_ text: String) -> Bool {
            text.count >= 2 && echo.hasSuffix(text)
        }
        var opening = ""
        var echoEnd: String.Index?
        for segment in segments {
            guard segment.start.isFinite, segment.duration > 0, segment.duration.isFinite,
                  segment.start >= 0, segment.start + segment.duration <= guardSeconds,
                  let range = Range(segment.range, in: transcript) else { break }
            opening += compact(segment.text)
            guard echo.contains(opening) else { break }
            if matchesTail(opening) { echoEnd = range.upperBound }
        }
        if let echoEnd {
            let remainder = VoiceTextCleaner.clean(String(transcript[echoEnd...]))
                .trimmingCharacters(in: .punctuationCharacters.union(.whitespacesAndNewlines))
            return remainder.isEmpty ? nil : remainder
        }
        // Some partial results have no usable timestamps. Hold an exact echo until ASR
        // supplies timing or more text, but leave a user's differing opening intact.
        let hasTimedSpeech = segments.contains { $0.start.isFinite && $0.start >= 0 && $0.duration > 0 && $0.duration.isFinite }
        return !hasTimedSpeech && matchesTail(candidate) ? nil : transcript
    }

    static func copyPCMBuffer(_ source: AVAudioPCMBuffer, dropping skipped: Int = 0) -> AVAudioPCMBuffer? {
        let sourceFrames = Int(source.frameLength)
        guard skipped >= 0, skipped < sourceFrames else { return nil }
        let kept = sourceFrames - skipped
        guard let copy = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: AVAudioFrameCount(kept)) else { return nil }
        copy.frameLength = AVAudioFrameCount(kept)
        let sourceBuffers = UnsafeMutableAudioBufferListPointer(source.mutableAudioBufferList)
        let targetBuffers = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        guard sourceBuffers.count == targetBuffers.count, !sourceBuffers.isEmpty else { return nil }
        for index in sourceBuffers.indices {
            let sourceBytes = Int(sourceBuffers[index].mDataByteSize)
            guard sourceBytes > 0, sourceBytes.isMultiple(of: sourceFrames) else { return nil }
            let bytesPerFrame = sourceBytes / sourceFrames
            let copiedBytes = kept * bytesPerFrame
            guard copiedBytes == Int(targetBuffers[index].mDataByteSize),
                  let sourceData = sourceBuffers[index].mData,
                  let targetData = targetBuffers[index].mData else { return nil }
            memcpy(targetData, sourceData.advanced(by: skipped * bytesPerFrame), copiedBytes)
        }
        return copy
    }
}

struct VoicePreRollQueue<Element> {
    private struct Entry {
        let element: Element
        let duration: TimeInterval
        let capturedAt: ContinuousClock.Instant
    }

    let maxDuration: TimeInterval
    private(set) var isEnabled = true
    private var entries: [Entry] = []
    private(set) var totalDuration: TimeInterval = 0

    init(maxDuration: TimeInterval = VoiceEndpointTimings.preRollMaxSeconds) {
        self.maxDuration = max(0, maxDuration)
    }

    mutating func setEnabled(_ enabled: Bool, clearWhenDisabled: Bool = true) {
        isEnabled = enabled
        if !enabled && clearWhenDisabled {
            clear()
        }
    }

    mutating func append(
        _ element: Element,
        duration: TimeInterval,
        capturedAt: ContinuousClock.Instant = .now
    ) {
        guard isEnabled, maxDuration > 0, duration.isFinite, duration > 0 else { return }
        entries.append(Entry(element: element, duration: duration, capturedAt: capturedAt))
        totalDuration += duration
        while entries.count > 1 && totalDuration > maxDuration {
            totalDuration -= entries.removeFirst().duration
        }
        if totalDuration < 0 { totalDuration = 0 }
    }

    mutating func drain(
        maxAge: Duration? = nil,
        notBefore: ContinuousClock.Instant? = nil,
        now: ContinuousClock.Instant = .now
    ) -> [Element] {
        guard !entries.isEmpty else { return [] }
        let items = entries.compactMap { entry -> Element? in
            if let notBefore, entry.capturedAt < notBefore { return nil }
            if let maxAge, entry.capturedAt.duration(to: now) > maxAge { return nil }
            return entry.element
        }
        clear()
        return items
    }

    mutating func clear() {
        entries.removeAll(keepingCapacity: true)
        totalDuration = 0
    }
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
    case takeTurn

    private static let takeTurnAddresses = ["小桌", "小桌请", "小桌你", "小桌请你", "小桌你请"]
    private static let phrases: [String: Self] = [
        "闭嘴": .stop, "马上闭嘴": .stop, "立即闭嘴": .stop, "先闭嘴": .stop,
        "停": .stop, "停止说话": .stop, "停止播报": .stop, "别说": .stop, "别说了": .stop, "不要再说了": .stop,
        "退下": .stop, "先退下": .stop, "结束对话": .stop, "结束聊天": .stop, "停止对话": .stop,
        "关闭对话": .stop, "退出对话": .stop, "取消对话": .stop,
        "暂停": .pause, "暂停一下": .pause, "暂停说话": .pause, "暂停播报": .pause, "暂停回复": .pause, "暂停回复说话": .pause,
        "继续": .resume, "继续说": .resume, "继续说话": .resume, "继续播报": .resume, "恢复播报": .resume,
        "听我说": .takeTurn, "让我说": .takeTurn, "我来说": .takeTurn,
    ]
    private static let takeTurnPhrases = phrases.compactMap { $0.value == .takeTurn ? $0.key : nil }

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

    static func match(_ transcript: String, audibleText: String = "", replyText: String = "") -> Self? {
        let compactText = compact(transcript)
        let startsWithGreeting = compactText.hasPrefix("你好")
        let normalized = startsWithGreeting ? String(compactText.dropFirst(2)) : compactText
        guard normalized.hasPrefix("小桌") else { return nil }
        var command = String(normalized.dropFirst(2))
        if command.hasPrefix("请") || command.hasPrefix("你") { command.removeFirst() }
        if command.hasSuffix("吧") { command.removeLast() }
        guard let match = phrases[command], !compact(audibleText).contains(normalized) else { return nil }
        if startsWithGreeting && match != .takeTurn { return nil }
        // The user can ask about the interruption itself. Its spoken examples must not interrupt it.
        if match == .takeTurn && replyMentionsTakeTurn(replyText) { return nil }
        return match
    }

    static func replyMentionsTakeTurn(_ replyText: String) -> Bool {
        let fullReply = compact(replyText)
        return takeTurnAddresses.contains { address in
            takeTurnPhrases.contains { fullReply.contains(address + $0) }
        }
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
    case ready = "我在，请说"

    // Index 1 in the server's fixed WAKE_PHRASES table.
    static let readyAudioIndex = 1

    private static let trailingSayCompounds: Set<Character> = [
        "明", "话", "法", "服", "教", "笑", "谎", "唱", "书", "道",
    ]
    private static let standaloneLeadingWordsAfterSay: [String] = [
        "明天", "明早", "明晚", "明日", "明年",
    ]

    func commandText(from transcript: String) -> String {
        let ignored = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
        func compact(_ value: String) -> String {
            String(String.UnicodeScalarView(value.unicodeScalars.filter { !ignored.contains($0) }))
        }
        let text = VoiceTextCleaner.clean(transcript)
        let prompt = compact(rawValue)
        let compactText = compact(text)
        guard !compactText.isEmpty else { return "" }
        func isEchoFragment(_ value: Substring) -> Bool {
            value.isEmpty || value == "我" || (value.count >= 2 && prompt.contains(value))
        }
        // Suppress incremental/truncated echoes of "我在请说" (including "在请", "在请说", "请说"),
        // without erasing single opening user characters ("请"/"说"/"在").
        if isEchoFragment(compactText[...]) {
            return ""
        }
        var tail = compactText[...]
        var strippedCount = 0
        while tail.hasPrefix(prompt) {
            let afterPrompt = tail.dropFirst(prompt.count)
            // Keep phrases like "我在，请说明原因" intact when "说" merges directly into a compound word without separator,
            // while still stripping before standalone words like "明天/明早..." ("我在请说明天早上八点...").
            if let nextChar = afterPrompt.first,
               Self.trailingSayCompounds.contains(nextChar),
               !Self.standaloneLeadingWordsAfterSay.contains(where: { afterPrompt.hasPrefix($0) }) {
                let candidateOffset = Self.scalarOffset(in: text, afterNonIgnoredCount: strippedCount + prompt.count, ignored: ignored)
                let hadSeparatorBeforeNext = candidateOffset < text.unicodeScalars.endIndex
                    && ignored.contains(text.unicodeScalars[candidateOffset])
                if !hadSeparatorBeforeNext {
                    break
                }
            }
            tail = afterPrompt
            strippedCount += prompt.count
        }
        if isEchoFragment(tail) {
            return ""
        }
        guard strippedCount > 0 else { return text }
        let offset = Self.scalarOffset(in: text, afterNonIgnoredCount: strippedCount, ignored: ignored)
        return String(text.unicodeScalars[offset...]).trimmingCharacters(in: ignored)
    }

    private static func scalarOffset(
        in text: String, afterNonIgnoredCount count: Int, ignored: CharacterSet
    ) -> String.UnicodeScalarView.Index {
        var remaining = count
        var offset = text.unicodeScalars.startIndex
        while remaining > 0 && offset < text.unicodeScalars.endIndex {
            if !ignored.contains(text.unicodeScalars[offset]) { remaining -= 1 }
            text.unicodeScalars.formIndex(after: &offset)
        }
        return offset
    }
}

struct VoiceWakeExchange {
    private(set) var quietDeadline: ContinuousClock.Instant
    private(set) var command: String?
    private(set) var acknowledged = false

    init(startedAt: ContinuousClock.Instant = .now) {
        quietDeadline = startedAt.advanced(by: .seconds(VoiceEndpointTimings.noSpeechTimeoutSeconds))
    }

    mutating func extendQuietDeadline(from now: ContinuousClock.Instant = .now) {
        guard acknowledged, command == nil else { return }
        quietDeadline = max(quietDeadline, now.advanced(by: .seconds(VoiceEndpointTimings.noSpeechTimeoutSeconds)))
    }

    mutating func revise(transcript: String?, wakeMatch: VoiceWakeMatch?, includesAcceptedWake: Bool = false) {
        guard let transcript else { return }
        let remainder = wakeMatch?.remainder ?? transcript
        let text = VoiceTextCleaner.clean(includesAcceptedWake
            ? VoiceWakeMatcher.stripAddressRevisionPrefix(remainder) : remainder)
        let candidate = acknowledged ? VoiceWakeFeedback.ready.commandText(from: text) : text
        // Each ASR result replaces the previous hypothesis, even when the new result is empty.
        command = VoiceTextCleaner.isNoiseFragment(candidate)
            || VoiceWakeMatcher.isAddressOnlyRevision(transcript)
            || VoiceWakeMatcher.isAddressOnlyRevision(candidate) ? nil : candidate
    }

    var shouldAcknowledge: Bool { command == nil && !acknowledged }

    mutating func takeAcknowledgement(now: ContinuousClock.Instant = .now) -> Bool {
        guard shouldAcknowledge, now < quietDeadline else { return false }
        acknowledged = true
        return true
    }

    func canFallbackToLocal(now: ContinuousClock.Instant = .now) -> Bool {
        acknowledged && command == nil && now < quietDeadline
    }
}

enum VoiceListeningInterruption: Equatable {
    case submit
    case resumeWakeCapture
    case finishWithoutCommand

    static func resolve(
        command: String?, wakeDeadline: ContinuousClock.Instant?, now: ContinuousClock.Instant = .now
    ) -> Self {
        if let command, !VoiceTextCleaner.isNoiseFragment(command) { return .submit }
        if let wakeDeadline, now < wakeDeadline { return .resumeWakeCapture }
        return .finishWithoutCommand
    }
}

enum VoiceReplyParts {
    static func split(_ text: String) -> (first: String, remainder: String?) {
        guard let boundary = text.firstIndex(where: { "。！？!?；".contains($0) }),
              (4...60).contains(text.distance(from: text.startIndex, to: boundary)) else { return (text, nil) }
        let startOfTail = text.index(after: boundary)
        let tail = String(text[startOfTail...]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard tail.count >= 12 else { return (text, nil) }
        return (String(text[...boundary]), tail)
    }
}

enum VoiceReminderKind: String, Codable, Equatable, Sendable {
    case alarm
    case reminder
    case action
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
        case .action:
            return "定时任务：\(item.label)。"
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

    private static let immediateDismissals: Set<String> = [
        "再见", "拜拜", "退下", "先退下", "结束对话", "结束聊天", "停止对话", "关闭对话", "退出对话", "取消对话",
        "不用听了", "别听了", "不要听了", "停止聆听", "关闭聆听", "没事了", "没别的事", "不用了", "闭嘴",
    ]
    private static let embeddedDismissals = ["没什么事", "好了没事", "不需要了", "先这样", "谢谢没事"]
    private static let otherDismissals = ["没你啥事", "没啥事", "没你什么事"]
    private static let standaloneDismissals: Set<String> = ["关闭", "关掉", "退出", "结束", "算了", "好了", "没事"]
    private static let restDismissals: Set<String> = ["休息吧", "去休息", "先休息"]
    private static let dismissalPrefixes = [
        "你好小桌", "小桌", "小卓", "小周", "好的", "好了", "行了", "那", "嗯", "请你", "请", "你可以", "你",
    ]
    private static let dismissalParticles: Set<Character> = ["吧", "了", "啊", "呀", "哦", "啦", "哈"]

    static func isNoiseFragment(_ text: String) -> Bool {
        let cleaned = clean(text, maxLength: 64)
            .trimmingCharacters(in: CharacterSet(charactersIn: "，。！？、；：,.!? "))
        if cleaned.isEmpty { return true }
        return cleaned.count == 1 && noiseSingleChars.contains(cleaned)
    }

    static func isDismissalPhrase(_ text: String) -> Bool {
        guard var command = dismissalCommand(text) else { return false }
        if immediateDismissals.contains(where: { command.contains($0) })
            || embeddedDismissals.contains(where: { command.contains($0) })
            || otherDismissals.contains(where: { phrase in
                guard command.hasPrefix(phrase) else { return false }
                var suffix = command.dropFirst(phrase.count)
                if suffix.first == "儿" { suffix = suffix.dropFirst() }
                if suffix.last == "你" { suffix = suffix.dropLast() }
                return suffix.allSatisfy { dismissalParticles.contains($0) }
            }) {
            return true
        }
        repeat {
            if standaloneDismissals.contains(command) || restDismissals.contains(command) { return true }
        } while removeDismissalParticle(from: &command)
        return false
    }

    static func isImmediateDismissalPhrase(_ text: String) -> Bool {
        guard var command = dismissalCommand(text) else { return false }
        repeat {
            if immediateDismissals.contains(command) { return true }
        } while removeDismissalParticle(from: &command)
        return false
    }

    private static func dismissalCommand(_ text: String) -> String? {
        var command = text.precomposedStringWithCompatibilityMapping.filter { $0.isLetter || $0.isNumber }
        guard !command.isEmpty, command.count <= 14 else { return nil }
        while let prefix = dismissalPrefixes.first(where: { command.hasPrefix($0) && command.count > $0.count }) {
            if command.dropFirst(prefix.count).allSatisfy({ dismissalParticles.contains($0) }) { break }
            command.removeFirst(prefix.count)
        }
        return command
    }

    private static func removeDismissalParticle(from command: inout String) -> Bool {
        guard let last = command.last, dismissalParticles.contains(last) else { return false }
        command.removeLast()
        return true
    }

    static func clean(_ raw: String, maxLength: Int? = 500) -> String {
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

        guard let maxLength, normalized.count > maxLength else {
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

    static func matchAddress(
        transcript: String, wakeWords: [String], allowNonLeading: Bool = true
    ) -> VoiceWakeMatch? {
        if let match = match(transcript: transcript, wakeWords: wakeWords, allowNonLeading: allowNonLeading) {
            return isAddressOnlyRevision(transcript) ? VoiceWakeMatch(matchedWord: match.matchedWord, remainder: "") : match
        }
        let normalized = normalizeWithIndices(transcript)
        if normalized.prefix(2).map(\.char) == ["小", "桌"] {
            let end = normalized[1].range.upperBound
            if end == transcript.endIndex || normalizeWithIndices(String(transcript[end])).isEmpty {
                return match(transcript: transcript, wakeWords: ["小桌"], allowNonLeading: false)
            }
        }
        if isAddressOnlyRevision(transcript) {
            let text = String(normalized.map(\.char))
            if let name = text.range(of: #"小[桌卓周酌洲猪左作]"#, options: .regularExpression).map({ String(text[$0]) }),
               name == "小桌" || wakeWords.contains(where: { $0.contains(name) }) {
                return VoiceWakeMatch(matchedWord: name, remainder: "")
            }
        }
        return nil
    }

    static func isAddressOnlyRevision(_ transcript: String) -> Bool {
        let text = String(normalizeWithIndices(transcript).map(\.char))
        return text.range(
            of: #"^(?:(?:(?:你好|嘿)?小[桌卓周酌洲猪左作])+(?:你好小?|嘿小?|小)?|你好小|嘿小)[嗯啊哦呀呃]*$"#,
            options: .regularExpression
        ) != nil
    }

    static func stripAddressRevisionPrefix(_ transcript: String) -> String {
        var remainder = transcript[...]
        while let separator = remainder.firstIndex(where: { "，。！？、；：,.!?".contains($0) }),
              isAddressOnlyRevision(String(remainder[..<separator])) {
            remainder = remainder[remainder.index(after: separator)...]
        }
        return stripLeadingPunctuationAndWhitespace(String(remainder))
    }

    static func match(
        transcript: String, wakeWords: [String] = defaultWakeWords, allowNonLeading: Bool = true
    ) -> VoiceWakeMatch? {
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
                if !allowNonLeading { break }
                start += 1
            }
        }

        guard let bestMatch else { return nil }
        let rawRemainder = String(transcript[bestMatch.originalEnd...])
        var remainder = stripLeadingPunctuationAndWhitespace(rawRemainder)
        // A short address can also be a noun. A separator or the end of the result disambiguates it.
        var strippedPrefix = true
        while strippedPrefix && !remainder.isEmpty {
            strippedPrefix = false
            for prefix in repeatedAddressPrefixes where remainder.hasPrefix(prefix) {
                let tail = String(remainder.dropFirst(prefix.count))
                if prefix.count == 2, let next = tail.first, !normalizeWithIndices(String(next)).isEmpty { continue }
                remainder = stripLeadingPunctuationAndWhitespace(tail)
                strippedPrefix = true
                break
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

enum VoiceMemoCapture {
    private static let command = "记一条备忘"
    static let maxTranscriptCharacters = 500
    static let maxBodyBytes = 16_384

    static func matches(_ text: String) -> Bool {
        VoiceTextCleaner.clean(text).hasPrefix(command)
    }

    static func body(_ text: String) throws -> String {
        let cleaned = VoiceTextCleaner.clean(text, maxLength: nil)
        guard cleaned.count <= maxTranscriptCharacters else { throw VoiceAPIError.textTooLong }
        guard cleaned.hasPrefix(command) else { throw VoiceAPIError.emptyText }
        let delimiters = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "：:，,。"))
        let body = String(cleaned.dropFirst(command.count).drop { character in
            character.unicodeScalars.allSatisfy { delimiters.contains($0) }
        })
        guard !body.isEmpty else { throw VoiceAPIError.emptyText }
        guard body.utf8.count <= maxBodyBytes else { throw VoiceAPIError.textTooLong }
        return body
    }

    static func status(_ reason: String?) -> String? {
        switch reason {
        case "memo_listening": return "请说「记一条备忘」和正文"
        case "memo_submitting": return "正在录入备忘草稿…"
        case "memo_mode_required": return "请从语音菜单选择「口述备忘」"
        case "memo_saved_as_draft": return "草稿已录入，请到控制台确认"
        case "memo_capture_failed": return "备忘草稿录入失败"
        case "memo_capture_too_long": return "口述备忘太长，请分段录入"
        default: return nil
        }
    }
}

struct VoiceCapturePrivacy {
    private(set) var isMemoMode = false
    private(set) var heardMemoCommand = false
    var suppressesTranscript: Bool { isMemoMode || heardMemoCommand }

    mutating func begin(memo: Bool) {
        isMemoMode = isMemoMode || memo
    }

    mutating func stateChanged(to state: VoiceLifecycleState) {
        if state != .listening { self = VoiceCapturePrivacy() }
    }

    mutating func observe(_ transcript: String?) {
        if let transcript, VoiceMemoCapture.matches(transcript) { heardMemoCommand = true }
    }

    func publicTranscript(_ transcript: String?) -> String? {
        suppressesTranscript ? nil : transcript
    }
}

struct VoiceTurnRequest: Codable, Equatable, Sendable {
    let text: String
    let source: VoiceTriggerSource
    var homeReceipts: Bool? = nil
}

struct VoicePanelCommand: Codable, Equatable, Sendable {
    let id: String?
    let mode: String
    let panelId: String?
    let stageView: String?
    let issuedAt: String?

    init(id: String? = nil, mode: String, panelId: String? = nil, stageView: String? = nil, issuedAt: String? = nil) {
        self.id = id
        self.mode = mode
        self.panelId = panelId
        self.stageView = stageView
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
        case "stage":
            guard let stageView, let view = DeskStageView(rawValue: stageView) else { return nil }
            return .setStageView(view)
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
    let homeReceiptIds: [String]?

    var playbackVoice: VoiceTurnPlaybackVoice {
        VoiceTurnPlaybackVoice(id: roleVoice)
    }
}

struct VoiceHomeReceiptResponse: Decodable, Sendable {
    let status: String
    let text: String?
}

enum VoiceTurnPlaybackVoice: Equatable, Sendable {
    case local
    case edge(VoiceTtsVoice?)

    init(id: String?) {
        if id == "macos" {
            self = .local
        } else {
            self = .edge(id.flatMap(VoiceTtsVoice.init(rawValue:)))
        }
    }
}

struct VoiceTtsRequest: Codable, Equatable, Sendable {
    let text: String
    let voice: VoiceTtsVoice?
}

struct VoiceSettingsUpdateRequest: Codable, Equatable, Sendable {
    let ttsVoice: VoiceTtsVoice
}

struct VoiceSnapshotSummary: Decodable, Equatable, Sendable {
    private struct Role: Decodable, Equatable, Sendable {
        let voice: String
    }

    private struct Preferences: Decodable, Equatable, Sendable {
        let roles: [String: Role]
    }

    private let deskPreferences: Preferences?
    private let ttsVoiceID: String?
    private let wakeTtsVoice: String?

    private enum CodingKeys: String, CodingKey {
        case ttsVoiceID = "ttsVoice"
        case deskPreferences
        case wakeTtsVoice
    }

    var ttsVoice: VoiceTtsVoice? { ttsVoiceID.flatMap(VoiceTtsVoice.init(rawValue:)) }

    var wakePlaybackVoice: VoiceTurnPlaybackVoice {
        let other = deskPreferences?.roles["other"]?.voice
        let legacy = other == nil || other == VoiceTtsVoice.xiaoxiao.rawValue ? ttsVoiceID ?? other : other
        switch VoiceTurnPlaybackVoice(id: wakeTtsVoice ?? legacy) {
        case .edge(nil): return .local
        case let voice: return voice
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
    case textTooLong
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
        let sanitized = VoiceTurnRequest(text: cleaned, source: payload.source, homeReceipts: payload.homeReceipts)
        return try makePostRequest(
            origin: origin,
            path: "/api/v1/voice/turn",
            token: token,
            timeout: 35,
            body: JSONEncoder().encode(sanitized)
        )
    }

    static func buildHomeReceiptRequest(origin: LoopbackOrigin, id: UUID, token: String) throws -> URLRequest {
        guard let validToken = VoiceBridgeToken.validate(token) else { throw VoiceAPIError.invalidToken }
        var request = try makeGetRequest(
            origin: origin, path: "/api/v1/voice/home-receipts/\(id.uuidString.lowercased())",
            queryItems: nil, timeout: 2, accept: "application/json"
        )
        request.setValue("Bearer \(validToken)", forHTTPHeaderField: "Authorization")
        return request
    }

    static func memoDraftRequest(origin: LoopbackOrigin, token: String, body: String) throws -> URLRequest {
        guard body.utf8.count <= VoiceMemoCapture.maxBodyBytes else { throw VoiceAPIError.textTooLong }
        guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw VoiceAPIError.emptyText }
        return try makePostRequest(
            origin: origin,
            path: "/api/v1/memos/voice",
            token: token,
            timeout: 5,
            body: JSONEncoder().encode(["body": body])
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

    static func buildWakeAudioRequest(origin: LoopbackOrigin, voice: VoiceTtsVoice) throws -> URLRequest {
        try makeGetRequest(
            origin: origin,
            path: "/api/v1/voice/wake-audio",
            queryItems: [
                URLQueryItem(name: "index", value: String(VoiceWakeFeedback.readyAudioIndex)),
                URLQueryItem(name: "voice", value: voice.rawValue),
            ],
            timeout: 1,
            accept: "audio/mpeg"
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
        if let memoStatus = VoiceMemoCapture.status(reason) { return "状态：\(memoStatus)" }
        switch state {
        case .idle:
            if reason == "voice_not_heard" { return "状态：没听清，请再说一次" }
            if reason == "voice_reply_timeout" { return "状态：回复超时" }
            if reason == "voice_reply_failed" { return "状态：暂时无法回复" }
            return "状态：待命监听（\(wakeWord)）"
        case .listening:
            if reason == "voice_not_heard" { return "状态：没听清，请再说一次" }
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
