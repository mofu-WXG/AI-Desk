import type { LanUserCredential } from "./lan-auth.js";
import type { LanGatewayHandle } from "./lan-gateway.js";

export function monitorLanListener({
  address, start, reportUnavailable, intervalMs = 5_000,
}: {
  address: () => string | undefined;
  start: (host: string) => Promise<LanGatewayHandle>;
  reportUnavailable: () => void;
  intervalMs?: number;
}): {
  reloadCredential(credential: LanUserCredential | null): void;
  revokeAllSessions(): void;
  close(): Promise<void>;
} {
  let gateway: LanGatewayHandle | undefined;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void>;
  let stopped = false;
  let unavailable = false;

  function reportFailure() {
    if (!unavailable) reportUnavailable();
    unavailable = true;
  }

  async function refresh() {
    try {
      const host = address();
      if (gateway && gateway.host !== host) {
        const previous = gateway;
        gateway = undefined;
        await previous.close();
      }
      if (!gateway && host && !stopped) gateway = await start(host);
      if (!gateway) reportFailure();
      else unavailable = false;
    } catch {
      reportFailure();
    } finally {
      if (!stopped) {
        timer = setTimeout(() => { pending = refresh(); }, intervalMs);
        timer.unref();
      }
    }
  }

  pending = refresh();
  return {
    reloadCredential(credential) {
      gateway?.reloadCredential(credential);
    },
    revokeAllSessions() {
      gateway?.revokeAllSessions();
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      await pending;
      await gateway?.close();
    },
  };
}
