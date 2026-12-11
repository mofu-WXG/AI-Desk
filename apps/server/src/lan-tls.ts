import { execFileSync } from "node:child_process";
import { createPrivateKey, randomBytes, X509Certificate } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isMdnsLocalHost, isPrivateIpv4 } from "./network-access.js";

export const defaultLanTlsDirectory = resolve(homedir(), ".ai-desk", "tls");
const maxPemBytes = 64 * 1024;
const renewWithinMs = 30 * 24 * 60 * 60 * 1_000;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function readManagedPem(path: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxPemBytes) throw new Error("invalid_lan_pem");
    fchmodSync(fd, 0o600);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function openssl(args: string[]): void {
  execFileSync("openssl", args, { stdio: "ignore", timeout: 15_000 });
}

function installOnce(staged: string, target: string): Buffer {
  chmodSync(staged, 0o600);
  try {
    linkSync(staged, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  const pem = readManagedPem(target);
  if (!pem) throw new Error("missing_lan_pem");
  return pem;
}

function ensureKey(path: string, staged: string, bits: number): Buffer {
  const existing = readManagedPem(path);
  if (existing) return existing;
  openssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", `rsa_keygen_bits:${bits}`, "-out", staged]);
  return installOnce(staged, path);
}

/** Parse and re-encode only the self-issued public certificate, even for a bundled PEM. */
export function lanRootCertificate(value: string | Buffer): Buffer | undefined {
  if (Buffer.byteLength(value) > maxPemBytes) return;
  try {
    const cert = new X509Certificate(value);
    if (cert.ca && cert.checkIssued(cert) && cert.verify(cert.publicKey)) return Buffer.from(cert.toString());
  } catch {
    return;
  }
}

export function readLanRootCertificate(path: string): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxPemBytes) return;
    return lanRootCertificate(readFileSync(fd));
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function usableLeaf(cert: X509Certificate, issuer: X509Certificate, key: Buffer, ip: string, host: string): boolean {
  const nowMs = Date.now();
  return !cert.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey)
    && cert.checkPrivateKey(createPrivateKey(key)) && cert.keyUsage?.includes("1.3.6.1.5.5.7.3.1") === true
    && cert.checkIP(ip) === ip && cert.checkHost(host, { subject: "never", wildcards: false }) === host
    && Date.parse(cert.validFrom) <= nowMs && Date.parse(cert.validTo) - nowMs > renewWithinMs;
}

export function ensureLanTls({ ip, mdnsHost, directory = defaultLanTlsDirectory }: {
  ip: string;
  mdnsHost: string;
  directory?: string;
}): { tlsCert: Buffer; tlsKey: Buffer; caCert: Buffer } {
  const host = mdnsHost.trim().toLowerCase();
  if (!isPrivateIpv4(ip) || ip.trim() !== ip || !isMdnsLocalHost(host)) throw new RangeError("invalid_lan_tls_san");
  const root = resolve(directory);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error("invalid_lan_tls_directory");
  chmodSync(root, 0o700);

  const staged = mkdtempSync(join(root, ".issuing-"));
  try {
    const caCertPath = join(root, "ca.crt");
    const caKeyPath = join(root, "ca.key");
    const leafCertPath = join(root, "lan.crt");
    const leafKeyPath = join(root, "lan.key");
    const config = join(staged, "openssl.cnf");
    const stagedCert = join(staged, "out.crt");
    const csr = join(staged, "leaf.csr");
    let caCert = readManagedPem(caCertPath);
    if (caCert && !readManagedPem(caKeyPath)) throw new Error("missing_lan_ca_key");
    const caKey = ensureKey(caKeyPath, join(staged, "ca.key"), 3072);

    writeFileSync(config, `[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = IP:${ip}, DNS:${host}
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid, issuer
`, { mode: 0o600 });
    if (!caCert) {
      openssl([
        "req", "-new", "-x509", "-sha256", "-days", "3650", "-subj", "/CN=AI Desk Local Root CA",
        "-key", caKeyPath, "-config", config, "-extensions", "ca", "-out", stagedCert,
      ]);
      caCert = installOnce(stagedCert, caCertPath);
      rmSync(stagedCert);
    }
    const issuer = new X509Certificate(caCert);
    const nowMs = Date.now();
    if (!lanRootCertificate(caCert) || !issuer.checkPrivateKey(createPrivateKey(caKey))
      || Date.parse(issuer.validFrom) > nowMs || Date.parse(issuer.validTo) - nowMs <= renewWithinMs) {
      throw new Error("invalid_lan_ca_pair");
    }

    const tlsKey = ensureKey(leafKeyPath, join(staged, "lan.key"), 2048);
    const existingLeaf = readManagedPem(leafCertPath);
    if (existingLeaf) {
      try {
        if (usableLeaf(new X509Certificate(existingLeaf), issuer, tlsKey, ip, host)) {
          return { tlsCert: existingLeaf, tlsKey, caCert };
        }
      } catch {
        // A damaged or mismatched leaf can be replaced while retaining the trusted root.
      }
    }
    const days = Math.min(365, Math.floor((Date.parse(issuer.validTo) - nowMs) / 86_400_000));
    openssl(["req", "-new", "-sha256", "-key", leafKeyPath, "-subj", `/CN=${host}`, "-config", config, "-out", csr]);
    openssl([
      "x509", "-req", "-sha256", "-days", String(days), "-in", csr, "-CA", caCertPath, "-CAkey", caKeyPath,
      "-set_serial", `0x${randomBytes(16).toString("hex")}`, "-extfile", config, "-extensions", "leaf", "-out", stagedCert,
    ]);
    chmodSync(stagedCert, 0o600);
    renameSync(stagedCert, leafCertPath);
    return { tlsCert: readFileSync(leafCertPath), tlsKey, caCert };
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
