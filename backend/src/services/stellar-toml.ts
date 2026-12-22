import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface StellarTomlVerifyResult {
  verified: boolean;
  domain: string;
  matchedField: "SIGNING_KEY" | "ACCOUNTS" | null;
  signingKey: string | null;
  accounts: string[];
  error?: string;
}

export interface StellarTomlCacheAdapter {
  get(key: string): Promise<StellarTomlVerifyResult | null>;
  set(key: string, value: StellarTomlVerifyResult, ttlSeconds?: number): Promise<void>;
}

export type StellarTomlDnsLookup = (
  hostname: string,
  options?: { all?: true; verbatim?: boolean },
) => Promise<Array<{ address: string; family: number }>>;

export interface StellarTomlDnsResolver {
  lookup: StellarTomlDnsLookup;
}

export const DEFAULT_TOML_FETCH_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_TOML_RESPONSE_BYTES = 128 * 1024;
export const DEFAULT_TOML_CACHE_TTL_SECONDS = 300;

const defaultDnsResolver: StellarTomlDnsResolver = {
  lookup: async (hostname, options) => {
    const result = await dnsLookup(hostname, options ?? { all: true });
    return Array.isArray(result) ? result : [result];
  },
};

function isUnroutableIpv4Octets(octets: readonly number[]): boolean {
  if (octets.length !== 4) return true;
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true;
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // RFC1918
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast and reserved
  return false;
}

function parseIpv6Groups(raw: string): number[] | null {
  let addr = raw.toLowerCase();
  const zoneIndex = addr.indexOf("%");
  if (zoneIndex >= 0) addr = addr.slice(0, zoneIndex);

  let ipv4Tail: number[] | null = null;
  const lastColon = addr.lastIndexOf(":");
  if (lastColon >= 0 && addr.slice(lastColon + 1).includes(".")) {
    const v4Parts = addr.slice(lastColon + 1).split(".").map((part) => Number(part));
    if (v4Parts.length !== 4 || v4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    ipv4Tail = [(v4Parts[0]! << 8) | v4Parts[1]!, (v4Parts[2]! << 8) | v4Parts[3]!];
    addr = `${addr.slice(0, lastColon + 1)}0:0`;
  }

  const sections = addr.split("::");
  if (sections.length > 2) return null;
  const head = sections[0] ? sections[0].split(":") : [];
  const tail = sections.length === 2 && sections[1] ? sections[1].split(":") : [];
  if (head.length + tail.length > 8) return null;
  const missing = 8 - head.length - tail.length;
  if (sections.length === 1 && missing !== 0) return null;

  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  if (groups.length !== 8) return null;
  const values = groups.map((group) =>
    /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : Number.NaN,
  );
  if (values.some((value) => !Number.isFinite(value))) return null;
  if (ipv4Tail) {
    values[6] = ipv4Tail[0]!;
    values[7] = ipv4Tail[1]!;
  }
  return values;
}

/** Returns true for non-public IPv4/IPv6 addresses and malformed inputs. */
export function isUnroutableIpAddress(ip: string): boolean {
  let raw = ip.trim();
  if (!raw) return true;

  if (raw.startsWith("[") && raw.endsWith("]")) {
    raw = raw.slice(1, -1);
  }

  const family = isIP(raw);
  if (family === 4) {
    return isUnroutableIpv4Octets(raw.split(".").map((part) => Number(part)));
  }

  if (family === 6) {
    const groups = parseIpv6Groups(raw);
    if (!groups) return true;
    const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];

    if (groups.every((group) => group === 0)) return true; // :: unspecified
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
      return true; // ::1 loopback
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
      return true; // IPv4-mapped ::ffff:0:0/96
    }
    if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
      return true; // IPv4-compatible ::/96
    }
    if (g0 === 0x0064 && g1 === 0xff9b) {
      return true; // NAT64 64:ff9b::/96
    }
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }

  return true;
}

