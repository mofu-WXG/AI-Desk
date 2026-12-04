export function parseConsoleWakeWords(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return;
  const words = new Map<string, string>();
  for (const input of value) {
    if (typeof input !== "string" || input.length > 128 || !/^[\p{L}\p{M}\p{N} ]+$/u.test(input)) return;
    const word = input.normalize("NFC").trim().replace(/ +/gu, " ");
    const length = [...word].length;
    if (length < 2 || length > 32 || !/[\p{L}\p{N}]/u.test(word)
      || /\b(?:password|token|secret|[a-z0-9]{24,})\b|密码|令牌|密钥|凭据/iu.test(word)) return;
    const key = word.toLowerCase();
    if (!words.has(key)) words.set(key, word);
  }
  return [...words.values()];
}
