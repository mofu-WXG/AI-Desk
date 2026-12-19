import { equal, ok, throws } from "node:assert/strict";
import test from "node:test";
import {
  defaultLiveBaseUrl,
  defaultLiveModel,
  isLiveCredentialsUsable,
  isLoopbackLiveUrl,
  liveKeychainService,
  liveUpstreamWsUrl,
  normalizeLiveModel,
  validateLiveApiKey,
  validateLiveBaseUrl,
  validateLiveModel,
} from "../dist/live-keychain.js";

const fakeLiveApiKey = "AIza-synthetic-live-key-0123456789abcdef";

test("live keychain exports shared defaults and validates safe base URLs", () => {
  equal(liveKeychainService, "com.ai-desk.gemini-live");
  equal(defaultLiveBaseUrl, "https://generativelanguage.googleapis.com");
  equal(defaultLiveModel, "models/gemini-4-live");

  for (const validUrl of [
    "https://generativelanguage.googleapis.com",
    "https://generativelanguage.googleapis.com/",
    "https://custom.example.com",
    "http://127.0.0.1:8080",
    "http://localhost:8080",
    "http://[::1]:8080",
  ]) {
    ok(validateLiveBaseUrl(validUrl) instanceof URL, validUrl);
    equal(validateLiveBaseUrl(validUrl).pathname, "/", validUrl);
  }
  equal(isLoopbackLiveUrl("http://127.0.0.1:8080"), true);
  equal(isLoopbackLiveUrl("http://localhost:8080/v1"), true);
  equal(isLoopbackLiveUrl("http://[::1]:8080"), true);
  equal(isLoopbackLiveUrl("https://generativelanguage.googleapis.com"), false);

  for (const unsafeUrl of [
    "",
    "http://generativelanguage.googleapis.com",
    "http://192.168.1.10:8080",
    "http://2130706433:8080",
    "http://0177.0.0.1:8080",
    "http://0x7f000001:8080",
    "http://127.1:8080",
    "http://[::ffff:127.0.0.1]:8080",
    "https://user:pass@generativelanguage.googleapis.com",
    "https://@generativelanguage.googleapis.com",
    "http://user@127.0.0.1:8080",
    "https://generativelanguage.googleapis.com\u0000/v1",
    "https://generativelanguage.googleapis.com/v1\nX-Injected: 1",
    "https://generativelanguage.googleapis.com/v1?key=1",
    "https://generativelanguage.googleapis.com/v1#frag",
    "https:\\\\generativelanguage.googleapis.com\\v1",
    "https://generativelanguage.googleapis.com:0/v1",
    "file:///etc/passwd",
    // Root-path only: the gateway dials the root endpoint, sub-paths are rejected.
    "https://generativelanguage.googleapis.com/v1",
    "https://generativelanguage.googleapis.com/v1beta",
    "https://custom.example.com/live",
    "http://localhost:8080/v1",
    "http://127.0.0.1:8080/live",
    "http://[::1]:8080/deep/path",
  ]) {
    throws(() => validateLiveBaseUrl(unsafeUrl), `should reject ${JSON.stringify(unsafeUrl)}`);
  }
});

test("live API key validator only accepts printable ASCII within the 512-char limit", () => {
  equal(validateLiveApiKey(fakeLiveApiKey), true);
  equal(validateLiveApiKey("a"), true);
  equal(validateLiveApiKey("a".repeat(512)), true);
  equal(validateLiveApiKey(""), false);
  equal(validateLiveApiKey("a".repeat(513)), false);
  equal(validateLiveApiKey("AIza-has space"), false);
  equal(validateLiveApiKey("AIza-has\nnewline"), false);
  equal(validateLiveApiKey("AIza-has\u0000null"), false);
  equal(validateLiveApiKey("AIza-\u4e2d\u6587"), false);
  equal(validateLiveApiKey(undefined), false);
  equal(validateLiveApiKey(12345), false);
});