/** Resolves a hostname and rejects it if any answer is non-public. */
export async function resolveAndValidateHost(
  domain: string,
  resolver: StellarTomlDnsResolver | StellarTomlDnsLookup = defaultDnsResolver,
): Promise<string[]> {
  const lookup = typeof resolver === "function" ? resolver : resolver.lookup;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(domain, { all: true });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`DnsResolutionFailed:${domain}:${detail}`);
  }
  if (!addresses || addresses.length === 0) {
    throw new Error(`DnsResolutionFailed:${domain}`);
  }
  for (const entry of addresses) {
    if (isUnroutableIpAddress(entry.address)) {
      throw new Error(`DnsRejection:${entry.address}`);
    }
  }
  return addresses.map((entry) => entry.address);
}

const PRIVATE_OR_LOCAL_HOST_PATTERNS = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /\.localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^\[?::1\]?$/,
  /^\[?::\]$/,
  /^\[?fc00:/i,
  /^\[?fd[0-9a-f]{2}:/i,
  /^\[?fe80:/i,
  /^\[?::ffff:/i,
];

export function isSafePublicDomain(domainInput: string): boolean {
  const cleaned = domainInput.trim().toLowerCase();
  if (!cleaned || cleaned.length > 253) return false;
  if (cleaned.includes("/") || cleaned.includes(":") || cleaned.includes("@")) return false;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(cleaned)) return false;

  for (const pattern of PRIVATE_OR_LOCAL_HOST_PATTERNS) {
    if (pattern.test(cleaned)) {
      return false;
    }
  }
  return true;
}

export function parseStellarTomlAccounts(tomlText: string): {
  signingKey: string | null;
  accounts: string[];
} {
  const signingMatch = tomlText.match(/^\s*SIGNING_KEY\s*=\s*"([^"]+)"/m);
  const signingKey = signingMatch?.[1]?.trim() ?? null;

  const accounts: string[] = [];
  const accountsBlockMatch = tomlText.match(/^\s*ACCOUNTS\s*=\s*\[([\s\S]*?)\]/m);
  if (accountsBlockMatch?.[1]) {
    const strMatches = accountsBlockMatch[1].matchAll(/"([^"]+)"/g);
    for (const m of strMatches) {
      if (m[1]) {
        accounts.push(m[1].trim());
      }
    }
  }

  return { signingKey, accounts };
}

export function buildTomlCacheKey(domain: string): string {
  return `stellar-toml:${domain}`;
}

function evaluateTomlResult(
  domain: string,
  brandAddress: string,
  signingKey: string | null,
  accounts: string[],
): StellarTomlVerifyResult {
  if (signingKey === brandAddress) {
    return {
      verified: true,
      domain,
      matchedField: "SIGNING_KEY",
      signingKey,
      accounts,
    };
  }
  if (accounts.includes(brandAddress)) {
    return {
      verified: true,
      domain,
      matchedField: "ACCOUNTS",
      signingKey,
      accounts,
    };
  }
  return {
    verified: false,
    domain,
    matchedField: null,
    signingKey,
    accounts,
    error: "AddressNotListedInStellarToml",
  };
}

