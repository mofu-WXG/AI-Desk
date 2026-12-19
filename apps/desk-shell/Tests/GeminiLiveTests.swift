import Foundation

@MainActor
func runGeminiLiveTests() throws {
    let initialChecks = checks
    for entry in [
        "开启实时对话", "打开实时对话", "你好，小桌！开启实时多模态。", "打开实时多模态",
        "进入实时语音", "开启实时语音", "开启 Ｌｉｖｅ！", "进入 Live 模式", "实时对话模式",
        "小桌小桌，打开 Gemini Live",
    ] {
        expect(GeminiLiveTriggerMatcher.isEnterTrigger(entry), "Live entry matches \(entry)")
    }
    expect(GeminiLiveTriggerMatcher.isEnterTrigger("阿福，打开实时对话", wakeWords: ["阿福"]),
           "Live entry respects custom wake words")
    for exit in ["退出实时对话", "结束实时对话", "退出实时模式", "退出 Live", "结束 Live", "挂断", "结束通话"] {
        expect(GeminiLiveTriggerMatcher.isExitTrigger(exit), "Live exit matches \(exit)")
        expect(!GeminiLiveTriggerMatcher.isEnterTrigger(exit), "Live exit cannot start a session")
    }
    for ordinary in [
        "现在几点", "打开电脑模式", "开启护姿", "不要开启实时对话", "怎么开启实时对话",
        "别挂断", "挂断会怎样", "我说结束通话了吗", "把实时对话关闭以后再开启实时语音",
    ] {
        expect(!GeminiLiveTriggerMatcher.isEnterTrigger(ordinary), "Live entry rejects \(ordinary)")
        expect(!GeminiLiveTriggerMatcher.isExitTrigger(ordinary), "Live exit rejects \(ordinary)")
    }

    for (rate, channels) in [(48_000, 4), (44_100, 2), (16_000, 1), (8_000, 1)] {
        let count = rate + 17
        func sample(_ frame: Int, _ channel: Int) -> Float {
            Float(sin(Double(frame) * 0.015)) * Float(channel + 1) / Float(channels)
        }
        var whole = GeminiLivePcm16Framer()
        let expected = whole.append(frameCount: count, channelCount: channels, sampleRate: Double(rate), sample: sample)
        var chunked = GeminiLivePcm16Framer()
        var actual: [Data] = []
        var offset = 0
        for size in [1, 317, 1_024, 83, 4_101, count] {
            let frames = min(size, count - offset)
            actual += chunked.append(frameCount: frames, channelCount: channels, sampleRate: Double(rate)) {
                sample(offset + $0, $1)
            }
            offset += frames
        }
        expect(actual == expected, "Live PCM resampling is continuous across taps at \(rate) Hz / \(channels) ch")
        expect(actual.count == 20 && actual.allSatisfy { $0.count == 1_600 }, "Live PCM uses exact 50 ms frames at \(rate) Hz")
    }

    var framer = GeminiLivePcm16Framer()
    let first = framer.append(frameCount: 799, channelCount: 2, sampleRate: 16_000) { _, channel in channel == 0 ? 1 : -1 }
    let last = framer.append(frameCount: 1, channelCount: 1, sampleRate: 16_000) { _, _ in -2 }
    expect(first.isEmpty && last.count == 1, "Live framer retains a partial frame")
    expect(last[0].prefix(1_598).allSatisfy { $0 == 0 } && Array(last[0].suffix(2)) == [0, 128],
           "Live framer mixes channels and writes clipped little-endian PCM")
    let degraded = framer.append(frameCount: 800, channelCount: 1, sampleRate: 16_000, gain: 0.15) { _, _ in -1 }
    expect(Array(degraded[0].prefix(2)) == [205, 236], "Fallback capture gain attenuates playback echo")
    let changedRate = framer.append(frameCount: 2_400, channelCount: 1, sampleRate: 48_000) { _, _ in .nan }
    expect(changedRate == [Data(count: 1_600)], "Live framer handles a new sample rate and nonfinite input")
    expect(GeminiLivePcm24Decoder.decode("AIAAAMB//38=") == [-1, 0, 0.998046875, 32_767.0 / 32_768],
           "Live playback decodes signed little-endian PCM")
    for invalid in ["", "%", Data([0]).base64EncodedString()] {
        expect(GeminiLivePcm24Decoder.decode(invalid).isEmpty, "Live playback discards malformed PCM")
    }

    var queue = GeminiLivePlaybackQueue()
    expect(!queue.enqueue(sampleCount: 2_400) && !queue.isPlaying, "Jitter buffer holds first 100 ms chunk until 200 ms pre-buffer is met")
    expect(queue.enqueue(sampleCount: 2_400) && queue.isPlaying, "Jitter buffer starts playback once 200 ms (4,800 samples) is queued")
    expect(!queue.enqueue(sampleCount: 2_400), "Additional chunks while playing do not re-trigger play")
    let gen0 = queue.generation
    expect(!queue.bufferPlayed(sampleCount: 2_400, generation: gen0) && queue.isPlaying, "Draining first chunk keeps playing")
    expect(!queue.bufferPlayed(sampleCount: 2_400, generation: gen0) && queue.isPlaying, "Draining second chunk keeps playing")
    expect(queue.bufferPlayed(sampleCount: 2_400, generation: gen0) && !queue.isPlaying && queue.underrunCount == 1 && queue.needsRebuffer,
           "Draining before turnComplete pauses playback and counts underrun")
    expect(!queue.enqueue(sampleCount: 1_440) && !queue.isPlaying, "Post-underrun re-buffer waits for 120 ms")
    expect(queue.enqueue(sampleCount: 1_440) && queue.isPlaying && !queue.needsRebuffer, "Post-underrun resumes once 120 ms (2,880 samples) is buffered")
    expect(!queue.flushPending(markTurnComplete: true), "turnComplete while already playing only marks turnComplete")
    _ = queue.bufferPlayed(sampleCount: 1_440, generation: gen0)
    expect(queue.bufferPlayed(sampleCount: 1_440, generation: gen0) && !queue.isPlaying && queue.underrunCount == 1,
           "Draining after turnComplete pauses cleanly without counting an underrun")
    // Short utterance (<200ms) flushed by turnComplete
    expect(!queue.enqueue(sampleCount: 1_200) && !queue.isPlaying, "Short utterance waits while priming")
    expect(queue.flushPending(markTurnComplete: true) && queue.isPlaying, "turnComplete flushes short utterance immediately")
    let gen1 = queue.resetForInterrupt()
    expect(gen1 == gen0 + 1 && !queue.isPlaying && queue.queuedBuffers == 0 && queue.interruptCount == 1,
           "Interrupt flushes playback queue and advances generation")
    expect(!queue.bufferPlayed(sampleCount: 1_200, generation: gen0), "Stale playback completion from prior generation is ignored")

    let uuid = UUID(uuidString: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee")!
    let id = uuid.uuidString.lowercased()
    let origin = LoopbackOrigin.target(from: "http://127.0.0.1:4170/desk")!.origin
    let decoder = JSONDecoder()
    let endpoint = "/api/v1/live/ws?sessionId=\(id)"
    let limits = #"{"maxSessionSeconds":600,"idleTimeoutSeconds":60,"maxVideoFps":2,"maxVideoFrameBytes":122880,"heartbeatIntervalMs":10000}"#
    let creation = try decoder.decode(GeminiLiveWireCodec.CreateResponse.self, from: Data("""
        {"ok":true,"liveSessionId":"\(id)","wsPath":"\(endpoint)","expiresAt":"2026-12-19T00:00:30Z","limits":\(limits)}
        """.utf8))
    expect(creation.limits?.heartbeatIntervalMs == 10_000, "Live creation decodes gateway limits")
    expect(creation.socketURL(origin: origin, id: uuid)?.absoluteString == "ws://127.0.0.1:4170" + endpoint,
           "Live creation resolves WS on the configured loopback origin")

    let alternatives = [
        ("ws://127.0.0.1:4170" + endpoint, true),
        ("ws://localhost:4170" + endpoint, false),
        ("ws://127.0.0.1:4171" + endpoint, false),
        ("wss://public.example" + endpoint, false),
        ("//public.example" + endpoint, false),
        ("ws://name@127.0.0.1:4170" + endpoint, false),
        (endpoint + "&ticket=sample", false),
        (endpoint + "#fragment", false),
        ("/api/v1/live/ws?sessionId=00000000-0000-4000-8000-000000000000", false),
    ]
    for (url, allowed) in alternatives {
        let response = try decoder.decode(GeminiLiveWireCodec.CreateResponse.self,
                                          from: Data("""
                                          {"ok":true,"liveSessionId":"\(id)","wsUrl":"\(url)"}
                                          """.utf8))
        expect((response.socketURL(origin: origin, id: uuid) != nil) == allowed, "Live validates WS origin, path and ID")
    }

    let messages = [
        #"{"kind":"audio_pcm24","dataBase64":"AAA=","sampleRate":24000}"#,
        #"{"kind":"interrupted"}"#, #"{"kind":"turn_complete"}"#,
        #"{"kind":"transcript","role":"user","text":"挂断"}"#,
        #"{"kind":"transcript","role":"assistant","text":"你好","final":true}"#,
        #"{"kind":"tool_status","toolName":"get_weather","label":"天气","state":"running"}"#,
        #"{"kind":"usage","audioSeconds":1.2,"videoFrames":0,"totalTokens":300,"estimatedCostUsd":0.001,"remainingBudgetUsd":1.499,"remainingTokens":null}"#,
        #"{"kind":"warning","code":"idle_soon","message":"即将关闭","remainingSec":10}"#,
        #"{"kind":"closed","reason":"voice_exit","totalTokens":300,"estimatedCostUsd":0.001}"#,
        #"{"kind":"error","code":"live_not_ready","message":"未就绪","fatal":false}"#,
        #"{"kind":"pong","ts":123}"#,
        """
        {"kind":"ready","liveSessionId":"\(id)","model":"gemini-4-live","voiceName":"Kore","limits":\(limits),"expiresAt":"2026-12-19T00:00:30Z"}
        """,
    ]
    let decoded = try messages.map { try decoder.decode(GeminiLiveWireCodec.ServerMessage.self, from: Data($0.utf8)) }
    expect(decoded[1] == .interrupted && decoded[2] == .turnComplete && decoded[10] == .pong(123),
           "Live codec decodes control frames")
    expect(decoded[3] == .transcript(.init(role: .user, text: "挂断", final: nil)), "Live accepts gateway transcripts without final")
    expect(decoded[4] == .transcript(.init(role: .assistant, text: "你好", final: true)), "Live preserves transcript role and final")
    let omittedFatal = try decoder.decode(
        GeminiLiveWireCodec.ServerMessage.self,
        from: Data(#"{"kind":"error","code":"invalid_live_message","message":"未接收"}"#.utf8)
    )
    expect(omittedFatal == .error(.init(code: "invalid_live_message", message: "未接收", fatal: nil)),
           "Live decodes error without fatal as non-fatal nil")
    for bad in [#"{"kind":"transcript","role":"tool","text":"挂断"}"#,
                #"{"kind":"audio_pcm24","dataBase64":"AAA=","sampleRate":16000}"#, #"{"kind":"unknown"}"#] {
        expect((try? decoder.decode(GeminiLiveWireCodec.ServerMessage.self, from: Data(bad.utf8))) == nil,
               "Live codec rejects invalid frame types")
    }

    func json(_ message: GeminiLiveWireCodec.ClientMessage) throws -> [String: Any] {
        let data = try Data(GeminiLiveWireCodec.encode(message).utf8)
        return try JSONSerialization.jsonObject(with: data) as! [String: Any]
    }
    let upload = try json(.audio(Data([0, 128])))
    let ping = try json(.ping(456))
    let close = try json(.close(.sleep))
    expect(upload["kind"] as? String == "audio_pcm16" && upload["dataBase64"] as? String == "AIA="
           && upload["sampleRate"] as? Int == 16_000, "Live upload uses the PCM16 wire contract")
    expect(ping["kind"] as? String == "ping" && ping["ts"] as? Int == 456, "Live ping carries client milliseconds")
    expect(close["kind"] as? String == "close" && close["reason"] as? String == "sleep", "Live close uses a typed reason")
    for size in [0, 1, 16_002] {
        expect((try? GeminiLiveWireCodec.encode(.audio(Data(count: size)))) == nil, "Live rejects invalid upload sizes")
    }

    var state = GeminiLiveStateMachine.Lifecycle()
    let firstAttempt = state.start()!
    expect(state.start() == nil && state.phase == .starting(firstAttempt), "Live startup is single flight")
    expect(state.ready(firstAttempt) && state.phase == .active(firstAttempt), "Live waits for ready before activating")
    expect(state.interruptPlayback() == 1, "Live interruption advances playback generation")
    expect(state.stop() == firstAttempt && state.playbackGeneration == 2, "Live stop invalidates queued playback callbacks")
    expect(!state.ready(firstAttempt) && state.start() == nil, "Live cannot restart before teardown")
    expect(state.finish(firstAttempt) && state.phase == .idle, "Live releases the slot after teardown")
    let secondAttempt = state.start()!
    expect(!state.isRunning(firstAttempt) && !state.finish(firstAttempt) && state.isRunning(secondAttempt),
           "A stale Live callback cannot affect the next attempt")
    expect(GeminiLiveStateMachine.enteredAnnouncement == "已进入实时对话", "Live entry has Chinese spoken announcement")
    expect(GeminiLiveStateMachine.End.local(.voiceExit).closeReason == .voiceExit, "Live maps spoken hangup")
    expect(GeminiLiveStateMachine.End.server("voice_exit").notice == nil, "Server voice_exit closes cleanly without error beep")
    expect(GeminiLiveStateMachine.End.local(.userHangup).exitAnnouncement == "已退出实时对话", "Manual hangup speaks exit cue")
    expect(GeminiLiveStateMachine.End.server("voice_exit").exitAnnouncement == "已退出实时对话", "Spoken exit speaks exit cue")
    expect(GeminiLiveStateMachine.End.server("idle_timeout").exitAnnouncement == "长时间未说话，已退出实时对话", "Idle timeout speaks reason")
    expect(GeminiLiveStateMachine.End.server("live_budget_exceeded").exitAnnouncement == "今日额度已用完，已退出实时对话", "Budget limit speaks reason")
    expect(GeminiLiveStateMachine.End.local(.sleep).exitAnnouncement == nil, "Sleep stays silent")
    expect(GeminiLiveStateMachine.End.local(.unmount).exitAnnouncement == nil, "App shutdown stays silent")
    expect(GeminiLiveStateMachine.End.microphonePermission.notice != nil, "Live provides a mic permission hint")
    print("GeminiLiveLogic: \(checks - initialChecks) checks passed (total \(checks))")
}
