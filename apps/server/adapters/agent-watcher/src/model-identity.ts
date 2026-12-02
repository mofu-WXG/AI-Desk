import { cleanModelToken } from "@ai-desk/shared";

const modelSegment = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::[A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const credentialPrefix = /^(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza)/i;
const pathRoot = /^(?:users|home|volumes|private|tmp|var|etc|mnt|opt|dev|root|library|workspace|workspaces|applications|documents|downloads|system)$/i;
const nestedNamespace = /^(?:opencode|openrouter|azure|vertex_ai|bedrock|perplexity)$/i;
const pathScheme = /^(?:[a-z]|file|https?|smb|ssh|ftp|unix|data):/i;

export function cleanPublicModelToken(value: unknown, allowNamespace = false): string | undefined {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value)) return;
  const token = cleanModelToken(value);
  if (!token || pathScheme.test(token) || (!allowNamespace && /[:/]/.test(token))) return;
  const parts = token.split("/");
  const namespace = parts[0]!;
  if ((parts.length > 1 && (pathRoot.test(namespace) || namespace.includes(":")))
    || (parts.length > 2 && !nestedNamespace.test(namespace))
    || parts.some((part) => !modelSegment.test(part) || credentialPrefix.test(part) || /^(?:AKIA|ASIA)[A-Z0-9]{16}$/.test(part))) return;
  return token;
}
