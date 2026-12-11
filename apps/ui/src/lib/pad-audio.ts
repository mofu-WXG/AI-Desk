export const PAD_AUDIO_SAMPLE_RATE = 16_000;
export const PAD_AUDIO_MIN_SECONDS = 0.1;
export const PAD_AUDIO_MAX_SECONDS = 15;
export const PAD_AUDIO_MIN_SAMPLES = Math.round(PAD_AUDIO_SAMPLE_RATE * PAD_AUDIO_MIN_SECONDS);
export const PAD_AUDIO_MAX_SAMPLES = Math.round(PAD_AUDIO_SAMPLE_RATE * PAD_AUDIO_MAX_SECONDS);
export const PAD_AUDIO_MAX_BYTES = 1_048_576;

export interface PadVadOptions {
  speechThreshold?: number;
  silenceMs?: number;
  minSpeechMs?: number;
  maxDurationMs?: number;
  noSpeechTimeoutMs?: number;
}

export type PadVadStopReason = "silence_after_speech" | "max_duration" | "no_speech_timeout";

export interface PadVadDecision {
  speechDetected: boolean;
  shouldStop: boolean;
  reason: PadVadStopReason | null;
}

export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / samples.length);
}

/**
 * Resamples mono Float32 PCM to 16 kHz.
 * Uses box-averaging when downsampling (e.g. 48 kHz -> 16 kHz) to reduce aliasing,
 * and linear interpolation when upsampling or fractional.
 */
export function resampleFloat32To16k(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = PAD_AUDIO_SAMPLE_RATE,
): Float32Array {
  if (!Number.isFinite(inputSampleRate) || inputSampleRate <= 0 || input.length === 0) {
    return new Float32Array(0);
  }
  if (inputSampleRate === targetSampleRate) {
    return new Float32Array(input);
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  if (ratio > 1) {
    for (let i = 0; i < outputLength; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j += 1) {
        sum += input[j]!;
      }
      output[i] = sum / (end - start);
    }
    return output;
  }

  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[Math.min(idx, input.length - 1)]!;
    const s1 = input[Math.min(idx + 1, input.length - 1)]!;
    output[i] = s0 + (s1 - s0) * frac;
  }
  return output;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/**
 * Encodes mono Float32 PCM (at 16 kHz) into a standard 44-byte header RIFF/WAVE
 * PCM16 mono 16 kHz byte array accepted by both server validation and Swift PadWavDecoder.
 */
export function encodePcm16Mono16kWav(
  samples: Float32Array,
  sampleRate = PAD_AUDIO_SAMPLE_RATE,
): Uint8Array {
  const effective =
    sampleRate === PAD_AUDIO_SAMPLE_RATE ? samples : resampleFloat32To16k(samples, sampleRate, PAD_AUDIO_SAMPLE_RATE);
  const clampedLength = Math.min(effective.length, PAD_AUDIO_MAX_SAMPLES);
  const dataBytes = clampedLength * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");

  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (mono)
  view.setUint32(24, PAD_AUDIO_SAMPLE_RATE, true); // SampleRate = 16000
  view.setUint32(28, PAD_AUDIO_SAMPLE_RATE * 2, true); // ByteRate = 32000
  view.setUint16(32, 2, true); // BlockAlign = 2
  view.setUint16(34, 16, true); // BitsPerSample = 16

  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < clampedLength; i += 1) {
    const raw = effective[i]!;
    const s = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const int16 = s < 0 ? Math.round(s * 32_768) : Math.round(s * 32_767);
    view.setInt16(44 + i * 2, Math.max(-32_768, Math.min(32_767, int16)), true);
  }
  return new Uint8Array(buffer);
}

export class PadVadTracker {
  private readonly speechThreshold: number;
  private readonly silenceMs: number;
  private readonly minSpeechMs: number;
  private readonly maxDurationMs: number;
  private readonly noSpeechTimeoutMs: number;

  private startedAtMs: number | null = null;
  private firstSpeechAtMs: number | null = null;
  private lastSpeechAtMs: number | null = null;

