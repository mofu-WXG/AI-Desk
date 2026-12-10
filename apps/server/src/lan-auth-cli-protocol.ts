import { createHmac, timingSafeEqual } from "node:crypto";

const serverProofDomain = "ai-desk-lan-cli:server:v1";
const clientProofDomain = "ai-desk-lan-cli:client:v1";
const confirmProofDomain = "ai-desk-lan-cli:confirm:v1";

const noncePattern = /^[a-f0-9]{32}$/u;
const macPattern = /^[a-f0-9]{64}$/u;

export function isValidCliNonce(value: unknown): value is string {
  return typeof value === "string" && noncePattern.test(value);
}

function hmacTuple(secret: string, parts: readonly string[]): string {
  return createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
}

export function computeCliServerProof(adminToken: string, clientNonce: string, serverNonce: string): string {
  return hmacTuple(adminToken, [serverProofDomain, clientNonce, serverNonce]);
}

export function computeCliClientProof(
  adminToken: string,
  clientNonce: string,
  serverNonce: string,
  username: string,
  password: string,
): string {
  return hmacTuple(adminToken, [clientProofDomain, clientNonce, serverNonce, username, password]);
}

export function computeCliConfirmProof(
  adminToken: string,
  clientNonce: string,
  serverNonce: string,
  username: string,
  updatedAt: string,
): string {
  return hmacTuple(adminToken, [confirmProofDomain, clientNonce, serverNonce, username, updatedAt]);
}

export function verifyCliMac(expectedHex: string, actual: unknown): boolean {
  if (typeof actual !== "string" || !macPattern.test(actual) || !macPattern.test(expectedHex)) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(actual, "hex");
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}
