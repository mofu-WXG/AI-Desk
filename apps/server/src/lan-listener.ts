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
  let hasCredentialOverride = false;
  let latestCredential: LanUserCredential | null = null;
  let credentialEpoch = 0;
  let appliedCredentialEpoch = 0;
  let revokeEpoch = 0;
  let appliedRevokeEpoch = 0;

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
      if (!gateway && host && !stopped) {
        const next = await start(host);
        if (stopped) {
          await next.close();
          return;
        }
        // Apply any credential update, circuit-breaker nullification, or session revocation that
        // arrived while no live gateway was published (including during previous.close() or start(host)).
        if (hasCredentialOverride && appliedCredentialEpoch < credentialEpoch) {
          next.reloadCredential(latestCredential);
          appliedCredentialEpoch = credentialEpoch;
        }
        if (appliedRevokeEpoch < revokeEpoch) {
          next.revokeAllSessions();
          appliedRevokeEpoch = revokeEpoch;
        }
        gateway = next;
      }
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
      hasCredentialOverride = true;
      latestCredential = credential;
      credentialEpoch += 1;
      if (gateway) {
        gateway.reloadCredential(credential);
        appliedCredentialEpoch = credentialEpoch;
      }
    },
    revokeAllSessions() {
      revokeEpoch += 1;
      if (gateway) {
        gateway.revokeAllSessions();
        appliedRevokeEpoch = revokeEpoch;
      }
    },
    async close() {
      stopped = true;
      clearTimeout(timer);
      await pending;
      await gateway?.close();
    },
  };
}
