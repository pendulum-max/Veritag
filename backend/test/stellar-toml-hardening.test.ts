import { describe, expect, it, vi } from "vitest";
import {
  buildTomlCacheKey,
  DEFAULT_MAX_TOML_RESPONSE_BYTES,
  isUnroutableIpAddress,
  resolveAndValidateHost,
  type StellarTomlCacheAdapter,
  type StellarTomlVerifyResult,
  verifyBrandDomainToml,
} from "../src/services/stellar-toml.js";

const BRAND = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const PUBLIC_RESOLVER = {
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
};
const PRIVATE_RESOLVER = {
  lookup: async () => [{ address: "10.0.0.5", family: 4 }],
};

function memoryCache(): { cache: StellarTomlCacheAdapter; store: Map<string, StellarTomlVerifyResult> } {
  const store = new Map<string, StellarTomlVerifyResult>();
  return {
    store,
    cache: {
      get: async (key) => store.get(key) ?? null,
      set: async (key, value) => {
        store.set(key, value);
      },
    },
  };
}

describe("stellar.toml SSRF hardening (#242)", () => {
  it("classifies unroutable IPv4 and IPv6 addresses and malformed input", () => {
    const unroutable = [
      "",
      "not-an-ip",
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.10",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "0:0:0:0:0:ffff:7f00:1",
      "::127.0.0.1",
      "64:ff9b::8.8.8.8",
      "[::1]",
    ];
    for (const ip of unroutable) {
      expect(isUnroutableIpAddress(ip), ip).toBe(true);
    }

    const routable = [
      "1.1.1.1",
      "8.8.8.8",
      "93.184.216.34",
      "172.32.0.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
      "2001:db8::1",
    ];
    for (const ip of routable) {
      expect(isUnroutableIpAddress(ip), ip).toBe(false);
    }
  });

  it("rejects hostnames that resolve to any private address", async () => {
    await expect(resolveAndValidateHost("evil.example", PRIVATE_RESOLVER)).rejects.toThrow(
      "DnsRejection:10.0.0.5",
    );

    await expect(
      resolveAndValidateHost("mixed.example", {
        lookup: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "fd00::1", family: 6 },
        ],
      }),
    ).rejects.toThrow("DnsRejection:fd00::1");

    await expect(resolveAndValidateHost("ok.example", PUBLIC_RESOLVER)).resolves.toEqual([
      "93.184.216.34",
    ]);
  });

  it("accepts a plain lookup function as an injectable resolver", async () => {
    const lookup = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
    await expect(resolveAndValidateHost("ok.example", lookup)).resolves.toEqual(["8.8.8.8"]);
    expect(lookup).toHaveBeenCalledWith("ok.example", { all: true });
  });

  it("does not fetch when DNS resolves to a private address", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await verifyBrandDomainToml({
      domain: "evil.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PRIVATE_RESOLVER,
    });

    expect(result.verified).toBe(false);
    expect(result.error).toBe("DnsRejection:10.0.0.5");
    expect(fetchImpl).not.toHaveBeenCalled();

    const aliased = await verifyBrandDomainToml({
      domain: "evil-alias.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsResolver: PRIVATE_RESOLVER,
    });
    expect(aliased.verified).toBe(false);
    expect(aliased.error).toBe("DnsRejection:10.0.0.5");
  });

  it("times out hanging requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise<Response>(() => undefined));
    const startedAt = Date.now();
    const result = await verifyBrandDomainToml({
      domain: "slow.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PUBLIC_RESOLVER,
      timeoutMs: 25,
    });

    expect(result.verified).toBe(false);
    expect(result.error).toBe("RequestTimeout");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("rejects responses larger than maxResponseBytes", async () => {
    const oversized = `SIGNING_KEY="${BRAND}"\n${"x".repeat(2_048)}`;
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(oversized, { status: 200 }));
    const result = await verifyBrandDomainToml({
      domain: "big.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PUBLIC_RESOLVER,
      maxResponseBytes: 1_024,
    });

    expect(result.verified).toBe(false);
    expect(result.error).toBe("ResponseTooLarge");
  });

  it("enforces the 128 KB default cap on lightweight mock responses", async () => {
    const oversized = "a".repeat(DEFAULT_MAX_TOML_RESPONSE_BYTES + 1);
    const mockResponse = {
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => oversized,
    } as unknown as Response;
    const fetchImpl = vi.fn<typeof fetch>(async () => mockResponse);

    const result = await verifyBrandDomainToml({
      domain: "big-mock.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PUBLIC_RESOLVER,
    });

    expect(result.verified).toBe(false);
    expect(result.error).toBe("ResponseTooLarge");
  });

  it("reads a successful lightweight mock response", async () => {
    const mockResponse = {
      ok: true,
      status: 200,
      text: async () => `SIGNING_KEY="${BRAND}"\n`,
    } as unknown as Response;
    const fetchImpl = vi.fn<typeof fetch>(async () => mockResponse);

    const result = await verifyBrandDomainToml({
      domain: "mock.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PUBLIC_RESOLVER,
    });

    expect(result.verified).toBe(true);
    expect(result.matchedField).toBe("SIGNING_KEY");
  });

  it("caches successful TOML lookups and serves cache hits without refetching", async () => {
    const { cache, store } = memoryCache();
    const fetchImpl = vi.fn<typeof fetch>(
      async () => new Response(`SIGNING_KEY="${BRAND}"\n`, { status: 200 }),
    );
    const params = {
      domain: "cached.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PUBLIC_RESOLVER,
      cache,
    };

    const first = await verifyBrandDomainToml(params);
    expect(first.verified).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(store.has(buildTomlCacheKey("cached.example"))).toBe(true);

    const second = await verifyBrandDomainToml(params);
    expect(second.verified).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not cache DNS rejections or failed fetches", async () => {
    const { cache, store } = memoryCache();
    const fetchImpl = vi.fn<typeof fetch>();

    const rejected = await verifyBrandDomainToml({
      domain: "private.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: PRIVATE_RESOLVER,
      cache,
    });
    expect(rejected.verified).toBe(false);
    expect(store.size).toBe(0);
  });
});

describe("stellar.toml DNS fail-closed behaviour (#242)", () => {
  it("refuses to fetch when DNS resolution fails, even with a custom fetchImpl", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(`SIGNING_KEY="${BRAND}"\n`, { status: 200 }));
    const result = await verifyBrandDomainToml({
      domain: "unresolvable.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    expect(result.verified).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses to fetch when DNS returns no addresses", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await verifyBrandDomainToml({
      domain: "empty.example",
      brandAddress: BRAND,
      fetchImpl,
      dnsLookup: async () => [],
    });
    expect(result.verified).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
