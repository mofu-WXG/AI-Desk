import AVFoundation
import Foundation
import Speech

@MainActor
final class PadSpeechTranscriber {
    enum Outcome: Equatable, Sendable {
        case transcript(String)
        case failure(String)
    }

    private struct Attempt {
        let id: UUID
        let continuation: CheckedContinuation<Outcome, Never>
        let task: SFSpeechRecognitionTask
        let timeout: Task<Void, Never>
    }

    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private var attempt: Attempt?

    func transcribe(_ samples: [Float]) async -> Outcome {
        guard attempt == nil else { return .failure("asr_busy") }
        guard !Task.isCancelled else { return .failure("asr_cancelled") }
        guard SFSpeechRecognizer.authorizationStatus() == .authorized else {
            return .failure("speech_permission_required")
        }
        guard let recognizer, recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
            return .failure("asr_unavailable")
        }
        guard !samples.isEmpty,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32,
                                         sampleRate: Double(PadWavDecoder.sampleRate), channels: 1, interleaved: false),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?.pointee else { return .failure("invalid_wav") }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: $0.count) }

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let task = Self.recognize(with: recognizer, request: request) { [weak self] outcome in
                    Task { @MainActor in self?.finish(id, outcome: outcome) }
                }
                let timeout = Task { [weak self] in
                    do { try await Task.sleep(for: .seconds(6)) } catch { return }
                    self?.finish(id, outcome: .failure("asr_timeout"))
                }
                attempt = Attempt(id: id, continuation: continuation, task: task, timeout: timeout)
                request.append(buffer)
                request.endAudio()
            }
        } onCancel: {
            Task { @MainActor [weak self] in self?.finish(id, outcome: .failure("asr_cancelled")) }
        }
    }

    private func finish(_ id: UUID, outcome: Outcome) {
        guard let attempt, attempt.id == id else { return }
        self.attempt = nil
        attempt.timeout.cancel()
        attempt.task.cancel()
        attempt.continuation.resume(returning: outcome)
    }

    private nonisolated static func recognize(
        with recognizer: SFSpeechRecognizer,
        request: SFSpeechAudioBufferRecognitionRequest,
        onResult: @escaping @Sendable (Outcome) -> Void
    ) -> SFSpeechRecognitionTask {
        recognizer.recognitionTask(with: request) { result, error in
            if let result, result.isFinal {
                let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                onResult(text.isEmpty ? .failure("asr_empty") : .transcript(text))
            } else if error != nil {
                onResult(.failure("asr_failed"))
            }
        }
    }
}

struct PadVisionFrame: Decodable, Sendable {
    let frameId: String
    let leaseId: String
    let width: Int?
    let height: Int?
    let orientationAngle: Int
    let capturedAt: String
    let jpeg: Data

    private enum CodingKeys: String, CodingKey {
        case frameId, leaseId, width, height, orientationAngle, capturedAt
        case jpeg = "jpegBase64"
    }
}

@MainActor
final class PadNativeBridge {
    private struct Header: Decodable {
        enum Kind: String, Decodable {
            case asr = "pad_asr_request"
            case frame = "pad_vision_frame"
            case lease = "pad_lease_state"
        }
        let kind: Kind
    }

    private struct ASRRequest: Decodable {
        let requestId: String
        let wavBase64: String
    }

    private struct ASRResult: Encodable {
        let kind = "pad_asr_result"
        let requestId: String
        let ok: Bool
        let transcript: String?
        let reason: String?
    }

    private struct LeaseState: Decodable {
        let lease: PadLeaseSnapshot?
        let activeSensorSource: VisionSensorSource
    }

    private struct SpeechMessage: Encodable {
        let kind = "pad_speech"
        let leaseId: String
        let speechKind: String
        let text: String
    }

    private let origin: LoopbackOrigin
    private let tokenURL: URL
    private let session: URLSession
    private weak var vision: VisionController?
    private let transcriber = PadSpeechTranscriber()
    private var receiveTask: Task<Void, Never>?
    private var asrTask: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?

