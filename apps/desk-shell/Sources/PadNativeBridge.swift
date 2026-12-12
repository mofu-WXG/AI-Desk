import AVFoundation
import Foundation
import Speech

@MainActor
final class PadSpeechTranscriber {
    typealias Outcome = PadASRQueue.Outcome

    private struct Attempt {
        let id: UUID
        let continuation: CheckedContinuation<Outcome, Never>
        let task: SFSpeechRecognitionTask
        let timeout: Task<Void, Never>
    }

    private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    private var attempt: Attempt?

    func transcribe(_ samples: [Float], budget: Duration) async -> Outcome {
        precondition(attempt == nil)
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
                    do { try await Task.sleep(for: min(.seconds(6), budget)) } catch { return }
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

@MainActor
final class PadNativeBridge {
    private struct Header: Decodable {
        enum Kind: String, Decodable {
            case asr = "pad_asr_request"
            case frame = "pad_vision_frame"
            case terminal = "terminal_state"
            case legacyLease = "pad_lease_state"
        }
        let kind: Kind
    }

    private struct ASRRequest: Decodable {
        let requestId: String
        let terminalId: String?
        let leaseId: String?
        let wavBase64: String?
    }

    private struct ASRResult: Encodable {
        let kind = "pad_asr_result"
        let requestId: String
        let ok: Bool
        let transcript: String?
        let reason: String?
    }

    private let origin: LoopbackOrigin
    private let tokenURL: URL
    private let session: URLSession
    private let visionPool = RemoteTerminalVisionPool()
    private let inferenceQueue = DispatchQueue(label: "com.mofu-wxg.ai-desk.vision.remote", qos: .utility)
    private let asr = PadASRQueue(recognize: PadSpeechTranscriber().transcribe)
    private var receiveTask: Task<Void, Never>?
    private var visionClockTask: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?

    init(origin: LoopbackOrigin, tokenURL: URL = VoiceBridgeToken.defaultURL) {
        self.origin = origin
        self.tokenURL = tokenURL
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldSetCookies = false
        configuration.httpCookieAcceptPolicy = .never
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        session = URLSession(configuration: configuration, delegate: LoopbackNoRedirectDelegate(), delegateQueue: nil)
        visionPool.onSpeech = { [weak self] speech in self?.sendSpeech(speech) }
    }

    func start() {
        guard receiveTask == nil else { return }
        receiveTask = Task { [weak self] in await self?.run() }
        visionClockTask = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self else { return }
                self.visionPool.tick(at: Date(), monotonicAt: ProcessInfo.processInfo.systemUptime)
                self.flushVisionReports()
            }
        }
    }

    func shutdown() {
        receiveTask?.cancel()
        visionClockTask?.cancel()
        closeConnection()
        session.invalidateAndCancel()
    }

    private func sendSpeech(_ speech: TerminalSpeech) {
        guard let socket else { return }
        Task { [weak self] in
            guard let self, self.socket === socket, self.visionPool.canSend(speech) else { return }
            await Self.send(speech, on: socket)
        }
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
        padBridgeDisconnected()
    }

    private func padBridgeDisconnected() {
        asr.cancelAll()
        visionPool.removeAll()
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
                    visionPool.enqueue(frame, at: Date(), monotonicAt: ProcessInfo.processInfo.systemUptime)
                    pumpVisionFrames()
                }
            case .terminal:
                if let state = try? decoder.decode(PadTerminalState.self, from: data) {
                    if state.session == nil { asr.cancel(terminalId: state.terminalId, leaseId: state.leaseId) }
                    visionPool.apply(state, at: Date())
                    flushVisionReports()
                }
            case .legacyLease, nil:
                break
            }
        }
        return received
    }

    private func pumpVisionFrames() {
        guard let job = visionPool.nextInference(at: Date()) else { return }
        inferenceQueue.async { [weak self] in
            let observation = VisionFrameAnalyzer.observation(
                fromJpegData: job.frame.jpeg, detailed: job.detailed, runHandPose: job.runHandPose,
                runBodyPose: job.runBodyPose, rotate180: job.rotate180
            )
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.visionPool.finishInference(job, observation: observation, at: Date())
                self.pumpVisionFrames()
                self.flushVisionReports()
            }
        }
    }

    private func flushVisionReports() {
        visionPool.flushReports(at: Date()) { [weak self] terminalId, payload in
            guard let self else { return (.retryable, nil) }
            return await self.reportVision(terminalId: terminalId, payload: payload)
        }
    }

    private func reportVision(terminalId: String, payload: VisionStateReportRequest) async -> (VisionStateDelivery, VisionSnapshot?) {
        guard socket != nil, let token = VoiceBridgeToken.load(from: tokenURL),
              let request = try? VisionAPIRequestBuilder.stateRequest(
                origin: origin, token: token, payload: payload, terminalId: terminalId
              ),
              let (data, response) = try? await session.data(for: request),
              let http = response as? HTTPURLResponse else { return (.retryable, nil) }
        let action = try? JSONDecoder().decode(VisionActionResponse.self, from: data)
        let delivery = VisionStateDelivery.classify(statusCode: http.statusCode, reason: action?.reason)
        if delivery == .accepted && action?.ok != true { return (.retryable, nil) }
        return (delivery, action?.snapshot)
    }

    private func handleASR(_ request: ASRRequest, on connection: URLSessionWebSocketTask) async {
        let rejection = asr.submit(wavBase64: request.wavBase64, terminalId: request.terminalId,
                                   leaseId: request.leaseId) { [weak self] outcome in
            guard let self, self.socket === connection else { return }
            await self.sendASR(outcome, requestId: request.requestId, on: connection)
        }
        if let rejection {
            await sendASR(rejection, requestId: request.requestId, on: connection)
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