test("live model normalization lowercases, adds the models/ prefix and rejects specialized or foreign models", () => {
  equal(normalizeLiveModel("gemini-4-live"), "models/gemini-4-live");
  equal(normalizeLiveModel("  gemini-4-live  "), "models/gemini-4-live");
  equal(normalizeLiveModel("models/gemini-4-live"), "models/gemini-4-live");
  equal(normalizeLiveModel("models/gemini-3.1-flash-live-preview"), "models/gemini-3.1-flash-live-preview");
  equal(normalizeLiveModel("gemini-2.5-flash-native-audio-latest"), "models/gemini-2.5-flash-native-audio-latest");
  // Case normalization aligned with the gateway runtime rules.
  equal(normalizeLiveModel("Gemini-4-Live"), "models/gemini-4-live");
  equal(normalizeLiveModel("  MODELS/GEMINI-3.1-FLASH-LIVE-PREVIEW  "), "models/gemini-3.1-flash-live-preview");
  // Length boundary: gemini- prefix plus up to 63 trailing characters.
  equal(normalizeLiveModel(`gemini-${"a".repeat(63)}`), `models/gemini-${"a".repeat(63)}`);
  throws(() => normalizeLiveModel(`gemini-${"a".repeat(64)}`), { name: "TypeError", message: "invalid_live_model" });

  for (const unsupported of [
    "gemini-live-transcribe",
    "models/gemini-translate",
    "gemini-robotics-live",
    "transcribe",
    "models/GEMINI-LIVE-TRANSCRIBE",
    "Gemini-Live-Translate",
  ]) {
    throws(
      () => normalizeLiveModel(unsupported),
      { name: "TypeError", message: "unsupported_live_model" },
      `should reject ${unsupported}`,
    );
  }

  for (const invalid of [
    "", "   ", "models/", "gemini live", "models/gemini/4", "bad\nmodel", "m".repeat(128),
    // Non-gemini families are rejected.
    "gpt-4o", "claude-sonnet-5.5", "gemini", "-gemini-4", "xgemini-4-live",
  ]) {
    throws(() => normalizeLiveModel(invalid), `should reject ${JSON.stringify(invalid)}`);
  }

  equal(validateLiveModel("gemini-4-live"), true);
  equal(validateLiveModel("GEMINI-4-LIVE"), true);
  equal(validateLiveModel("models/gemini-4-live"), true);
  equal(validateLiveModel("models/gemini-live-transcribe"), false);
  equal(validateLiveModel("gpt-4o"), false);
  equal(validateLiveModel(""), false);
  equal(validateLiveModel("bad model with spaces"), false);
  equal(validateLiveModel("bad\nmodel"), false);
  equal(validateLiveModel(null), false);
});

test("liveUpstreamWsUrl converts validated base URLs to the BidiGenerateContent websocket", () => {
  const upstreamPath = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
  equal(
    liveUpstreamWsUrl("https://generativelanguage.googleapis.com"),
    `wss://generativelanguage.googleapis.com${upstreamPath}`,
  );
  equal(liveUpstreamWsUrl("https://generativelanguage.googleapis.com/"), `wss://generativelanguage.googleapis.com${upstreamPath}`);
  equal(liveUpstreamWsUrl("https://custom.example.com"), `wss://custom.example.com${upstreamPath}`);
  equal(liveUpstreamWsUrl("http://127.0.0.1:8080"), `ws://127.0.0.1:8080${upstreamPath}`);
  equal(liveUpstreamWsUrl("http://localhost:8080"), `ws://localhost:8080${upstreamPath}`);
  equal(liveUpstreamWsUrl("http://[::1]:8080"), `ws://[::1]:8080${upstreamPath}`);

  for (const invalid of [
    "",
    "https://generativelanguage.googleapis.com/v1",
    "http://generativelanguage.googleapis.com",
    "http://192.168.1.10:8080",
    "https://user:pass@generativelanguage.googleapis.com",
    "https://generativelanguage.googleapis.com?key=1",
  ]) {
    throws(() => liveUpstreamWsUrl(invalid), `should reject ${JSON.stringify(invalid)}`);
  }
});

test("live credential usability requires valid URL, valid model, and key for non-loopback endpoints", () => {
  equal(isLiveCredentialsUsable(null), false);
  equal(isLiveCredentialsUsable({
    apiKey: fakeLiveApiKey,
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "models/gemini-4-live",
  }), true);
  equal(isLiveCredentialsUsable({
    apiKey: fakeLiveApiKey,
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "gemini-4-live",
  }), true);
  equal(isLiveCredentialsUsable({
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "models/gemini-4-live",
  }), false);
  equal(isLiveCredentialsUsable({
    apiKey: "",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "models/gemini-4-live",
  }), false);
  equal(isLiveCredentialsUsable({
    apiKey: "bad key with spaces",
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "models/gemini-4-live",
  }), false);
  equal(isLiveCredentialsUsable({
    baseUrl: "http://127.0.0.1:8080",
    model: "models/gemini-4-live",
  }), true);
  equal(isLiveCredentialsUsable({
    baseUrl: "http://localhost:8080",
    model: "gemini-4-live",
  }), true);
  equal(isLiveCredentialsUsable({
    apiKey: "bad key with spaces",
    baseUrl: "http://127.0.0.1:8080",
    model: "models/gemini-4-live",
  }), false);
  equal(isLiveCredentialsUsable({
    apiKey: fakeLiveApiKey,
    baseUrl: "http://generativelanguage.googleapis.com",
    model: "models/gemini-4-live",
  }), false);
  equal(isLiveCredentialsUsable({
    apiKey: fakeLiveApiKey,
    baseUrl: "https://generativelanguage.googleapis.com",
    model: "models/gemini-live-transcribe",
  }), false);
  equal(isLiveCredentialsUsable({
    apiKey: fakeLiveApiKey,
    baseUrl: "https://user:pass@generativelanguage.googleapis.com",
    model: "models/gemini-4-live",
  }), false);
});

test("liveUpstreamWsUrl preserves wss: for public endpoints and rejects public ws: (P0-A)", () => {
  equal(
    liveUpstreamWsUrl("wss://generativelanguage.googleapis.com"),
    "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  );
  equal(
    liveUpstreamWsUrl("ws://127.0.0.1:9999"),
    "ws://127.0.0.1:9999/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent",
  );
  throws(() => liveUpstreamWsUrl("ws://generativelanguage.googleapis.com"), /invalid_live_url/);
});
