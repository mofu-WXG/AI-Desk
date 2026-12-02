import { checkHomeKeychain, deleteHomeKeychain, setHomeKeychain } from "@ai-desk/ha-client";

async function readCredential(): Promise<string> {
  const data: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > 8_194) throw new Error("invalid_ha_credential");
    data.push(bytes);
  }
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return decode.decode(Buffer.concat(data, size)).replace(/\r?\n$/, "");
}

const args = process.argv.slice(2);
try {
  const option = args.length === 1 ? args[0] : undefined;
  switch (option) {
    case "--status":
      process.stdout.write(JSON.stringify(await checkHomeKeychain()) + "\n");
      break;
    case "--set-base-url":
    case "--set-token":
      await setHomeKeychain(option === "--set-base-url" ? "base-url" : "access-token", await readCredential());
      process.stdout.write("Home Assistant 凭据已写入 macOS Keychain\n");
      break;
    case "--delete":
      await deleteHomeKeychain();
      process.stdout.write("Home Assistant 凭据已删除\n");
      break;
    default:
      process.stderr.write("用法：ha:keychain --status | --set-base-url | --set-token | --delete（设置时从 stdin 读取）\n");
      process.exitCode = 1;
  }
} catch {
  process.stderr.write("Home Assistant 凭据操作失败\n");
  process.exitCode = 1;
}