    init(origin: LoopbackOrigin, vision: VisionController, tokenURL: URL = VoiceBridgeToken.defaultURL) {
        self.origin = origin
        self.vision = vision
        self.tokenURL = tokenURL
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration, delegate: LoopbackNoRedirectDelegate(), delegateQueue: nil)
    }

    func start() {
        guard receiveTask == nil else { return }
        receiveTask = Task { [weak self] in await self?.run() }
    }

    func shutdown() {
        receiveTask?.cancel()
        closeConnection()
        session.invalidateAndCancel()
    }

    func sendPadSpeech(leaseId: String, kind: String, text: String) {
        guard let socket else { return }
        let message = SpeechMessage(leaseId: leaseId, speechKind: kind, text: text)
        Task { await Self.send(message, on: socket) }
    }

    private func run() async {
        var components = URLComponents()
        components.scheme = "ws"
        components.host = origin.host
        components.port = origin.port
        components.path = "/api/v1/pad/native-bridge"
        guard let url = components.url else { return }
        var attempt = 0
        while !Task.isCancelled {
            if let token = VoiceBridgeToken.load(from: tokenURL) {
                var request = URLRequest(url: url)
                request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
                let connection = session.webSocketTask(with: request)
                connection.maximumMessageSize = ((PadWavDecoder.maximumBytes + 2) / 3) * 4 + 4096
                socket = connection
                connection.resume()
                if await receive(connection) { attempt = 0 }
                closeConnection()
            }
            guard !Task.isCancelled else { return }
            let delay = VisionStreamReconnect.delay(afterFailure: attempt)
            attempt = min(4, attempt + 1)
            try? await Task.sleep(for: .seconds(delay))
        }
    }

    private func closeConnection() {
        guard let socket else { return }
        self.socket = nil
        socket.cancel(with: .goingAway, reason: nil)
        asrTask?.cancel()
        asrTask = nil
        vision?.padBridgeDisconnected()
    }

    private func receive(_ connection: URLSessionWebSocketTask) async -> Bool {
        var received = false
        while !Task.isCancelled {
            guard let message = try? await connection.receive(), socket === connection else { break }
            received = true
            let data: Data
            switch message {
            case .string(let text): data = Data(text.utf8)
            case .data(let bytes): data = bytes
            @unknown default: continue
            }
            let decoder = JSONDecoder()
            switch (try? decoder.decode(Header.self, from: data))?.kind {
            case .asr:
                if let request = try? decoder.decode(ASRRequest.self, from: data) {
                    await handleASR(request, on: connection)
                }
            case .frame:
                if let frame = try? decoder.decode(PadVisionFrame.self, from: data) {
                    vision?.ingestPadJpegFrame(frame)
                }
            case .lease:
                if let state = try? decoder.decode(LeaseState.self, from: data) {
                    vision?.applyPadLeaseState(state.lease, activeSensorSource: state.activeSensorSource)
                }
            case nil:
                break
            }
        }
        return received
    }

    private func handleASR(_ request: ASRRequest, on connection: URLSessionWebSocketTask) async {
        guard asrTask == nil else {
            await sendASR(.failure("asr_busy"), requestId: request.requestId, on: connection)
            return
        }
        guard let wav = Data(base64Encoded: request.wavBase64),
              let samples = PadWavDecoder.decodePcm16Mono16k(wav) else {
            await sendASR(.failure("invalid_wav"), requestId: request.requestId, on: connection)
            return
        }
        let requestId = request.requestId
        asrTask = Task { [weak self] in
            guard let self else { return }
            let outcome = await self.transcriber.transcribe(samples)
            guard !Task.isCancelled, self.socket === connection else { return }
            self.asrTask = nil
            await self.sendASR(outcome, requestId: requestId, on: connection)
        }
    }

    private func sendASR(_ outcome: PadSpeechTranscriber.Outcome, requestId: String, on connection: URLSessionWebSocketTask) async {
        let result: ASRResult
        switch outcome {
        case .transcript(let text):
            result = ASRResult(requestId: requestId, ok: true, transcript: text, reason: nil)
        case .failure(let reason):
            result = ASRResult(requestId: requestId, ok: false, transcript: nil, reason: reason)
        }
        await Self.send(result, on: connection)
    }

    private nonisolated static func send<T: Encodable & Sendable>(_ payload: T, on connection: URLSessionWebSocketTask) async {
        guard let data = try? JSONEncoder().encode(payload) else { return }
        try? await connection.send(.string(String(decoding: data, as: UTF8.self)))
    }
}
