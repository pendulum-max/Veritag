import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type BackendConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import type { RelayerService } from "../src/services/relayer.js";

function makeConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    ...loadConfig({}),
    jwtSecret: "244-test-jwt-secret-key-32-bytes!!",
    batchEncryptionKey: "244-test-encryption-key-32-bytes!!",
    ...overrides,
  };
}

describe("Security headers, CORS allowlist, and TRUST_PROXY (#244)", () => {
  it("applies hardening headers to responses including /docs", async () => {
    const app = createApp({ config: makeConfig(), repo: new InMemoryRepository() });

    const health = await app.request("/health");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(health.headers.get("referrer-policy")).toBeTruthy();
    expect(health.headers.get("strict-transport-security")).toContain("max-age=");
    expect(health.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(health.headers.get("content-security-policy")).not.toContain("unpkg.com");

    const docs = await app.request("/docs");
    expect(docs.status).toBe(200);
    expect(docs.headers.get("x-content-type-options")).toBe("nosniff");
    expect(docs.headers.get("content-security-policy")).toContain("https://unpkg.com");
  });

  it("restricts CORS to the configured allowlist and rejects unknown origins", async () => {
    const app = createApp({
      config: makeConfig({ corsAllowedOrigins: ["https://app.veritag.example"] }),
      repo: new InMemoryRepository(),
    });

    const allowed = await app.request("/health", {
      headers: { Origin: "https://app.veritag.example" },
    });
    expect(allowed.headers.get("access-control-allow-origin")).toBe(
      "https://app.veritag.example",
    );

    const denied = await app.request("/health", {
      headers: { Origin: "https://evil.example" },
    });
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();

    const preflight = await app.request("/v1/files/aa", {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.veritag.example",
        "Access-Control-Request-Method": "DELETE",
      },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://app.veritag.example",
    );
    expect(preflight.headers.get("access-control-allow-methods")).toContain("DELETE");
  });

  it("defaults CORS origins to appBaseUrl when CORS_ALLOWED_ORIGINS is unset", () => {
    const config = loadConfig({
      APP_BASE_URL: "https://app.veritag.example",
    } as NodeJS.ProcessEnv);
    expect(config.corsAllowedOrigins).toEqual(["https://app.veritag.example"]);
  });

  it("parses comma-separated CORS_ALLOWED_ORIGINS and ignores empty entries", () => {
    const config = loadConfig({
      CORS_ALLOWED_ORIGINS: "https://a.example, , https://b.example ",
      APP_BASE_URL: "https://fallback.example",
    } as NodeJS.ProcessEnv);
    expect(config.corsAllowedOrigins).toEqual(["https://a.example", "https://b.example"]);
  });

  it("defaults TRUST_PROXY to false and only enables it for the literal value true", () => {
    expect(loadConfig({} as NodeJS.ProcessEnv).trustProxy).toBe(false);
    expect(loadConfig({ TRUST_PROXY: "1" } as NodeJS.ProcessEnv).trustProxy).toBe(false);
    expect(loadConfig({ TRUST_PROXY: "true" } as NodeJS.ProcessEnv).trustProxy).toBe(true);
  });

  it("trusts proxy headers only when TRUST_PROXY is enabled", async () => {
    const captured: string[] = [];
    const stubRelayer = {
      sponsorFeeBump: async (params: { callerIp: string }) => {
        captured.push(params.callerIp);
        return { feeBumpTxXdr: "", hash: "", feeChargedStroops: 0 };
      },
    };

    const call = async (trustProxy: boolean, headers: Record<string, string>) => {
      captured.length = 0;
      const app = createApp({
        config: makeConfig({ trustProxy }),
        repo: new InMemoryRepository(),
        relayer: stubRelayer as unknown as RelayerService,
      });
      const res = await app.request("/v1/sponsor", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await tokenFor(app, Keypair.random())}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ innerTxXdr: "AAAAAAAAAAAAAAAA" }),
      });
      expect(res.status).toBe(200);
      return captured[0];
    };

    // With proxy trust, the forwarded IP is honored for rate-limit bucketing.
    expect(await call(true, { "X-Forwarded-For": "203.0.113.9" })).toBe("203.0.113.9");
    expect(await call(true, { "X-Forwarded-For": " , 203.0.113.10 " })).toBe("203.0.113.10");
    expect(await call(true, { "X-Real-IP": "203.0.113.11" })).toBe("203.0.113.11");
    // Without proxy trust the headers are ignored and a neutral address is used.
    expect(await call(false, { "X-Forwarded-For": "203.0.113.9" })).toBe("127.0.0.1");
    expect(await call(false, { "X-Real-IP": "203.0.113.11" })).toBe("127.0.0.1");
  });
});

async function tokenFor(app: ReturnType<typeof createApp>, kp: Keypair): Promise<string> {
  const chRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  const challenge = (await chRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
  const verRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  const { token } = (await verRes.json()) as { token: string };
  return token;
}
