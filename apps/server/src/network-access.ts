import { networkInterfaces } from "node:os";

const hostPortPattern = /^(\[[0-9a-f:.]+\]|[^:\s/\\@]+)(?::([0-9]{1,5}))?$/;
const ipv4Pattern = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const mdnsLocalPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/;
const ipv6UlaPattern = /^f[cd][0-9a-f]{2}:/i;
const ipv6LinkLocalPattern = /^fe[89ab][0-9a-f]:/i;

export const defaultLanPort = 4171;

type LanTlsEnvConfig =
  | { tlsCertPath: string; tlsKeyPath: string; tlsDirectory?: never }
  | { tlsCertPath?: never; tlsKeyPath?: never; tlsDirectory: string };

export type LanGatewayEnvConfig = ({ host: string; mdnsHost?: string } | { interfaceName: string; mdnsHost: string }) & LanTlsEnvConfig & {
  port: number;
  caCertPath?: string;
};

function parseIpv4Octets(value: string): [number, number, number, number] | undefined {
  const match = ipv4Pattern.exec(value);
  if (!match) return;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])] as const;
  if (octets.some((octet) => !Number.isSafeInteger(octet) || octet < 0 || octet > 255)) return;
  return [octets[0], octets[1], octets[2], octets[3]];
}

export function normalizeIpAddress(ip: string | undefined): string {
  if (!ip) return "";
  const trimmed = ip.trim().toLowerCase().replace(/%.*$/, "");
  return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

export function isLoopbackIp(ip: string | undefined): boolean {
  const normalized = normalizeIpAddress(ip);
  if (!normalized) return false;
  if (normalized === "::1") return true;
  const octets = parseIpv4Octets(normalized);
  return octets !== undefined && octets[0] === 127;
}

export function isPrivateIpv4(host: string): boolean {
  const octets = parseIpv4Octets(host.trim());
  if (!octets) return false;
  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isPrivateLanIp(ip: string | undefined): boolean {
  const normalized = normalizeIpAddress(ip);
  if (!normalized) return false;
  if (isLoopbackIp(normalized)) return true;
  if (isPrivateIpv4(normalized)) return true;
  return ipv6UlaPattern.test(normalized) || ipv6LinkLocalPattern.test(normalized);
}

export function isMdnsLocalHost(host: string): boolean {
  return mdnsLocalPattern.test(host.trim().toLowerCase());
}

export function parseLanGatewayEnv(
  env: Readonly<Record<string, string | undefined>>,
  defaultTlsDirectory?: string,
): LanGatewayEnvConfig | undefined {
  const host = env.AI_DESK_LAN_HOST?.trim();
  const interfaceName = env.AI_DESK_LAN_INTERFACE?.trim();
  if (!host && !interfaceName) return undefined;
  if ((host && !isPrivateIpv4(host)) || (interfaceName && !/^[a-z][a-z0-9_.-]{0,31}$/i.test(interfaceName)) || (host && interfaceName)) {
    throw new RangeError("invalid_lan_host");
  }

  const rawPort = env.AI_DESK_LAN_PORT?.trim();
  const port = rawPort ? Number(rawPort) : defaultLanPort;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError("invalid_lan_port");
  }

  const tlsCertPath = env.AI_DESK_LAN_TLS_CERT?.trim();
  const tlsKeyPath = env.AI_DESK_LAN_TLS_KEY?.trim();
  const rawMdns = env.AI_DESK_LAN_MDNS_HOST?.trim().toLowerCase();
  if (rawMdns && !isMdnsLocalHost(rawMdns)) {
    throw new RangeError("invalid_lan_mdns_host");
  }
  const tlsDirectory = env.AI_DESK_LAN_TLS_DIR?.trim() || defaultTlsDirectory;
  let tls: LanTlsEnvConfig;
  if (tlsCertPath && tlsKeyPath) tls = { tlsCertPath, tlsKeyPath };
  else if (!tlsCertPath && !tlsKeyPath && tlsDirectory && rawMdns) tls = { tlsDirectory };
  else throw new RangeError("missing_lan_tls_paths");

  const common = { port, ...tls, caCertPath: env.AI_DESK_LAN_CA_CERT?.trim() || undefined };
  if (host) return { ...common, host, ...(rawMdns && { mdnsHost: rawMdns }) };
  if (!interfaceName || !rawMdns) throw new RangeError("invalid_lan_mdns_host");
  return { ...common, interfaceName, mdnsHost: rawMdns };
}

export function resolveLanBindAddress(config: LanGatewayEnvConfig, interfaces = networkInterfaces()): string | undefined {
  if ("host" in config) return config.host;
  const addresses = new Set(interfaces[config.interfaceName]
    ?.filter(({ address, family, internal }) => !internal && family === "IPv4" && isPrivateIpv4(address))
    .map(({ address }) => address));
  // An ambiguous interface must not silently choose a different subnet.
  if (addresses.size === 1) return addresses.values().next().value;
}

export function resolveLanTlsOrigin(params: {
  hostHeader?: string;
  localAddress?: string;
  localPort?: number;
  remoteAddress?: string;
  boundHost: string;
  boundPort: number;
  allowedMdnsHost?: string;
}): string | undefined {
  // Fail closed when socket metadata is missing or peer is outside private LAN.
  const remoteIp = normalizeIpAddress(params.remoteAddress);
  const localIp = normalizeIpAddress(params.localAddress);
  const boundIp = normalizeIpAddress(params.boundHost);
  if (!remoteIp || !isPrivateLanIp(remoteIp)) return;
  if (!localIp || !boundIp || localIp !== boundIp) return;
  if (
    !Number.isSafeInteger(params.localPort)
    || !Number.isSafeInteger(params.boundPort)
    || params.localPort !== params.boundPort
    || params.boundPort < 1
    || params.boundPort > 65_535
  ) {
    return;
  }

  const host = params.hostHeader?.trim().toLowerCase();
  if (!host) return;
  const match = hostPortPattern.exec(host);
  const hostname = match?.[1];
  if (!match || !hostname) return;

  const port = match[2] === undefined ? 443 : Number(match[2]);
  if (!Number.isSafeInteger(port) || port !== params.boundPort) return;

  const normalizedMdns = params.allowedMdnsHost?.trim().toLowerCase();
  const matchesBoundIp = hostname === boundIp;
  const matchesConfiguredMdns = Boolean(
    normalizedMdns && isMdnsLocalHost(normalizedMdns) && hostname === normalizedMdns,
  );
  if (!matchesBoundIp && !matchesConfiguredMdns) return;

  return `https://${hostname}${port === 443 ? "" : `:${port}`}`;
}
