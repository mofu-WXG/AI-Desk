import { equal, ok, throws } from "node:assert/strict";
import test from "node:test";
import {
  defaultLiveBaseUrl,
  defaultLiveModel,
  isLiveCredentialsUsable,
  isLoopbackLiveUrl,
  liveKeychainService,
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
    "https://generativelanguage.googleapis.com/v1beta",
    "https://custom.example.com/live",
    "http://127.0.0.1:8080",
    "http://localhost:8080/v1",
    "http://[::1]:8080",
  ]) {
    ok(validateLiveBaseUrl(validUrl) instanceof URL, validUrl);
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
  ]) {
    throws(() => validateLiveBaseUrl(unsafeUrl), `should reject ${JSON.stringify(unsafeUrl)}`);
  }
});

test("live API key validator only accepts printable ASCII within size limits", () => {
  equal(validateLiveApiKey(fakeLiveApiKey), true);
  equal(validateLiveApiKey("a"), true);
  equal(validateLiveApiKey("a".repeat(8192)), true);
  equal(validateLiveApiKey(""), false);
  equal(validateLiveApiKey("a".repeat(8193)), false);
  equal(validateLiveApiKey("AIza-has space"), false);
  equal(validateLiveApiKey("AIza-has\nnewline"), false);
  equal(validateLiveApiKey("AIza-has\u0000null"), false);
  equal(validateLiveApiKey("AIza-\u4e2d\u6587"), false);
  equal(validateLiveApiKey(undefined), false);
  equal(validateLiveApiKey(12345), false);
});

test("live model normalization adds the models/ prefix and rejects specialized speech models", () => {
  equal(normalizeLiveModel("gemini-4-live"), "models/gemini-4-live");
  equal(normalizeLiveModel("  gemini-4-live  "), "models/gemini-4-live");
  equal(normalizeLiveModel("models/gemini-4-live"), "models/gemini-4-live");
  equal(normalizeLiveModel("models/gemini-3.1-flash-live-preview"), "models/gemini-3.1-flash-live-preview");
  equal(normalizeLiveModel("gemini-2.5-flash-native-audio-latest"), "models/gemini-2.5-flash-native-audio-latest");

  for (const unsupported of [
    "gemini-live-transcribe",
    "models/gemini-translate",
    "gemini-robotics-live",
    "transcribe",
    "models/GEMINI-LIVE-TRANSCRIBE",
  ]) {
    throws(
      () => normalizeLiveModel(unsupported),
      { name: "TypeError", message: "unsupported_live_model" },
      `should reject ${unsupported}`,
    );
  }

  for (const invalid of ["", "   ", "models/", "gemini live", "models/gemini/4", "bad\nmodel", "m".repeat(128)]) {
    throws(() => normalizeLiveModel(invalid), `should reject ${JSON.stringify(invalid)}`);
  }

  equal(validateLiveModel("gemini-4-live"), true);
  equal(validateLiveModel("models/gemini-4-live"), true);
  equal(validateLiveModel("models/gemini-live-transcribe"), false);
  equal(validateLiveModel(""), false);
  equal(validateLiveModel("bad model with spaces"), false);
  equal(validateLiveModel("bad\nmodel"), false);
  equal(validateLiveModel(null), false);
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