  constructor(options: PadVadOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.018;
    this.silenceMs = options.silenceMs ?? 1_100;
    this.minSpeechMs = options.minSpeechMs ?? 250;
    this.maxDurationMs = options.maxDurationMs ?? PAD_AUDIO_MAX_SECONDS * 1_000;
    this.noSpeechTimeoutMs = options.noSpeechTimeoutMs ?? 5_500;
  }

  reset(nowMs?: number): void {
    this.startedAtMs = nowMs ?? null;
    this.firstSpeechAtMs = null;
    this.lastSpeechAtMs = null;
  }

  push(rms: number, nowMs: number): PadVadDecision {
    if (this.startedAtMs === null) {
      this.startedAtMs = nowMs;
    }
    const elapsedMs = Math.max(0, nowMs - this.startedAtMs);
    if (rms >= this.speechThreshold) {
      if (this.firstSpeechAtMs === null) {
        this.firstSpeechAtMs = nowMs;
      }
      this.lastSpeechAtMs = nowMs;
    }

    const speechDetected = this.firstSpeechAtMs !== null;
    if (elapsedMs >= this.maxDurationMs) {
      return { speechDetected, shouldStop: true, reason: "max_duration" };
    }
    if (!speechDetected) {
      if (elapsedMs >= this.noSpeechTimeoutMs) {
        return { speechDetected: false, shouldStop: true, reason: "no_speech_timeout" };
      }
      return { speechDetected: false, shouldStop: false, reason: null };
    }

    const speechSpanMs = (this.lastSpeechAtMs ?? nowMs) - this.firstSpeechAtMs!;
    const silentForMs = nowMs - (this.lastSpeechAtMs ?? nowMs);
    if (speechSpanMs >= this.minSpeechMs && silentForMs >= this.silenceMs) {
      return { speechDetected: true, shouldStop: true, reason: "silence_after_speech" };
    }
    return { speechDetected: true, shouldStop: false, reason: null };
  }
}

type AudioContextCtor = typeof AudioContext;

function resolveAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function needsAudioContextResume(ctx: AudioContext): boolean {
  const state = ctx.state as string;
  return state === "suspended" || state === "interrupted";
}

/**
 * Unlocks Web Audio on iPadOS Safari / Chrome WebKit & Android Chrome inside a user gesture.
 */
export async function unlockBrowserAudio(existingCtx?: AudioContext | null): Promise<AudioContext | null> {
  const Ctor = resolveAudioContextCtor();
  if (!Ctor) return null;
  const ctx = existingCtx && existingCtx.state !== "closed" ? existingCtx : new Ctor();
  try {
    if (needsAudioContextResume(ctx)) {
      await ctx.resume();
    }
    const silent = ctx.createBuffer(1, 1, 22_050);
    const source = ctx.createBufferSource();
    source.buffer = silent;
    source.connect(ctx.destination);
    source.start(0);
  } catch {
    // Keep returning context so subsequent gesture can resume it.
  }
  return ctx;
}

export interface PadRecordingResult {
  wav: Uint8Array;
  durationMs: number;
  peakRms: number;
  speechDetected: boolean;
  stopReason: PadVadStopReason | "manual";
}

export interface PadAudioRecorderOptions {
  useVad?: boolean;
  vadOptions?: PadVadOptions;
  onRms?: (rms: number) => void;
  onAutoStop?: (result: PadRecordingResult | null, reason: PadVadStopReason) => void;
}

/**
 * Captures 16 kHz mono 16-bit PCM WAV directly via Web Audio so iPadOS Safari/Chrome
 * and Android Chrome emit identical WAV bytes without ffmpeg on Mac mini.
 */
export class PadAudioRecorder {
  private stream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private processorNode: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private totalSamples = 0;
  private peakRms = 0;
  private speechDetected = false;
  private startedAtMs = 0;
  private vad: PadVadTracker | null = null;
  private active = false;
  private starting = false;
  private stopping = false;
  private generation = 0;

  get isRecording(): boolean {
    return this.active || this.starting;
  }

  async start(options: PadAudioRecorderOptions = {}): Promise<boolean> {
    if (this.active || this.starting) return false;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new Error("microphone_unsupported");
    }
    const Ctor = resolveAudioContextCtor();
    if (!Ctor) {
      throw new Error("web_audio_unsupported");
    }

