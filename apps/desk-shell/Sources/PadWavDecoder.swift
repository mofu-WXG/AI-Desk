import Foundation

enum PadWavDecoder {
    static let sampleRate = 16_000
    static let maximumBytes = 1_048_576

    static func decodePcm16Mono16k(_ data: Data) -> [Float]? {
        guard (12...maximumBytes).contains(data.count) else { return nil }
        return data.withUnsafeBytes { bytes -> [Float]? in
            // A WAV can contain additional, word-aligned RIFF chunks.
            func uint16(_ offset: Int) -> UInt16 {
                UInt16(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt16.self))
            }
            func uint32(_ offset: Int) -> UInt32 {
                UInt32(littleEndian: bytes.loadUnaligned(fromByteOffset: offset, as: UInt32.self))
            }
            guard uint32(0) == 0x4646_4952, // RIFF
                  uint32(8) == 0x4556_4157, // WAVE
                  Int(uint32(4)) == bytes.count - 8 else { return nil }

            var offset = 12
            var hasFormat = false
            var samples: Range<Int>?
            while offset < bytes.count {
                guard bytes.count - offset >= 8 else { return nil }
                let chunk = uint32(offset)
                let size = Int(uint32(offset + 4))
                let start = offset + 8
                let next = start + size + (size % 2)
                guard next <= bytes.count else { return nil }

                switch chunk {
                case 0x2074_6D66: // fmt
                    guard !hasFormat, size == 16 || (size == 18 && uint16(start + 16) == 0),
                          uint16(start) == 1, uint16(start + 2) == 1,
                          uint32(start + 4) == sampleRate, uint32(start + 8) == sampleRate * 2,
                          uint16(start + 12) == 2, uint16(start + 14) == 16 else { return nil }
                    hasFormat = true
                case 0x6174_6164: // data
                    guard hasFormat, samples == nil, size.isMultiple(of: 2),
                          (sampleRate / 10...sampleRate * 15).contains(size / 2) else { return nil }
                    samples = start..<(start + size)
                default:
                    break
                }
                offset = next
            }
            guard let samples else { return nil }
            return stride(from: samples.lowerBound, to: samples.upperBound, by: 2).map {
                Float(Int16(bitPattern: uint16($0))) / 32_768
            }
        }
    }
}

@MainActor
final class PadASRQueue {
    enum Outcome: Equatable, Sendable {
        case transcript(String)
        case failure(String)
    }

    typealias Recognize = @MainActor ([Float], Duration) async -> Outcome
    typealias Reply = @MainActor (Outcome) async -> Void

    private struct Request {
        let terminalId: String?
        let leaseId: String?
        let samples: [Float]
        let deadline: ContinuousClock.Instant
        let reply: Reply
    }

    private static let capacity = 4
    private let recognize: Recognize
    private var pending: [Request] = []
    private var active: Request?
    private var worker: Task<Void, Never>?

    init(recognize: @escaping Recognize) {
        self.recognize = recognize
    }

    /// Returns an immediate rejection. Accepted requests call reply in arrival order.
    func submit(wavBase64: String?, terminalId: String?, leaseId: String?, reply: @escaping Reply) -> Outcome? {
        guard let wavBase64, wavBase64.utf8.count <= ((PadWavDecoder.maximumBytes + 2) / 3) * 4,
              let wav = Data(base64Encoded: wavBase64), let samples = PadWavDecoder.decodePcm16Mono16k(wav) else {
            return .failure("invalid_wav")
        }
        guard pending.count + (active == nil ? 0 : 1) < Self.capacity else {
            return .failure("asr_busy")
        }
        pending.append(Request(terminalId: terminalId, leaseId: leaseId, samples: samples,
                               deadline: .now.advanced(by: .seconds(8)), reply: reply))
        startNext()
        return nil
    }

    func cancel(terminalId: String, leaseId: String) {
        pending.removeAll { $0.terminalId == terminalId && $0.leaseId == leaseId }
        if active?.terminalId == terminalId, active?.leaseId == leaseId {
            cancelActive()
        }
    }

    func cancelAll() {
        pending.removeAll()
        cancelActive()
    }

    private func cancelActive() {
        active = nil
        // Keep the worker until recognition has unwound, including across a reconnect.
        worker?.cancel()
    }

    private func startNext() {
        guard worker == nil, !pending.isEmpty else { return }
        let request = pending.removeFirst()
        active = request
        worker = Task { [weak self] in
            guard let self else { return }
            if !Task.isCancelled {
                let remaining = ContinuousClock.now.duration(to: request.deadline)
                let outcome = remaining > .zero
                    ? await self.recognize(request.samples, remaining)
                    : .failure("asr_timeout")
                if !Task.isCancelled { await request.reply(outcome) }
            }
            self.active = nil
            self.worker = nil
            self.startNext()
        }
    }
}
