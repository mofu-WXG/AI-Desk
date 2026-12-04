import { execFile } from "node:child_process";

const service = "com.ai-desk.admin";
const account = "console";

export async function readMacAdminToken(): Promise<string | undefined> {
  if (process.platform !== "darwin") return;
  return new Promise((resolve) => {
    execFile("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], {
      timeout: 2_000,
      killSignal: "SIGKILL",
      encoding: "utf8",
      maxBuffer: 4_096,
    }, (error, stdout) => {
      if (error) return resolve(undefined);
      const token = stdout.replace(/\r?\n$/u, "");
      resolve(/^[a-f0-9]{64}$/u.test(token) ? token : undefined);
    });
  });
}