    this.generation += 1;
    const gen = this.generation;
    this.starting = true;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });
    } catch (error) {
      if (gen === this.generation) this.starting = false;
      throw error;
    }

    if (gen !== this.generation) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      return false;
    }

    let ctx: AudioContext | null = null;
    try {
      ctx = new Ctor();
      // Register stream & ctx BEFORE awaiting resume() so cancel()/stop() can tear them down immediately.
      this.stream = stream;
      this.ctx = ctx;
      if (needsAudioContextResume(ctx)) {
        await ctx.resume();
      }
      if (gen !== this.generation) {
        // Tear down ONLY this stale attempt's local stream & ctx; never touch a newer recording's active graph.
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {
            // Ignore.
          }
        }
        if (this.stream === stream) this.stream = null;
        if (this.ctx === ctx) this.ctx = null;
        void ctx.close().catch(() => undefined);
        return false;
      }

      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      const sinkGain = ctx.createGain();
      sinkGain.gain.value = 0;

      this.sourceNode = source;
      this.processorNode = processor;
      this.sinkGain = sinkGain;
      this.chunks = [];
      this.totalSamples = 0;
      this.peakRms = 0;
      this.speechDetected = false;
      this.startedAtMs = Date.now();
      this.vad = options.useVad ? new PadVadTracker(options.vadOptions) : null;
      this.vad?.reset(this.startedAtMs);
      this.starting = false;
      this.active = true;
      this.stopping = false;

      processor.onaudioprocess = (event) => {
        if (!this.active || this.stopping || gen !== this.generation) return;
        const input = event.inputBuffer.getChannelData(0);
        const resampled = resampleFloat32To16k(input, ctx!.sampleRate, PAD_AUDIO_SAMPLE_RATE);
        if (resampled.length === 0) return;

        const remaining = PAD_AUDIO_MAX_SAMPLES - this.totalSamples;
        if (remaining > 0) {
          const slice = resampled.length > remaining ? resampled.subarray(0, remaining) : resampled;
          this.chunks.push(new Float32Array(slice));
          this.totalSamples += slice.length;
        }

        const rms = computeRms(resampled);
        if (rms > this.peakRms) this.peakRms = rms;
        options.onRms?.(rms);

        const nowMs = Date.now();
        if (this.vad) {
          const decision = this.vad.push(rms, nowMs);
          if (decision.speechDetected) this.speechDetected = true;
          if (decision.shouldStop && decision.reason) {
            const reason = decision.reason;
            const result = this.finishInternal(reason);
            options.onAutoStop?.(result, reason);
            return;
          }
        } else if (rms >= 0.015) {
          this.speechDetected = true;
        }

        if (this.totalSamples >= PAD_AUDIO_MAX_SAMPLES) {
          const result = this.finishInternal("max_duration");
          options.onAutoStop?.(result, "max_duration");
        }
      };

      source.connect(processor);
      processor.connect(sinkGain);
      sinkGain.connect(ctx.destination);
      return true;
    } catch (error) {
      if (gen === this.generation) this.starting = false;
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      if (ctx) {
        void ctx.close().catch(() => undefined);
      }
      throw error;
    }
  }

  stop(): PadRecordingResult | null {
    this.generation += 1;
    this.starting = false;
    if (!this.active) {
      this.cleanupGraph();
      return null;
    }
    return this.finishInternal("manual");
  }

  cancel(): void {
    this.generation += 1;
    this.starting = false;
    this.cleanupGraph();
    this.chunks = [];
    this.totalSamples = 0;
  }

  private finishInternal(stopReason: PadVadStopReason | "manual"): PadRecordingResult | null {
    if (this.stopping) return null;
    this.stopping = true;
    const chunks = this.chunks;
    const total = this.totalSamples;
    const peakRms = this.peakRms;
    const speechDetected = this.speechDetected;
    this.cleanupGraph();
    this.chunks = [];
    this.totalSamples = 0;

    if (total < PAD_AUDIO_MIN_SAMPLES) {
      return null;
    }
    const merged = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    const wav = encodePcm16Mono16kWav(merged, PAD_AUDIO_SAMPLE_RATE);
    return {
      wav,
      durationMs: Math.round((total / PAD_AUDIO_SAMPLE_RATE) * 1_000),
      peakRms,
      speechDetected,
      stopReason,
    };
  }

  private cleanupGraph(): void {
    this.active = false;
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {
        // Ignore disconnect errors on torn-down context.
      }
      this.processorNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore.
      }
      this.sourceNode = null;
    }
    if (this.sinkGain) {
      try {
        this.sinkGain.disconnect();
      } catch {
        // Ignore.
      }
      this.sinkGain = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore.
        }
      }
      this.stream = null;
    }
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      void ctx.close().catch(() => undefined);
    }
    this.vad = null;
  }
}

