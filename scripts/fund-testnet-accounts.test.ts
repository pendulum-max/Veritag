/**
 * fund-testnet-accounts.test.ts
 *
 * Unit tests for the pure helpers exported from fund-testnet-accounts.ts.
 * No network calls are made; fetch is stubbed via vi.stubGlobal.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  normalizeRole,
  parseArgs,
  createKeypairForRole,
  maskSecretKey,
  formatEnvFile,
  fundViaFriendbot,
} from "./fund-testnet-accounts";

// ---------------------------------------------------------------------------
// normalizeRole
// ---------------------------------------------------------------------------

describe("normalizeRole", () => {
  it("uppercases and trims whitespace", () => {
    expect(normalizeRole("  admin  ")).toBe("ADMIN");
  });

  it("replaces non-alphanumeric runs with a single underscore", () => {
    expect(normalizeRole("brand-a")).toBe("BRAND_A");
    expect(normalizeRole("service center")).toBe("SERVICE_CENTER");
    expect(normalizeRole("foo--bar__baz")).toBe("FOO_BAR_BAZ");
  });

  it("strips leading and trailing underscores", () => {
    expect(normalizeRole("-admin-")).toBe("ADMIN");
  });

  it("handles already-normalized input", () => {
    expect(normalizeRole("CONSUMER_1")).toBe("CONSUMER_1");
  });
});

// ---------------------------------------------------------------------------
// parseArgs
// ---------------------------------------------------------------------------

describe("parseArgs", () => {
  it("returns default roles when no flags are given", () => {
    const opts = parseArgs([]);
    expect(opts.roles).toEqual(["ADMIN", "BRAND_A", "BRAND_B", "SERVICE_CENTER", "CONSUMER_1", "CONSUMER_2"]);
    expect(opts.deterministic).toBe(false);
    expect(opts.showSecrets).toBe(false);
    expect(opts.maxRetries).toBe(5);
    expect(opts.outFile).toBe(".env.test");
  });

  it("parses --roles into normalized role list", () => {
    const opts = parseArgs(["--roles", "admin,brand-a,service center"]);
    expect(opts.roles).toEqual(["ADMIN", "BRAND_A", "SERVICE_CENTER"]);
  });

  it("parses --count into ACCOUNT_N roles", () => {
    const opts = parseArgs(["--count", "3"]);
    expect(opts.roles).toEqual(["ACCOUNT_1", "ACCOUNT_2", "ACCOUNT_3"]);
  });

  it("throws on invalid --count", () => {
    expect(() => parseArgs(["--count", "0"])).toThrow("Invalid --count value");
    expect(() => parseArgs(["--count", "abc"])).toThrow("Invalid --count value");
  });

  it("sets deterministic=true for --deterministic", () => {
    expect(parseArgs(["--deterministic"]).deterministic).toBe(true);
  });

  it("sets deterministic=true and captures seedPrefix for --seed", () => {
    const opts = parseArgs(["--seed", "my-seed"]);
    expect(opts.deterministic).toBe(true);
    expect(opts.seedPrefix).toBe("my-seed");
  });

  it("sets showSecrets=true for --show-secrets", () => {
    expect(parseArgs(["--show-secrets"]).showSecrets).toBe(true);
  });

  it("sets friendbotUrl from --friendbot-url", () => {
    const opts = parseArgs(["--friendbot-url", "http://localhost:8000/friendbot"]);
    expect(opts.friendbotUrl).toBe("http://localhost:8000/friendbot");
  });

  it("sets maxRetries from --retries", () => {
    expect(parseArgs(["--retries", "3"]).maxRetries).toBe(3);
  });

  it("sets outFile from --out", () => {
    expect(parseArgs(["--out", "my.env"]).outFile).toBe("my.env");
  });

  it("throws when roles list resolves to empty", () => {
    // --roles with only separators produces no valid roles
    expect(() => parseArgs(["--roles", ",,,"])).toThrow("At least one account role");
  });

  it("reads FRIENDBOT_URL from the environment when no flag is given", () => {
    const original = process.env.FRIENDBOT_URL;
    try {
      process.env.FRIENDBOT_URL = "http://local-friendbot/";
      const opts = parseArgs([]);
      expect(opts.friendbotUrl).toBe("http://local-friendbot/");
    } finally {
      if (original === undefined) {
        delete process.env.FRIENDBOT_URL;
      } else {
        process.env.FRIENDBOT_URL = original;
      }
    }
  });
});

// ---------------------------------------------------------------------------
// createKeypairForRole
// ---------------------------------------------------------------------------

describe("createKeypairForRole", () => {
  it("produces a different keypair on each call in random mode", () => {
    const kp1 = createKeypairForRole("ADMIN", false, "seed");
    const kp2 = createKeypairForRole("ADMIN", false, "seed");
    // Statistically certain to differ; both must be valid Stellar keypairs
    expect(kp1.publicKey()).toMatch(/^G[A-Z2-7]{55}$/);
    expect(kp1.publicKey()).not.toBe(kp2.publicKey());
  });

  it("produces the same keypair for the same role+seed in deterministic mode", () => {
    const kp1 = createKeypairForRole("ADMIN", true, "veritag-testnet-seed");
    const kp2 = createKeypairForRole("ADMIN", true, "veritag-testnet-seed");
    expect(kp1.publicKey()).toBe(kp2.publicKey());
    expect(kp1.secret()).toBe(kp2.secret());
  });

  it("produces different keypairs for different roles in deterministic mode", () => {
    const kp1 = createKeypairForRole("ADMIN", true, "seed");
    const kp2 = createKeypairForRole("BRAND_A", true, "seed");
    expect(kp1.publicKey()).not.toBe(kp2.publicKey());
  });

  it("produces different keypairs for different seed prefixes in deterministic mode", () => {
    const kp1 = createKeypairForRole("ADMIN", true, "seed-a");
    const kp2 = createKeypairForRole("ADMIN", true, "seed-b");
    expect(kp1.publicKey()).not.toBe(kp2.publicKey());
  });
});

// ---------------------------------------------------------------------------
// maskSecretKey
// ---------------------------------------------------------------------------

describe("maskSecretKey", () => {
  it("masks a normal-length Stellar secret key", () => {
    // Stellar secret keys start with S and are 56 characters
    const secret = "SCZANGBA5XTOTQKFYX12QLUVQ5WOPX5WKWKR5WKWKR5WKWKR5WKW";
    const masked = maskSecretKey(secret);
    expect(masked).toMatch(/^S[A-Z0-9]{3}\*{3}\.\.\.\*{3}$/);
    expect(masked).not.toContain(secret.slice(4));
  });

  it("masks a very short secret safely", () => {
    expect(maskSecretKey("SABCD")).toBe("S***...***");
  });

  it("preserves only the first four characters", () => {
    const secret = "SABCDEFGHIJKLMNOP";
    expect(maskSecretKey(secret).startsWith("SABC")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// formatEnvFile
// ---------------------------------------------------------------------------

describe("formatEnvFile", () => {
  const accounts = [
    { role: "ADMIN", publicKey: "GADMIN000", secretKey: "SADMIN000", xlmBalance: "10000.0000000" },
    { role: "BRAND_A", publicKey: "GBRAND000", secretKey: "SBRAND000", xlmBalance: "10000.0000000" },
  ];

  it("includes both public and secret keys for every account", () => {
    const env = formatEnvFile(accounts, false);
    expect(env).toContain("TESTNET_ADMIN_PUBLIC_KEY=GADMIN000");
    expect(env).toContain("TESTNET_ADMIN_SECRET_KEY=SADMIN000");
    expect(env).toContain("TESTNET_BRAND_A_PUBLIC_KEY=GBRAND000");
    expect(env).toContain("TESTNET_BRAND_A_SECRET_KEY=SBRAND000");
  });

  it("includes STELLAR_NETWORK and HORIZON_URL", () => {
    const env = formatEnvFile(accounts, false);
    expect(env).toContain("STELLAR_NETWORK=testnet");
    expect(env).toContain("HORIZON_URL=");
  });

  it("includes the balance in the comment line", () => {
    const env = formatEnvFile(accounts, false);
    expect(env).toContain("# ADMIN (Testnet XLM: 10000.0000000)");
  });

  it("records the correct mode in the header comment", () => {
    expect(formatEnvFile(accounts, true)).toContain("# Mode: deterministic");
    expect(formatEnvFile(accounts, false)).toContain("# Mode: random");
  });
});

// ---------------------------------------------------------------------------
// fundViaFriendbot — fetch stubbing via vi.stubGlobal
// ---------------------------------------------------------------------------

function makeFetchStub(responses: Array<{ ok: boolean; status: number; body: string }>) {
  let call = 0;
  return vi.fn(async () => {
    const r = responses[Math.min(call++, responses.length - 1)]!;
    return {
      ok: r.ok,
      status: r.status,
      text: async () => r.body,
    } as unknown as Response;
  });
}

describe("fundViaFriendbot", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("resolves immediately on HTTP 200", async () => {
    vi.stubGlobal("fetch", makeFetchStub([{ ok: true, status: 200, body: "" }]));
    await expect(
      fundViaFriendbot("GPUBKEY", 3, "https://friendbot.example"),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("resolves when account already exists (400 + createaccountalreadyexist)", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetchStub([{ ok: false, status: 400, body: "CreateAccountAlreadyExist" }]),
    );
    await expect(
      fundViaFriendbot("GPUBKEY", 3, "https://friendbot.example"),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("throws immediately on a non-retryable 4xx without retrying", async () => {
    const stub = makeFetchStub([{ ok: false, status: 403, body: "Forbidden" }]);
    vi.stubGlobal("fetch", stub);

    const promise = fundViaFriendbot("GPUBKEY", 5, "https://friendbot.example");
    // No timers to advance — the throw should happen synchronously in the loop
    await expect(promise).rejects.toThrow("Friendbot HTTP 403: Forbidden");
    // Must NOT have retried
    expect(stub).toHaveBeenCalledTimes(1);
  });

  it("retries on 429 and succeeds on the next attempt", async () => {
    const stub = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => "rate limited" } as unknown as Response)
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => "" } as unknown as Response);
    vi.stubGlobal("fetch", stub);

    const promise = fundViaFriendbot("GPUBKEY", 3, "https://friendbot.example");
    // Advance past the first backoff (1 000 ms)
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(promise).resolves.toBeUndefined();
    expect(stub).toHaveBeenCalledTimes(2);
  });

  it("retries on 500 and throws after maxRetries", async () => {
    const stub = makeFetchStub([{ ok: false, status: 503, body: "Service Unavailable" }]);
    vi.stubGlobal("fetch", stub);

    const promise = fundViaFriendbot("GPUBKEY", 3, "https://friendbot.example");
    const assertion = expect(promise).rejects.toThrow("Friendbot HTTP 503");
    // Advance past all backoffs: 1 000 ms + 2 000 ms = 3 000 ms
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    expect(stub).toHaveBeenCalledTimes(3);
  });

  it("uses the provided friendbotUrl in the request", async () => {
    const stub = makeFetchStub([{ ok: true, status: 200, body: "" }]);
    vi.stubGlobal("fetch", stub);
    await fundViaFriendbot("GPUBKEY", 1, "http://localhost:8000/friendbot");
    expect(stub).toHaveBeenCalledWith(
      expect.stringContaining("http://localhost:8000/friendbot"),
    );
  });
});
