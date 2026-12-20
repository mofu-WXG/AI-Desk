import AVFoundation
import Foundation

/// Shared with the audio tap and player completion callbacks.
private final class GeminiLivePlaybackGate: @unchecked Sendable {
    private let lock = NSLock()
    private var generation: UInt64
    private var pending = 0

    init(generation: UInt64) { self.generation = generation }

    var captureGain: Float { lock.withLock { pending > 0 ? 0.15 : 1 } }

    func scheduled() {
        lock.withLock { pending += 1 }
    }

    func played(generation: UInt64) {
        lock.withLock {
            if self.generation == generation, pending > 0 { pending -= 1 }
        }
    }

    func reset(generation: UInt64) {
        lock.withLock {
            self.generation = generation
            pending = 0
        }
    }
}

private final class GeminiLiveCapture: @unchecked Sendable {
    private let lock = NSLock()
    private var framer = GeminiLivePcm16Framer()
    private let gate: GeminiLivePlaybackGate?
    private let output: AsyncStream<Data>.Continuation

    init(gate: GeminiLivePlaybackGate?, output: AsyncStream<Data>.Continuation) {
        self.gate = gate
        self.output = output
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        guard let channels = buffer.floatChannelData else { return }
        let format = buffer.format
        lock.withLock {
            let packets = framer.append(
                frameCount: Int(buffer.frameLength), channelCount: Int(format.channelCount),
                sampleRate: format.sampleRate, gain: gate?.captureGain ?? 1
            ) { frame, channel in
                channels[channel][frame * buffer.stride]
            }
            for packet in packets { output.yield(packet) }
        }
    }
}

@MainActor
final class GeminiLiveAudioClient {
    typealias End = GeminiLiveStateMachine.End

    private struct Allocation: Sendable {
        let status: Int?
        let response: GeminiLiveWireCodec.CreateResponse?

        var failure: End {
            if let reason = response?.reason { return .server(reason) }
            switch status {
            case 409: return .server("live_capacity_full")
            case 429: return .server("live_budget_exceeded")
            case nil, 401, 403: return .bridgeUnavailable
            default: return .invalidResponse
            }
        }
    }

    private struct Reservation {
        let token: String
        let result: Task<Allocation, Never>
    }

    private struct Cleanup {
        let id: UUID
        let end: End
        let done: DispatchGroup
    }

    private struct AudioGraph {
        let engine: AVAudioEngine
        let player: AVAudioPlayerNode
        let format: AVAudioFormat
        let voiceProcessingEnabled: Bool
        let gate: GeminiLivePlaybackGate?
        let observer: any NSObjectProtocol
    }

    private enum AudioError: Error { case unavailable }

    private nonisolated static let sessionsPath = "/api/v1/live/sessions"
    private let origin: LoopbackOrigin
    private let tokenURL: URL
    private let session: URLSession
    private let controlSession: URLSession
    private var state = GeminiLiveStateMachine.Lifecycle()
    private var startup: Task<Void, Never>?
    private var receive: Task<Void, Never>?
    private var uplink: Task<Void, Never>?
    private var heartbeat: Task<Void, Never>?
    private var primeTimer: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var reservation: Reservation?
    private var cleanup: Cleanup?
    private var graph: AudioGraph?
    private var playback = GeminiLivePlaybackQueue()
    private var lastVoiceProcessingEnabled = false
    private var captureOutput: AsyncStream<Data>.Continuation?
    private var wakeWords = VoiceWakeMatcher.defaultWakeWords

    var onBeforeStartAudio: (@MainActor () async -> Void)?
    var onSessionEnded: ((End) -> Void)?
    var onDiagnostics: ((GeminiLiveDiagnostics, End) -> Void)?

    init(origin: LoopbackOrigin, tokenURL: URL = VoiceBridgeToken.defaultURL) {
        self.origin = origin
        self.tokenURL = tokenURL
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        let delegate = LoopbackNoRedirectDelegate()
        session = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        config.timeoutIntervalForResource = 4
        config.waitsForConnectivity = false
        controlSession = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
    }