export interface PadSpeechQueueItem {
  text: string;
  voice?: string;
  id?: string;
  leaseId?: string;
  expiresAtMs?: number;
  isValid?: () => boolean;
}

export interface PadSpeechPlayerOptions {
  fetchTtsAudio: (text: string, voice?: string, signal?: AbortSignal) => Promise<ArrayBuffer | null>;
  onSpeakingChange?: (speaking: boolean) => void;
  now?: () => number;
}

const MAX_SEEN_SPEECH_IDS = 64;

/**
 * Serialized Pad speaker playback queue.
 * Uses gesture-unlocked AudioContext.decodeAudioData first (most reliable on iPadOS Safari/Chrome
 * after async fetch), with HTMLAudioElement and browser SpeechSynthesis fallbacks.
 */
export class PadSpeechPlayer {
  private ctx: AudioContext | null = null;
  private queue: Array<{ item: PadSpeechQueueItem; resolve: () => void }> = [];
  private seenIds: string[] = [];
  private playing = false;
  private generation = 0;
  private activeAbort: AbortController | null = null;
  private activeSource: AudioBufferSourceNode | null = null;
  private activeAudio: HTMLAudioElement | null = null;

  constructor(private readonly options: PadSpeechPlayerOptions) {}

  get isSpeaking(): boolean {
    return this.playing;
  }

  async unlock(): Promise<boolean> {
    this.ctx = await unlockBrowserAudio(this.ctx);
    return this.ctx !== null && this.ctx.state === "running";
  }