async function readCappedText(res: Response, maxBytes: number): Promise<string | null> {
  const contentLengthHeader =
    typeof res.headers?.get === "function" ? res.headers.get("content-length") : null;
  const contentLength = Number(contentLengthHeader ?? NaN);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return null;
  }

  if (!res.body || typeof res.body.getReader !== "function") {
    if (typeof res.text !== "function") return "";
    const text = await res.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? null : text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function timeoutError(): Error {
  return Object.assign(new Error("RequestTimeout"), { name: "TimeoutError" });
}

/**
 * Fetches `https://<domain>/.well-known/stellar.toml` with SSRF protections and verifies
 * that `brandAddress` appears in either `SIGNING_KEY` or `ACCOUNTS`.
 */
export async function verifyBrandDomainToml(params: {
  domain: string;
  brandAddress: string;
  fetchImpl?: typeof fetch;
  cache?: StellarTomlCacheAdapter;
  cacheTtlSeconds?: number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  dnsLookup?: StellarTomlDnsResolver | StellarTomlDnsLookup;
  dnsResolver?: StellarTomlDnsResolver | StellarTomlDnsLookup;
  forceRefresh?: boolean;
}): Promise<StellarTomlVerifyResult> {
  const domain = params.domain.trim().toLowerCase();
  if (!isSafePublicDomain(domain)) {
    return {
      verified: false,
      domain,
      matchedField: null,
      signingKey: null,
      accounts: [],
      error: "UnsafeOrInvalidDomain",
    };
  }

  const cache = params.cache;
  const cacheKey = buildTomlCacheKey(domain);
  if (cache && !params.forceRefresh) {
    try {
      const cached = await cache.get(cacheKey);
      if (cached) {
        if (cached.error && cached.error !== "AddressNotListedInStellarToml") {
          return cached;
        }
        return evaluateTomlResult(domain, params.brandAddress, cached.signingKey, cached.accounts);
      }
    } catch {
      // A cache outage must not prevent live verification.
    }
  }

  const timeoutMs = params.timeoutMs ?? DEFAULT_TOML_FETCH_TIMEOUT_MS;
  const maxBytes = params.maxResponseBytes ?? DEFAULT_MAX_TOML_RESPONSE_BYTES;
  const fetchFn = params.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return {
      verified: false,
      domain,
      matchedField: null,
      signingKey: null,
      accounts: [],
      error: "FetchUnavailable",
    };
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let timeoutSignal: AbortSignal | undefined;

  const url = `https://${domain}/.well-known/stellar.toml`;
  try {
    // Always validate the resolved addresses. DNS resolution failures are hard
    // errors: failing open would let a rebinding/offline domain reach fetch.
    const customResolver = params.dnsLookup ?? params.dnsResolver;
    const resolver = customResolver ?? defaultDnsResolver;
    try {
      await resolveAndValidateHost(domain, resolver);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A transient DNS outage must fail closed: we cannot prove the host is
      // public, so refuse to fetch the TOML rather than fall back to unchecked I/O.
      return {
        verified: false,
        domain,
        matchedField: null,
        signingKey: null,
        accounts: [],
        error: message.startsWith("DnsResolutionFailed")
          ? "DnsResolutionFailed"
          : message,
      };
    }

    timeoutSignal = AbortSignal.timeout(timeoutMs);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => reject(timeoutError()), timeoutMs);
      timeoutSignal?.addEventListener("abort", () => reject(timeoutError()), { once: true });
    });
    void timeoutPromise.catch(() => undefined);

    const res = await Promise.race([
      fetchFn(url, {
        method: "GET",
        headers: { Accept: "text/plain, application/toml" },
        redirect: "error",
        signal: timeoutSignal,
      }),
      timeoutPromise,
    ]);

    if (!res.ok) {
      return {
        verified: false,
        domain,
        matchedField: null,
        signingKey: null,
        accounts: [],
        error: `HttpStatus:${res.status}`,
      };
    }

    const text = await Promise.race([readCappedText(res, maxBytes), timeoutPromise]);
    if (text === null) {
      return {
        verified: false,
        domain,
        matchedField: null,
        signingKey: null,
        accounts: [],
        error: "ResponseTooLarge",
      };
    }

    const { signingKey, accounts } = parseStellarTomlAccounts(text);
    const result = evaluateTomlResult(domain, params.brandAddress, signingKey, accounts);

    if (cache) {
      const cacheValue: StellarTomlVerifyResult = {
        verified: result.verified,
        domain,
        matchedField: result.matchedField,
        signingKey,
        accounts,
        ...(result.error ? { error: result.error } : {}),
      };
      await cache
        .set(cacheKey, cacheValue, params.cacheTtlSeconds ?? DEFAULT_TOML_CACHE_TTL_SECONDS)
        .catch(() => undefined);
    }

    return result;
  } catch (err) {
    if (
      timeoutSignal?.aborted ||
      (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"))
    ) {
      return {
        verified: false,
        domain,
        matchedField: null,
        signingKey: null,
        accounts: [],
        error: "RequestTimeout",
      };
    }
    return {
      verified: false,
      domain,
      matchedField: null,
      signingKey: null,
      accounts: [],
      error: err instanceof Error ? err.message : "StellarTomlFetchFailed",
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}