    func start(wakeWords: [String]) {
        guard let id = state.start() else { return }
        self.wakeWords = wakeWords
        primeTimer?.cancel()
        primeTimer = nil
        playback.resetSession()
        lastVoiceProcessingEnabled = false
        startup = Task { [weak self] in await self?.connect(id) }
    }

    private func connect(_ id: UUID) async {
        guard state.isRunning(id) else { return }
        if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            _ = await AVCaptureDevice.requestAccess(for: .audio)
        }
        guard state.isRunning(id) else { return }
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            stop(.microphonePermission)
            return
        }
        guard let token = VoiceBridgeToken.load(from: tokenURL),
              let request = Self.post(origin: origin, path: Self.sessionsPath, token: token,
                                      body: GeminiLiveWireCodec.CreateRequest(), timeout: 4) else {
            stop(.bridgeUnavailable)
            return
        }
        // Creation may finish after a hangup. Keep the result available to the close operation
        // so it can release an allocation whose ID the caller has not seen yet.
        let creation = Task.detached { [controlSession] in
            guard let (data, response) = try? await controlSession.data(for: request) else {
                return Allocation(status: nil, response: nil)
            }
            return Allocation(status: (response as? HTTPURLResponse)?.statusCode,
                              response: try? JSONDecoder().decode(GeminiLiveWireCodec.CreateResponse.self, from: data))
        }
        reservation = Reservation(token: token, result: creation)
        let allocation = await creation.value
        guard state.isRunning(id) else { return }
        guard let status = allocation.status, (200..<300).contains(status), let response = allocation.response,
              response.ok, let sessionID = response.liveSessionId,
              let url = response.socketURL(origin: origin, id: sessionID) else {
            stop(allocation.failure)
            return
        }

        var upgrade = URLRequest(url: url)
        upgrade.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        let socket = session.webSocketTask(with: upgrade)
        socket.maximumMessageSize = 256 * 1024
        self.socket = socket
        socket.resume()
        receive = Task { [weak self] in await self?.read(socket, attempt: id, sessionID: sessionID) }
        heartbeat = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(10)) } catch { return }
                guard let self, self.state.isRunning(id) else { return }
                let now = Int64(Date().timeIntervalSince1970 * 1_000)
                await self.send(.ping(now), socket: socket, attempt: id)
            }
        }
    }

    private func read(_ socket: URLSessionWebSocketTask, attempt id: UUID, sessionID: UUID) async {
        let decoder = JSONDecoder()
        while state.isRunning(id) {
            do {
                let raw = try await socket.receive()
                guard state.isRunning(id) else { return }
                let data: Data
                switch raw {
                case .string(let text): data = Data(text.utf8)
                case .data(let bytes): data = bytes
                @unknown default: continue
                }
                guard let message = try? decoder.decode(GeminiLiveWireCodec.ServerMessage.self, from: data) else {
                    continue
                }
                switch message {
                case .ready(let ready):
                    guard ready.liveSessionId == sessionID else {
                        stop(.invalidResponse)
                        return
                    }
                    if let onBeforeStartAudio {
                        await onBeforeStartAudio()
                        guard state.isRunning(id) else { return }
                    }
                    if state.ready(id), !startAudio(socket: socket, attempt: id) {
                        stop(.microphoneUnavailable)
                    }
                case .audio(let audio):
                    if state.phase == .active(id) { play(audio.dataBase64) }
                case .interrupted:
                    interruptPlayback()
                case .turnComplete:
                    flushPlayback(markTurnComplete: true)
                case .closed(let closed): stop(.server(closed.reason), serverClosed: true)
                case .error(let error):
                    if error.fatal == true { stop(.server(error.code)) }
                case .transcript, .toolStatus, .usage, .warning, .pong: break
                }
            } catch {
                if state.isRunning(id) { stop(.disconnected) }
                return
            }
        }
    }

    private func startAudio(socket: URLSessionWebSocketTask, attempt id: UUID) -> Bool {
        // The hardware tap can deliver bursts of several 50 ms packets. Bound the
        // queue and prefer current audio if the socket stalls.
        let (frames, output) = AsyncStream<Data>.makeStream(bufferingPolicy: .bufferingNewest(12))
        do {
            graph = try makeGraph(voiceProcessing: true, output: output)
        } catch {
            graph = try? makeGraph(voiceProcessing: false, output: output)
        }
        guard let graph else {
            output.finish()
            return false
        }
        captureOutput = output
        lastVoiceProcessingEnabled = graph.voiceProcessingEnabled
        uplink = Task { [weak self] in
            for await frame in frames {
                guard let self, self.state.phase == .active(id) else { return }
                await self.send(.audio(frame), socket: socket, attempt: id)
            }
        }
        return true
    }

    private func makeGraph(voiceProcessing: Bool, output: AsyncStream<Data>.Continuation) throws -> AudioGraph {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32,
                                         sampleRate: Double(GeminiLivePcm24Decoder.sampleRate),
                                         channels: 1, interleaved: false) else { throw AudioError.unavailable }

        let hardwareOutput = engine.outputNode.outputFormat(forBus: 0)
        guard hardwareOutput.sampleRate > 0, hardwareOutput.channelCount > 0 else { throw AudioError.unavailable }
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)

        let input = engine.inputNode
        let hardwareInput = input.outputFormat(forBus: 0)
        guard hardwareInput.sampleRate > 0, hardwareInput.channelCount > 0 else { throw AudioError.unavailable }
        // P0-AEC: connecting the 24 kHz playback node must precede VP I/O.
        if voiceProcessing {
            try input.setVoiceProcessingEnabled(true)
            try? engine.outputNode.setVoiceProcessingEnabled(true)
        }
        let inputFormat = input.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0,
              inputFormat.commonFormat == .pcmFormatFloat32 else { throw AudioError.unavailable }

        let gate = voiceProcessing ? nil : GeminiLivePlaybackGate(generation: state.playbackGeneration)
        Self.installTap(input: input, capture: GeminiLiveCapture(gate: gate, output: output))
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            engine.stop()
            engine.reset()
            throw error
        }

        let engineID = ObjectIdentifier(engine)
        let observer = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, let graph = self.graph, ObjectIdentifier(graph.engine) == engineID,
                      !graph.engine.isRunning else { return }
                self.stop(.microphoneUnavailable)
            }
        }
        return AudioGraph(
            engine: engine, player: player, format: format,
            voiceProcessingEnabled: voiceProcessing, gate: gate, observer: observer
        )
    }

    private nonisolated static func installTap(input: AVAudioInputNode, capture: GeminiLiveCapture) {
        input.installTap(onBus: 0, bufferSize: 1_024, format: nil) { buffer, _ in
            capture.append(buffer)
        }
    }

    private func play(_ base64: String) {
        guard let graph else { return }
        let samples = GeminiLivePcm24Decoder.decode(base64)
        guard !samples.isEmpty,
              let buffer = AVAudioPCMBuffer(pcmFormat: graph.format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?.pointee else { return }
        buffer.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: $0.count) }
        let sampleCount = samples.count
        let stateGeneration = state.playbackGeneration
        let queueGeneration = playback.generation
        let gate = graph.gate
        gate?.scheduled()
        graph.player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { @Sendable [weak self] _ in
            gate?.played(generation: stateGeneration)
            Task { @MainActor [weak self] in
                self?.handlePlaybackBufferCompleted(sampleCount: sampleCount, generation: queueGeneration)
            }
        }
        if playback.enqueue(sampleCount: sampleCount) {
            primeTimer?.cancel()
            primeTimer = nil
            graph.player.play()
        } else if !playback.isPlaying, primeTimer == nil {
            primeTimer = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(GeminiLivePlaybackQueue.primeTimeoutMilliseconds)) } catch { return }
                self?.flushPlayback(markTurnComplete: false)
            }
        }
    }

    private func flushPlayback(markTurnComplete: Bool) {
        primeTimer?.cancel()
        primeTimer = nil
        if playback.flushPending(markTurnComplete: markTurnComplete) {
            graph?.player.play()
        }
    }

    private func handlePlaybackBufferCompleted(sampleCount: Int, generation: UInt64) {
        if playback.bufferPlayed(sampleCount: sampleCount, generation: generation) {
            primeTimer?.cancel()
            primeTimer = nil
            graph?.player.pause()
        }
    }

    private func interruptPlayback() {
        primeTimer?.cancel()
        primeTimer = nil
        graph?.player.stop()
        let generation = state.interruptPlayback()
        playback.resetForInterrupt()
        graph?.gate?.reset(generation: generation)
    }

    private func send(_ message: GeminiLiveWireCodec.ClientMessage, socket: URLSessionWebSocketTask, attempt id: UUID) async {
        guard state.isRunning(id), let text = try? GeminiLiveWireCodec.encode(message) else { return }
        do {
            try await socket.send(.string(text))
        } catch {
            if state.isRunning(id) { stop(.disconnected) }
        }
    }

    func stop(_ end: End, serverClosed: Bool = false) {
        guard let id = state.stop() else { return }
        primeTimer?.cancel()
        primeTimer = nil
        startup?.cancel()
        startup = nil
        captureOutput?.finish()
        captureOutput = nil
        if let graph {
            NotificationCenter.default.removeObserver(graph.observer)
            graph.player.stop()
            graph.engine.inputNode.removeTap(onBus: 0)
            graph.engine.stop()
            graph.engine.reset()
            self.graph = nil
        }

        let reservation = self.reservation
        self.reservation = nil
        guard !serverClosed, let reservation else {
            finish(id: id, end: end)
            return
        }
        let done = DispatchGroup()
        done.enter()
        let task = Task.detached { [controlSession, origin] in
            defer { done.leave() }
            guard let response = await reservation.result.value.response, response.ok,
                  let sessionID = response.liveSessionId,
                  let request = Self.post(
                    origin: origin, path: "\(Self.sessionsPath)/\(sessionID.uuidString.lowercased())/close",
                    token: reservation.token, body: GeminiLiveWireCodec.CloseRequest(reason: end.closeReason), timeout: 1
                  ) else { return }

            // Record the reason before dropping the socket. Disconnect is the fallback
            // if the HTTP close cannot reach the local gateway.
            _ = try? await controlSession.data(for: request)
        }
        cleanup = Cleanup(id: id, end: end, done: done)
        Task { [weak self] in
            await task.value
            self?.finish(id: id, end: end)
        }
    }

    func stopAndWait(_ reason: GeminiLiveStateMachine.CloseReason) {
        stop(.local(reason))
        if let cleanup {
            // Sleep and termination can suspend the main run loop before an async
            // callback executes. The request runs off-main with a bounded wait.
            _ = cleanup.done.wait(timeout: .now() + .seconds(5))
            finish(id: cleanup.id, end: cleanup.end)
        }
    }

    func shutdown() {
        stopAndWait(.unmount)
        session.invalidateAndCancel()
        controlSession.finishTasksAndInvalidate()
    }

    private func finish(id: UUID, end: End) {
        guard state.finish(id) else { return }
        cleanup = nil
        primeTimer?.cancel()
        primeTimer = nil
        let diagnostics = GeminiLiveDiagnostics(
            voiceProcessingEnabled: lastVoiceProcessingEnabled,
            chunksReceived: playback.chunksReceived,
            underrunCount: playback.underrunCount,
            interruptCount: playback.interruptCount
        )
        playback.resetSession()
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        receive?.cancel()
        receive = nil
        uplink?.cancel()
        uplink = nil
        heartbeat?.cancel()
        heartbeat = nil
        onDiagnostics?(diagnostics, end)
        onSessionEnded?(end)
    }

    private nonisolated static func post(
        origin: LoopbackOrigin, path: String, token: String, body: some Encodable, timeout: TimeInterval
    ) -> URLRequest? {
        var components = URLComponents()
        components.scheme = "http"
        components.host = origin.host
        components.port = origin.port
        components.path = path
        guard let url = components.url, let json = try? JSONEncoder().encode(body) else { return nil }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = json
        return request
    }
}