  enqueue(
    text: string,
    voice?: string,
    meta?: Pick<PadSpeechQueueItem, "id" | "leaseId" | "expiresAtMs" | "isValid">,
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return Promise.resolve();
    if (meta?.id) {
      if (this.seenIds.includes(meta.id)) return Promise.resolve();
      this.seenIds.push(meta.id);
      if (this.seenIds.length > MAX_SEEN_SPEECH_IDS) {
        this.seenIds.shift();
      }
    }
    const item: PadSpeechQueueItem = {
      text: trimmed,
      voice,
      id: meta?.id,
      leaseId: meta?.leaseId,
      expiresAtMs: meta?.expiresAtMs,
      isValid: meta?.isValid,
    };
    if (!this.isItemPlayable(item)) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.queue.push({ item, resolve });
      if (!this.playing) {
        void this.drain();
      }
    });
  }

  private isItemPlayable(item: PadSpeechQueueItem): boolean {
    const nowMs = (this.options.now ?? Date.now)();
    if (item.expiresAtMs !== undefined && (!Number.isFinite(item.expiresAtMs) || nowMs >= item.expiresAtMs)) {
      return false;
    }
    if (item.isValid && !item.isValid()) {
      return false;
    }
    return true;
  }

  cancelAll(): void {
    this.generation += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
    if (this.activeSource) {
      try {
        this.activeSource.stop();
        this.activeSource.disconnect();
      } catch {
        // Ignore already-stopped nodes.
      }
      this.activeSource = null;
    }
    if (this.activeAudio) {
      try {
        this.activeAudio.pause();
        this.activeAudio.src = "";
      } catch {
        // Ignore.
      }
      this.activeAudio = null;
    }
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore.
      }
    }
    const pending = this.queue;
    this.queue = [];
    for (const entry of pending) entry.resolve();
    if (this.playing) {
      this.playing = false;
      this.options.onSpeakingChange?.(false);
    }
  }

  dispose(): void {
    this.cancelAll();
    if (this.ctx) {
      const ctx = this.ctx;
      this.ctx = null;
      void ctx.close().catch(() => undefined);
    }
  }

  private async drain(): Promise<void> {
    if (this.playing) return;
    this.playing = true;
    this.options.onSpeakingChange?.(true);
    const gen = this.generation;
    try {
      while (this.queue.length > 0 && gen === this.generation) {
        const next = this.queue.shift()!;
        try {
          await this.playOne(next.item, gen);
        } finally {
          next.resolve();
        }
      }
    } finally {
      if (gen === this.generation) {
        this.playing = false;
        this.options.onSpeakingChange?.(false);
      }
    }
  }

  private async playOne(item: PadSpeechQueueItem, gen: number): Promise<void> {
    if (gen !== this.generation || !this.isItemPlayable(item)) return;
    const abort = new AbortController();
    this.activeAbort = abort;
    let audioBytes: ArrayBuffer | null = null;
    try {
      audioBytes = await this.options.fetchTtsAudio(item.text, item.voice, abort.signal);
    } catch {
      audioBytes = null;
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
    }
    if (gen !== this.generation || !this.isItemPlayable(item)) return;

    if (audioBytes && audioBytes.byteLength > 0) {
      if (await this.playViaAudioContext(audioBytes, gen, item)) return;
      if (gen !== this.generation || !this.isItemPlayable(item)) return;
      if (await this.playViaHtmlAudio(audioBytes, gen, item)) return;
      if (gen !== this.generation || !this.isItemPlayable(item)) return;
    }
    await this.playViaSpeechSynthesis(item.text, gen, item);
  }

  private async playViaAudioContext(audioBytes: ArrayBuffer, gen: number, item: PadSpeechQueueItem): Promise<boolean> {
    if (!this.ctx || this.ctx.state === "closed") return false;
    try {
      if (needsAudioContextResume(this.ctx)) {
        await this.ctx.resume();
      }
      if (this.ctx.state !== "running" || gen !== this.generation || !this.isItemPlayable(item)) return false;
      const decoded = await this.ctx.decodeAudioData(audioBytes.slice(0));
      // Re-check expiry & validity AFTER async decodeAudioData before starting playback.
      if (gen !== this.generation || !this.ctx || !this.isItemPlayable(item)) return false;
      return await new Promise<boolean>((resolve) => {
        if (!this.ctx || gen !== this.generation || !this.isItemPlayable(item)) {
          resolve(false);
          return;
        }
        const source = this.ctx.createBufferSource();
        source.buffer = decoded;
        source.connect(this.ctx.destination);
        this.activeSource = source;
        source.onended = () => {
          if (this.activeSource === source) this.activeSource = null;
          resolve(true);
        };
        source.start(0);
      });
    } catch {
      this.activeSource = null;
      return false;
    }
  }

  private async playViaHtmlAudio(audioBytes: ArrayBuffer, gen: number, item: PadSpeechQueueItem): Promise<boolean> {
    if (typeof Audio === "undefined" || typeof URL === "undefined") return false;
    if (gen !== this.generation || !this.isItemPlayable(item)) return false;
    const blob = new Blob([audioBytes], { type: "audio/mpeg" });
    const objectUrl = URL.createObjectURL(blob);
    try {
      return await new Promise<boolean>((resolve) => {
        if (gen !== this.generation || !this.isItemPlayable(item)) {
          resolve(false);
          return;
        }
        const audio = new Audio(objectUrl);
        this.activeAudio = audio;
        const finish = (ok: boolean) => {
          if (this.activeAudio === audio) this.activeAudio = null;
          resolve(ok);
        };
        audio.onended = () => finish(true);
        audio.onerror = () => finish(false);
        const playPromise = audio.play();
        if (playPromise) {
          playPromise.catch(() => finish(false));
        }
      });
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  private async playViaSpeechSynthesis(text: string, gen: number, item: PadSpeechQueueItem): Promise<void> {
    if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
      return;
    }
    if (gen !== this.generation || !this.isItemPlayable(item)) return;
    await new Promise<void>((resolve) => {
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = "zh-CN";
      utterance.onend = () => resolve();
      utterance.onerror = () => resolve();
      try {
        window.speechSynthesis.speak(utterance);
      } catch {
        resolve();
      }
    });
  }
}
