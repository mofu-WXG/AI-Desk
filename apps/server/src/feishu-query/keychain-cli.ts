import { deleteFeishuAppCredentials, hasFeishuAppCredentials, setFeishuAppCredentials } from "./keychain.js";

async function readCredentialInput(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 4_096) throw new Error("invalid_feishu_app_credentials");
    chunks.push(bytes);
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
}

const rawArgs = process.argv.slice(2);
const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
try {
  switch (args.length === 1 ? args[0] : undefined) {
    case "--set":
      await setFeishuAppCredentials(await readCredentialInput());
      process.stdout.write("飞书查询应用凭据已写入 macOS Keychain\n");
      break;
    case "--status":
      process.stdout.write(JSON.stringify({ configured: await hasFeishuAppCredentials() }) + "\n");
      break;
    case "--delete":
      await deleteFeishuAppCredentials();
      process.stdout.write("飞书查询应用凭据已删除\n");
      break;
    default:
      process.stderr.write("用法：feishu-query:keychain --status | --set | --delete（--set 从 stdin 读取 JSON）\n");
      process.exitCode = 1;
  }
} catch {
  process.stderr.write("飞书查询应用凭据操作失败\n");
  process.exitCode = 1;
}
