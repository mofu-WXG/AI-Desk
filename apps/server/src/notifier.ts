import type { NotifierHealthDetail, NotifyTestResponse } from "@ai-desk/shared";
import { buildFeishuDiagnosticCard } from "./feishu-card.js";
import { deliverFeishu } from "./feishu.js";
import type { FeishuDeliveryResult, FeishuFetch, FeishuMessage, FeishuPreRequestFailure } from "./feishu.js";
import { FeishuCredentialError, validFeishuCredentials } from "./keychain.js";
import type { FeishuCredentialProvider, FeishuCredentials } from "./keychain.js";
import { isSafeHomeworkReport } from "./safe-data.js";
import type { ClaimedOutbox, DeskStore, NotifierStoreStatus, OutboxCompletion } from "./store.js";

interface NotifierOptions {
  credentialProvider: FeishuCredentialProvider;
  fetch?: FeishuFetch;
  allowLoopback?: boolean;
  timeoutMs?: number;
  now?: () => number;
  maxAttempts?: number;
}

const credentialRefreshMs = 30_000;
const credentialErrorRetryMs = 2_000;
const storageRetryMs = 1_000;
const maxBackoffMs = 60_000;
const initialBackoffMs = 1_000;

const diagnosticErrors = {
  auth_failed: "飞书凭据或机器人配置校验失败",
  failed_permanent: "飞书拒绝了测试通知",
  retryable: "飞书暂不可用，请稍后再试",
  uncertain: "无法确认飞书受理结果，请先检查群消息",
};
const preRequestDiagnosticErrors: Record<FeishuPreRequestFailure, string> = {
  tls_handshake_failed: "连接飞书 TLS 握手失败，请检查网络或代理规则（如 Clash 将 open.feishu.cn 设为直连）",
  network_unreachable: "无法连接飞书，请检查网络连接和 DNS 设置",
};

type TestResult = Omit<NotifyTestResponse, "diagnosticId">;

