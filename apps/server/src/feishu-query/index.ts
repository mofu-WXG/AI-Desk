import type { RunObservation } from "@ai-desk/shared";
import { safeObservation } from "../safe-data.js";
import type { FeishuQueryInbox } from "./inbox.js";
import { createMacFeishuAppCredentialProvider, validFeishuAppCredentials } from "./keychain.js";
import type { FeishuAppCredentialProvider, FeishuAppCredentials } from "./keychain.js";
import { authorizedTaskQuery, queryFingerprint, validateFeishuQueryPolicy } from "./policy.js";
import type { FeishuQueryPolicy } from "./policy.js";
import type { FeishuQueryClient } from "./transport.js";

type Failure = "invalid_policy" | "credentials_unavailable" | "connect_failed" | "inbox_unavailable"
  | "query_failed" | "reply_failed";

export interface FeishuTaskQueryOptions {
  policy: FeishuQueryPolicy;
  credentialProvider?: FeishuAppCredentialProvider;
  createClient?: (credentials: FeishuAppCredentials) => FeishuQueryClient;
  report?: (failure: Failure) => void;
  now?: () => number;
}

export function taskQueryReply(runs: readonly RunObservation[] | null): string {
  if (runs === null) return "任务来源状态暂未核实，请稍后再查。";
  if (runs.length === 0) return "暂无任务记录。";
  const active = runs.filter((run) => run.state === "running");
  const remaining = runs.filter((run) => run.state !== "running");
  const summaries = [...active, ...remaining].slice(0, 5).map((run) => {
    // Reuse the existing summary formatter with opaque IDs. Display titles can
    // be free-form in T3, so omit them from the external query response.
    const { summary } = safeObservation({ ...run, projectName: undefined, taskTitle: undefined });
    return summary;
  });
  return [`运行中 ${active.length} 项 · 显示 ${summaries.length}/${runs.length} 项`, ...summaries].join("\n");
}

export class FeishuTaskQuery {
  #stopped = false;
  #connected = false;
  #startup?: Promise<void>;
  #client?: FeishuQueryClient;
  #scheduled?: NodeJS.Immediate;
  #worker?: Promise<void>;

  constructor(
    private readonly options: FeishuTaskQueryOptions,
    private readonly openInbox: () => FeishuQueryInbox,
    private readonly readTasks: () => readonly RunObservation[] | null,
  ) {}

  start(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    return this.#startup ??= this.#start();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#connected = false;
    clearImmediate(this.#scheduled);
    this.#closeClient();
    await this.#startup;
    await this.#worker;
  }

  async #start(): Promise<void> {
    const policy = validateFeishuQueryPolicy(this.options.policy);
    if (!policy) return this.options.report?.("invalid_policy");
    const provider = this.options.credentialProvider ?? createMacFeishuAppCredentialProvider();
    let credentials: FeishuAppCredentials | null;
    try {
      credentials = await provider.read();
      if (!validFeishuAppCredentials(credentials)) throw new Error("invalid_feishu_app_credentials");
    } catch {
      if (!this.#stopped) this.options.report?.("credentials_unavailable");
      return;
    }
    if (this.#stopped) return;

    const { appId } = credentials;
    const policyKey = queryFingerprint(appId, policy.tenantKey, policy.botOpenId, policy.chatIds, policy.senderOpenIds);
    let inbox: FeishuQueryInbox;
    try {
      inbox = this.openInbox();
      inbox.initialize(policyKey, this.#now());
    } catch {
      this.options.report?.("inbox_unavailable");
      return;
    }
    try {
      const createClient = this.options.createClient ?? (await import("./transport.js")).createFeishuQueryClient;
      if (this.#stopped) return;
      const client = this.#client = createClient(credentials);
      const schedule = () => this.#schedule(inbox, policyKey, client);
      await client.start({
        receive: (data) => {
          if (this.#client !== client) return;
          const now = this.#now();
          const query = authorizedTaskQuery(data, appId, policy, now);
          if (!query) return;
          const { messageId, expiresAt } = query;
          try {
            inbox.enqueue(queryFingerprint(policy.tenantKey, messageId), policyKey, messageId, expiresAt, now);
          } catch {
            this.options.report?.("inbox_unavailable");
            throw new Error("feishu_query_inbox_unavailable");
          }
          schedule();
        },
        connected: () => {
          if (this.#client !== client) return;
          this.#connected = true;
          schedule();
        },
        disconnected: () => { this.#connected = false; },
        connectionError: () => {
          if (this.#client !== client) return;
          this.#closeClient();
          this.options.report?.("connect_failed");
        },
      });
    } catch {
      this.#closeClient();
      if (!this.#stopped) this.options.report?.("connect_failed");
    }
  }

  #closeClient(): void {
    this.#connected = false;
    const client = this.#client;
    this.#client = undefined;
    client?.close();
  }

  #schedule(inbox: FeishuQueryInbox, policyKey: string, client: FeishuQueryClient): void {
    if (!this.#connected || this.#scheduled || this.#worker) return;
    this.#scheduled = setImmediate(() => {
      this.#scheduled = undefined;
      if (!this.#connected) return;
      this.#worker = this.#processNext(inbox, policyKey, client).then((processed) => {
        this.#worker = undefined;
        if (processed) this.#schedule(inbox, policyKey, client);
      });
    });
  }

  async #processNext(inbox: FeishuQueryInbox, policyKey: string, client: FeishuQueryClient): Promise<boolean> {
    let messageId: string | undefined;
    try {
      messageId = inbox.claim(policyKey, this.#now());
    } catch {
      this.options.report?.("inbox_unavailable");
      return false;
    }
    if (!messageId) return false;
    let text: string;
    try {
      text = taskQueryReply(this.readTasks());
    } catch {
      this.options.report?.("query_failed");
      return true;
    }
    try {
      await client.reply(messageId, text);
    } catch {
      this.options.report?.("reply_failed");
    }
    return true;
  }

  #now(): number {
    return (this.options.now ?? Date.now)();
  }
}
