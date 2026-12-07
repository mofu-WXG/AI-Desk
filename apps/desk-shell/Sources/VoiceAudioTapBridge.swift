import AVFoundation
import Foundation

enum VoiceWakeAudioHandoff {
    static let historySeconds: TimeInterval = 3
    private static let oldestFrameToleranceSeconds: TimeInterval = 0.02

    static func recognizedEnd(segments: [(timestamp: TimeInterval, duration: TimeInterval)]) -> TimeInterval? {
        segments.compactMap { segment -> TimeInterval? in
            let end = segment.timestamp + segment.duration
            guard segment.timestamp >= 0, segment.duration > 0, end.isFinite else { return nil }
            return end
        }.max()
    }

    static func replayFrame(
        after recognizedSeconds: TimeInterval, sampleRate: Double, requestStart: Int64, available: Range<Int64>
    ) -> Int64? {
        let offset = (recognizedSeconds * sampleRate).rounded(.up)
        guard recognizedSeconds > 0, sampleRate > 0, let frames = Int64(exactly: offset) else { return nil }
        let (frame, overflow) = requestStart.addingReportingOverflow(frames)
        guard !overflow, frame <= available.upperBound,
              let tolerance = Int64(exactly: (sampleRate * oldestFrameToleranceSeconds).rounded(.down)),
              frame >= available.lowerBound - tolerance else { return nil }
        return max(frame, available.lowerBound)
    }
}

final class VoiceAudioTapBridge: @unchecked Sendable {
    typealias AudioConsumer = (AVAudioPCMBuffer) -> Void

    private let lock = NSLock()
    private var consumer: AudioConsumer?
    private var lastVoiceActivity: ContinuousClock.Instant?
    private var retainingWakeAudio = false
    private var wakeAudio: [(start: Int64, buffer: AVAudioPCMBuffer)] = []
    private var nextFrame: Int64 = 0
    private var requestStartFrame: Int64 = 0
    private var wakeAudioFormat: AVAudioFormat?

    func setConsumer(_ consumer: AudioConsumer?, retainingWakeAudio: Bool = false) {
        lock.lock()
        defer { lock.unlock() }
        self.consumer = consumer
        self.retainingWakeAudio = retainingWakeAudio
        if !retainingWakeAudio { clearWakeAudio() }
        requestStartFrame = nextFrame
    }

    func resetCapture() {
        lock.lock()
        defer { lock.unlock() }
        consumer = nil
        lastVoiceActivity = nil
        clearWakeAudio()
        retainingWakeAudio = false
    }

    func discardWakeAudio() {
        lock.lock()
        defer { lock.unlock() }
        clearWakeAudio()
        retainingWakeAudio = false
    }

    private func clearWakeAudio() {
        wakeAudio.removeAll()
        nextFrame = 0
        requestStartFrame = 0
        wakeAudioFormat = nil
    }

    // The old consumer must be detached first. Keep buffering live input while the caller fills
    // the new recognition request, then switch to direct delivery once the two streams meet.
    func replay(from firstFrame: Int64, to consumeAudio: @escaping AudioConsumer) -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .milliseconds(150))
        var cursor = firstFrame
        while true {
            lock.lock()
            guard retainingWakeAudio else {
                lock.unlock()
                return false
            }
            let end = nextFrame
            if cursor == end {
                requestStartFrame = firstFrame
                consumer = consumeAudio
                lock.unlock()
                return true
            }
            let buffered = wakeAudio
            lock.unlock()

            guard ContinuousClock.now < deadline,
                  let oldest = buffered.first, oldest.start <= cursor, cursor < end else { return false }
            for (start, buffer) in buffered where start + Int64(buffer.frameLength) > cursor {
                let skip = AVAudioFrameCount(max(0, cursor - start))
                if skip == 0 {
                    consumeAudio(buffer)
                } else if let suffix = Self.copy(buffer, skipping: skip) {
                    consumeAudio(suffix)
                } else {
                    return false
                }
            }
            cursor = end
        }
    }

    func replayFrame(after recognizedSeconds: TimeInterval) -> Int64? {
        lock.lock()
        defer { lock.unlock() }
        guard let oldest = wakeAudio.first, let format = wakeAudioFormat else { return nil }
        return VoiceWakeAudioHandoff.replayFrame(
            after: recognizedSeconds, sampleRate: format.sampleRate, requestStart: requestStartFrame,
            available: oldest.start..<nextFrame
        )
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        consumer?(buffer)
        if retainingWakeAudio, buffer.frameLength > 0 { retain(buffer) }
        guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
        var energy: Float = 0
        for index in stride(from: 0, to: Int(buffer.frameLength), by: 4) {
            energy += samples[index] * samples[index]
        }
        let count = (Int(buffer.frameLength) + 3) / 4
        if energy / Float(count) >= 0.000_064 { lastVoiceActivity = .now }
    }

    private func retain(_ buffer: AVAudioPCMBuffer) {
        let format = buffer.format
        guard format.sampleRate > 0, let frameBudget = Int64(exactly: (format.sampleRate * VoiceWakeAudioHandoff.historySeconds).rounded(.down)),
              wakeAudioFormat == nil || wakeAudioFormat == format else {
            // The current request's timestamps refer to a single uninterrupted input format.
            clearWakeAudio()
            retainingWakeAudio = false
            return
        }
        wakeAudioFormat = format
        let frame = nextFrame
        nextFrame += Int64(buffer.frameLength)
        // The tap can reuse its buffer after returning.
        if let copy = Self.copy(buffer) {
            wakeAudio.append((frame, copy))
        } else {
            wakeAudio.removeAll()
        }
        let oldestAllowed = nextFrame - frameBudget
        wakeAudio.removeFirst(wakeAudio.prefix { $0.start + Int64($0.buffer.frameLength) <= oldestAllowed }.count)
    }

    private static func copy(_ buffer: AVAudioPCMBuffer, skipping frames: AVAudioFrameCount = 0) -> AVAudioPCMBuffer? {
        let bytesPerFrame = buffer.format.streamDescription.pointee.mBytesPerFrame
        guard frames < buffer.frameLength, bytesPerFrame > 0 else { return nil }
        let length = buffer.frameLength - frames
        guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: length) else { return nil }
        copy.frameLength = length
        let byteOffset = Int(frames) * Int(bytesPerFrame)
        let input = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
        let output = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (source, destination) in zip(input, output) {
            guard let from = source.mData, let to = destination.mData,
                  byteOffset + Int(destination.mDataByteSize) <= Int(source.mDataByteSize) else { return nil }
            memcpy(to, from + byteOffset, Int(destination.mDataByteSize))
        }
        return copy
    }

    func heardAudio(within duration: Duration) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return lastVoiceActivity.map { $0.duration(to: .now) < duration } ?? false
    }
}