export class FeishuNotifier {
  readonly #now: () => number;
  readonly #maxAttempts: number;
  #running = false;
  #needsRecovery = true;
  #authPaused = false;
  #credentials: FeishuCredentials | null = null;
  #credentialError: FeishuCredentialError["reason"] | undefined;
  #refreshAt = -Infinity;
  #lastFailure: "delivery_retry_pending" | "delivery_failed" | "delivery_uncertain" | FeishuPreRequestFailure | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #wakeRequested = false;
  #work: Promise<void> | undefined;
  #diagnostic: Promise<TestResult> | undefined;
  #settlement: { row: ClaimedOutbox; completion: OutboxCompletion } | undefined;
  #outbox: NotifierStoreStatus = {
    pendingCount: 0, uncertainCount: 0, providerAckAt: null, testAcceptedAt: null, authPaused: false,
  };

  constructor(private readonly store: DeskStore, private readonly options: NotifierOptions) {
    this.#now = options.now ?? Date.now;
    this.#maxAttempts = options.maxAttempts ?? 5;
  }

  async start(): Promise<void> {
    if (!this.#running) {
      this.#running = true;
      this.store.outbox.on("pending", this.#onPending);
      this.#launch(async () => {
        this.#recover();
        await this.#refreshCredentials();
        return this.#authPaused ? null : 0;
      });
    }
    await this.#work;
  }

  async stop(): Promise<void> {
    this.#running = false;
    this.store.outbox.off("pending", this.#onPending);
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await Promise.all([this.#work, this.#diagnostic]);
  }

  health(outbox?: NotifierStoreStatus | null): NotifierHealthDetail {
    try {
      if (outbox !== null) this.#outbox = outbox ?? this.store.readHealth();
    } catch {
      // The storage health reports the error while the last known counts remain visible.
    }
    const { pendingCount, uncertainCount, providerAckAt, testAcceptedAt } = this.#outbox;
    const lastOkAt = testAcceptedAt && (!providerAckAt || testAcceptedAt > providerAckAt) ? testAcceptedAt : providerAckAt;
    const detail = { channel: "feishu" as const, pendingCount, uncertainCount, lastOkAt };
    if (this.#authPaused || this.#outbox.authPaused || this.#credentialError === "invalid_credentials") {
      return { ...detail, status: "degraded", reason: "auth_failed" };
    }
    if (this.#credentialError) return { ...detail, status: "degraded", reason: this.#credentialError };
    if (!this.#credentials) return { ...detail, status: "unknown", reason: "delivery_not_configured" };
    const failure = this.#lastFailure ?? this.#outbox.preRequestFailure;
    if (failure === "tls_handshake_failed" || failure === "network_unreachable") {
      return { ...detail, status: "degraded", reason: failure };
    }
    if (uncertainCount) return { ...detail, status: "degraded", reason: "delivery_uncertain" };
    if (failure && failure !== "delivery_uncertain") return { ...detail, status: "degraded", reason: failure };
    return { ...detail, status: "healthy" };
  }

  dispatchHomeworkReport(text: string, dedupKey: string): boolean {
    if (!isSafeHomeworkReport(text)) return false;
    return this.store.enqueueVisionHomeworkReport(text, dedupKey);
  }

  async test(diagnosticId: string): Promise<TestResult> {
    if (this.#diagnostic || !this.#running) {
      return { ok: false, status: "rejected", message: "测试通知通道暂不可用" };
    }
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#diagnostic = this.#sendTest(diagnosticId);
    try {
      return await this.#diagnostic;
    } finally {
      this.#diagnostic = undefined;
      this.#wake(0);
    }
  }

  readonly #onPending = () => this.#wake(0);

  #wake(delay: number | null): void {
    if (!this.#running || delay === null || this.#diagnostic) return;
    if (this.#work) {
      this.#wakeRequested = true;
      return;
    }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#launch(() => this.#runOnce());
    }, delay);
    this.#timer.unref();
  }

  #launch(operation: () => Promise<number | null>): void {
    this.#work = Promise.resolve().then(async () => {
      let next: number | null = storageRetryMs;
      try {
        next = await operation();
      } catch {
        // Retry SQLite work only. A send result is held until its settlement can commit.
      } finally {
        this.#work = undefined;
        const wakeRequested = this.#wakeRequested;
        this.#wakeRequested = false;
        this.#wake(wakeRequested ? 0 : next);
      }
    });
  }

  #recover(): void {
    if (!this.#needsRecovery) return;
    this.store.recoverSendingOutbox();
    this.#authPaused = this.store.readHealth().authPaused;
    this.#needsRecovery = false;
  }

  #settle(): void {
    if (this.#settlement) {
      const { row, completion } = this.#settlement;
      this.store.completeOutboxDelivery(row, completion);
      this.#settlement = undefined;
    }
  }

  async #runOnce(): Promise<number | null> {
    this.#recover();
    this.#settle();
    if (!this.#running || this.#diagnostic) return null;
    if (this.#authPaused) return null;

    if (this.#now() >= this.#refreshAt) await this.#refreshCredentials();
    if (!this.#running || this.#diagnostic) return null;
    const untilRefresh = Math.max(0, this.#refreshAt - this.#now());
    if (!this.#credentials) return untilRefresh;

    const row = this.store.claimNextOutbox(new Date(this.#now()).toISOString());
    if (!row) {
      const at = this.store.nextOutboxAt();
      if (at === null) return untilRefresh;
      return Math.min(untilRefresh, at === "" ? 0 : Math.max(0, Date.parse(at) - this.#now()));
    }

    const message = this.store.outboxMessage(row, this.#now());
    const result: FeishuDeliveryResult = message === undefined
      ? { kind: "failed_permanent" }
      : await this.#deliver(this.#credentials, message);
    this.#settlement = { row, completion: this.#completion(row, result) };
    this.#settle();
    return this.#authPaused ? null : 0;
  }

  async #refreshCredentials(): Promise<void> {
    let nextDelay = credentialRefreshMs;
    try {
      const credentials = await this.options.credentialProvider.read();
      if (credentials && !validFeishuCredentials(credentials, this.options.allowLoopback)) {
        throw new FeishuCredentialError("invalid_credentials");
      }
      this.#credentials = credentials;
      this.#credentialError = undefined;
    } catch (error) {
      const reason = error instanceof FeishuCredentialError ? error.reason : "keychain_unavailable";
      this.#credentialError = reason;
      if (reason === "invalid_credentials") {
        this.#credentials = null;
      } else {
        // Keep last verified credentials on transient Keychain failure and retry quickly.
        nextDelay = credentialErrorRetryMs;
      }
    } finally {
      this.#refreshAt = this.#now() + nextDelay;
    }
  }

  #deliver(credentials: FeishuCredentials, message: FeishuMessage) {
    const { fetch, allowLoopback, timeoutMs } = this.options;
    return deliverFeishu(credentials, message, { fetch, allowLoopback, timeoutMs, now: this.#now });
  }

  #completion(row: ClaimedOutbox, result: FeishuDeliveryResult): OutboxCompletion {
    const now = this.#now();
    const at = new Date(now).toISOString();
    switch (result.kind) {
      case "accepted":
        this.#lastFailure = undefined;
        return { state: "accepted", at: result.acknowledgedAt };
      case "auth_failed":
        this.#authPaused = true;
        return { state: "failed_permanent", at, errorClass: "auth_failed" };
      case "uncertain":
        this.#lastFailure = "delivery_uncertain";
        return { state: "uncertain", at, errorClass: "delivery_uncertain" };
      case "failed_permanent":
        this.#lastFailure = "delivery_failed";
        return { state: "failed_permanent", at, errorClass: "invalid_request" };
      case "retryable": {
        if (row.attempts >= this.#maxAttempts) {
          this.#lastFailure = result.reason ?? "delivery_failed";
          return { state: "failed_permanent", at, errorClass: result.reason ?? "retry_exhausted" };
        }
        this.#lastFailure = result.reason ?? "delivery_retry_pending";
        const backoff = Math.min(maxBackoffMs, initialBackoffMs * 2 ** (row.attempts - 1));
        const nextTryAt = new Date(now + Math.max(backoff, result.retryAfterMs)).toISOString();
        return { state: "failed_retryable", at, nextTryAt, errorClass: result.reason ?? "retryable" };
      }
    }
  }

  async #sendTest(diagnosticId: string): Promise<TestResult> {
    await this.#work;
    try {
      this.#recover();
      this.#settle();
      await this.#refreshCredentials();
      if (this.#credentialError) {
        const message = this.#credentialError === "invalid_credentials"
          ? diagnosticErrors.auth_failed : "暂时无法读取飞书凭据";
        return { ok: false, status: "rejected", message };
      }
      if (!this.#credentials) {
        return { ok: true, status: "dry_run", message: "未配置飞书凭据，已执行模拟校验" };
      }
      const result = await this.#deliver(this.#credentials, buildFeishuDiagnosticCard(diagnosticId, this.#now()));
      if (result.kind === "accepted") {
        this.store.recordNotifierDiagnostic("accepted", result.acknowledgedAt);
        this.#authPaused = false;
        this.#lastFailure = undefined;
        return { ok: true, status: "queued", message: "测试通知已发送至飞书" };
      }
      if (result.kind === "auth_failed") {
        this.#authPaused = true;
        this.store.recordNotifierDiagnostic("auth_failed", new Date(this.#now()).toISOString());
      }
      if (result.kind === "retryable" && result.reason) {
        this.#lastFailure = result.reason;
        this.store.recordNotifierDiagnostic(result.reason, new Date(this.#now()).toISOString());
        return { ok: false, status: "rejected", message: preRequestDiagnosticErrors[result.reason] };
      }
      return { ok: false, status: "rejected", message: diagnosticErrors[result.kind] };
    } catch {
      return { ok: false, status: "rejected", message: "暂时无法记录通知状态" };
    }
  }
}
