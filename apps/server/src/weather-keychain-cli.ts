import { hasQWeatherCredentials, setQWeatherCredentials } from "./weather-keychain.js";

try {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  if (args.length === 1 && args[0] === "--status") {
    console.log(JSON.stringify({ configured: await hasQWeatherCredentials() }));
  } else if (args.length === 1 && args[0] === "--set") {
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const part of process.stdin) {
      input += part;
      if (input.length > 2_048) throw new Error("invalid_input");
    }
    await setQWeatherCredentials(input);
    console.log("和风天气凭据已写入 macOS Keychain");
  } else {
    console.error("用法 weather:keychain --status | --set（从 stdin 读取 JSON）");
    process.exitCode = 2;
  }
} catch {
  console.error("无法读取或配置和风天气凭据");
  process.exitCode = 1;
}
