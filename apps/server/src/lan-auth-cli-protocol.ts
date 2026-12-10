import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

const serverProofDomain = "ai-desk-lan-cli:server:v1";
const confirmProofDomain = "ai-desk-lan-cli:confirm:v1";
const aeadKeyInfo = "ai-desk-lan-cli:aead-key:v1";
const aeadRequestDomain = "ai-desk-lan-cli:req:v1";

const noncePattern = /^[a-f0-9]{32}$/u;
const macPattern = /^[a-f0-9]{64}$/u;
const ivPattern = /^[a-f0-9]{24}$/u;
const authTagPattern = /^[a-f0-9]{32}$/u;
const hexEvenPattern = /^(?:[a-f0-9]{2})+$/u;
const maxCiphertextHexChars = 4_096;

export function isValidCliNonce(value: unknown): value is string {
  return typeof value === "string" && noncePattern.test(value);
}

function hmacTuple(secret: string, parts: readonly string[]): string {
  return createHmac("sha256", secret).update(JSON.stringify(parts)).digest("hex");
}

function deriveAeadKey(adminToken: string, clientNonce: string, serverNonce: string): Buffer {
  const salt = Buffer.from(`${clientNonce}${serverNonce}`, "hex");
  return Buffer.from(hkdfSync("sha256", adminToken, salt, aeadKeyInfo, 32));
}

function requestAad(clientNonce: string, serverNonce: string): Buffer {
  return Buffer.from(JSON.stringify([aeadRequestDomain, clientNonce, serverNonce]), "utf8");
}

export function computeCliServerProof(adminToken: string, clientNonce: string, serverNonce: string): string {
  return hmacTuple(adminToken, [serverProofDomain, clientNonce, serverNonce]);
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

export function encryptCliCredentialPayload(
  adminToken: string,
  clientNonce: string,
  serverNonce: string,
  payload: { username: string; password: string },
): { iv: string; ciphertext: string; authTag: string } {
  const key = deriveAeadKey(adminToken, clientNonce, serverNonce);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(requestAad(clientNonce, serverNonce));
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString("hex"),
    ciphertext: ciphertext.toString("hex"),
    authTag: authTag.toString("hex"),
  };
}

export function decryptCliCredentialPayload(
  adminToken: string,
  clientNonce: string,
  serverNonce: string,
  encrypted: { iv?: unknown; ciphertext?: unknown; authTag?: unknown },
): { username?: unknown; password?: unknown } | null {
  if (
    typeof encrypted.iv !== "string"
    || !ivPattern.test(encrypted.iv)
    || typeof encrypted.authTag !== "string"
    || !authTagPattern.test(encrypted.authTag)
    || typeof encrypted.ciphertext !== "string"
    || encrypted.ciphertext.length > maxCiphertextHexChars
    || !hexEvenPattern.test(encrypted.ciphertext)
  ) {
    return null;
  }
  try {
    const key = deriveAeadKey(adminToken, clientNonce, serverNonce);
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "hex"));
    decipher.setAAD(requestAad(clientNonce, serverNonce));
    decipher.setAuthTag(Buffer.from(encrypted.authTag, "hex"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(encrypted.ciphertext, "hex")),
      decipher.final(),
    ]).toString("utf8");
    const parsed: unknown = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as { username?: unknown; password?: unknown };
  } catch {
    return null;
  }
}

export function verifyCliMac(expectedHex: string, actual: unknown): boolean {
  if (typeof actual !== "string" || !macPattern.test(actual) || !macPattern.test(expectedHex)) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = Buffer.from(actual, "hex");
  return expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);
}
