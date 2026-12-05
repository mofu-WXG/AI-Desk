import { createHash } from "node:crypto";

const tenantKeyPattern = /^[A-Za-z0-9_-]{1,128}$/;
const chatIdPattern = /^oc_[A-Za-z0-9_-]{1,128}$/;
const openIdPattern = /^ou_[A-Za-z0-9_-]{1,128}$/;
const messageIdPattern = /^om_[A-Za-z0-9_-]{1,128}$/;
const mentionKeyPattern = /^@_user_[1-9]\d{0,2}$/;

export const receiveMessageEvent = "im.message.receive_v1";
export const queryReplayWindowMs = 7 * 24 * 60 * 60 * 1_000;
export const queryClockSkewMs = 5 * 60 * 1_000;

export interface FeishuQueryPolicy {
  tenantKey: string;
  botOpenId: string;
  chatIds: readonly string[];
  senderOpenIds: readonly string[];
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function allowedIds(values: unknown, pattern: RegExp): string[] | undefined {
  if (!Array.isArray(values) || !values.length) return;
  const ids = Array.from(values);
  if (ids.every((id) => matches(id, pattern))) return [...new Set(ids)].sort();
}

export function validateFeishuQueryPolicy(value: unknown): FeishuQueryPolicy | undefined {
  const input = record(value);
  if (!input || !matches(input.tenantKey, tenantKeyPattern) || !matches(input.botOpenId, openIdPattern)) return;
  const chatIds = allowedIds(input.chatIds, chatIdPattern);
  const senderOpenIds = allowedIds(input.senderOpenIds, openIdPattern);
  if (!chatIds || !senderOpenIds || senderOpenIds.includes(input.botOpenId)) return;
  return { tenantKey: input.tenantKey, botOpenId: input.botOpenId, chatIds, senderOpenIds };
}

export function readFeishuQueryPolicy(env: NodeJS.ProcessEnv): FeishuQueryPolicy | undefined {
  if (env.AI_DESK_FEISHU_QUERY_ENABLED !== "1") return;
  return validateFeishuQueryPolicy({
    tenantKey: env.AI_DESK_FEISHU_QUERY_TENANT_KEY,
    botOpenId: env.AI_DESK_FEISHU_QUERY_BOT_OPEN_ID,
    chatIds: env.AI_DESK_FEISHU_QUERY_CHAT_IDS?.split(",").map((id) => id.trim()),
    senderOpenIds: env.AI_DESK_FEISHU_QUERY_SENDER_OPEN_IDS?.split(",").map((id) => id.trim()),
  });
}

function withoutGroupMention(text: string, mentions: unknown, policy: FeishuQueryPolicy): string | undefined {
  if (!Array.isArray(mentions) || mentions.length !== 1) return;
  const mention = record(mentions[0]);
  if (!mention || !matches(mention.key, mentionKeyPattern) || record(mention.id)?.open_id !== policy.botOpenId
    || (mention.mentioned_type !== undefined && mention.mentioned_type !== "bot")
    || (mention.tenant_key !== undefined && mention.tenant_key !== policy.tenantKey)) return;
  if (text.startsWith(mention.key)) return text.slice(mention.key.length).trim();
  if (text.endsWith(mention.key)) return text.slice(0, -mention.key.length).trim();
}

export function authorizedTaskQuery(
  data: unknown, appId: string, policy: FeishuQueryPolicy, now: number,
): { messageId: string; expiresAt: number } | undefined {
  const envelope = record(data);
  const header = record(envelope?.header);
  if (envelope?.schema !== "2.0" || header?.event_type !== receiveMessageEvent || header.app_id !== appId
    || header.tenant_key !== policy.tenantKey) return;
  const event = record(envelope.event);
  const sender = record(event?.sender);
  const openId = record(sender?.sender_id)?.open_id;
  if (sender?.sender_type !== "user" || sender.tenant_key !== policy.tenantKey || typeof openId !== "string"
    || openId === policy.botOpenId || !policy.senderOpenIds.includes(openId)) return;
  const message = record(event?.message);
  if (!message || !matches(message.message_id, messageIdPattern) || typeof message.chat_id !== "string"
    || !policy.chatIds.includes(message.chat_id) || message.message_type !== "text"
    || typeof message.content !== "string" || message.content.length > 2_048
    || !matches(message.create_time, /^\d{13}$/)) return;
  const createdAt = Number(message.create_time);
  const expiresAt = createdAt + queryReplayWindowMs;
  if (createdAt > now + queryClockSkewMs || expiresAt <= now) return;

  // Feishu supplies the text as a JSON string, separately from trusted mention metadata.
  let text: unknown;
  try {
    text = record(JSON.parse(message.content))?.text;
  } catch {
    return;
  }
  if (typeof text !== "string" || text.length > 128) return;
  const command = message.chat_type === "group" ? withoutGroupMention(text.trim(), message.mentions, policy)
    : message.chat_type === "p2p" ? text.trim() : undefined;
  if (command === "查任务" || command === "/tasks") return { messageId: message.message_id, expiresAt };
}

export function queryFingerprint(...values: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}
