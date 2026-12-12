import { Keypair } from "@stellar/stellar-sdk";
import { sha256 } from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import type { CreateAppOptions } from "../src/app.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import {
  type BatchRecord,
  type BatchUnitProvisionRecord,
  InMemoryRepository,
  type UnitRecord,
} from "../src/db/repository.js";
import { AuthService, SlidingWindowRateLimiter } from "../src/services/auth.js";
import { buildProductionBatch, decryptSecret } from "../src/services/merkle.js";

const JWT_SECRET = "api-authorization-test-secret";
const ENCRYPTION_KEY = JWT_SECRET;

function makeApp(options: CreateAppOptions = {}) {
  return createApp({
    config: { ...loadConfig({}), jwtSecret: JWT_SECRET },
    ...options,
  });
}

function bearer(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function jsonHeaders(token?: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(token ? bearer(token) : {}),
  };
}

async function authenticate(
  app: ReturnType<typeof createApp>,
  kp: Keypair,
): Promise<string> {
  const challengeRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  expect(challengeRes.status).toBe(200);
  const challenge = (await challengeRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
  const verifyRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  expect(verifyRes.status).toBe(200);
  return ((await verifyRes.json()) as { token: string }).token;
}

async function seedBrand(
  repo: InMemoryRepository,
  kp: Keypair,
  overrides: { verified?: boolean; domain?: string } = {},
): Promise<void> {
  await repo.upsertBrand({
    address: kp.publicKey(),
    admin: kp.publicKey(),
    domain: overrides.domain ?? "brand.example.com",
    verified: overrides.verified ?? true,
    createdAt: new Date().toISOString(),
  });
}

async function seedBatch(
  repo: InMemoryRepository,
  brand: string,
  batchCode: string,
  serials: string[] = ["SN-1"],
  warrantyMonths = 24,
): Promise<{ batch: BatchRecord; units: BatchUnitProvisionRecord[] }> {
  const built = buildProductionBatch({
    brand,
    batchCode,
    warrantyMonths,
    productMeta: { model: "Authz" },
    serials,
    encryptionKeySecret: ENCRYPTION_KEY,
  });
  await repo.insertBatch(built.batch, built.units);
  return built;
}

async function seedProvision(
  repo: InMemoryRepository,
  brand: string,
): Promise<{
  batch: BatchRecord;
  provision: BatchUnitProvisionRecord;
  secret: string;
  unitId: string;
  serial: string;
}> {
  const built = await seedBatch(repo, brand, `BATCH-${Math.random().toString(36).slice(2)}`);
  const provision = built.units[0]!;
  return {
    batch: built.batch,
    provision,
    secret: decryptSecret(provision.encryptedSecret!, ENCRYPTION_KEY),
    unitId: provision.unitId,
    serial: provision.serial,
  };
}

async function seedUnit(
  repo: InMemoryRepository,
  brand: string,
  owner: string,
  overrides: Partial<UnitRecord> = {},
): Promise<{
  batch: BatchRecord;
  provision: BatchUnitProvisionRecord;
  secret: string;
  unitId: string;
  serial: string;
}> {
  const { batch, provision, secret, unitId, serial } = await seedProvision(repo, brand);
  const nowSec = Math.floor(Date.now() / 1000);
  const unit: UnitRecord = {
    unitId,
    brand,
    batchId: batch.batchId,
    owner,
    status: "Active",
    activatedAt: nowSec,
    warrantyExpiry: nowSec + 30 * 86_400,
    claimsUsed: 0,
    duplicateAttempts: 0,
    scanCount: 0,
    ...overrides,
  };
  await repo.upsertUnit(unit);
  return { batch, provision, secret, unitId, serial };
}

async function brandWorld() {
  const repo = new InMemoryRepository();
  const app = makeApp({ repo });
  const brandKp = Keypair.random();
  const serviceKp = Keypair.random();
  const aliceKp = Keypair.random();
  const bobKp = Keypair.random();

  await seedBrand(repo, brandKp);
  await repo.setServiceCenter(brandKp.publicKey(), serviceKp.publicKey(), true);

  const brandToken = await authenticate(app, brandKp);
  const serviceToken = await authenticate(app, serviceKp);
  const aliceToken = await authenticate(app, aliceKp);
  const bobToken = await authenticate(app, bobKp);

  return {
    repo,
    app,
    brandKp,
    serviceKp,
    aliceKp,
    bobKp,
    brandToken,
    serviceToken,
    aliceToken,
    bobToken,
  };
}

describe("authentication guards on /v1 routes", () => {
  it("returns 401 for missing, malformed, foreign, and expired bearer tokens", async () => {
    const app = makeApp();
    const account = Keypair.random().publicKey();
    const auth = new AuthService(JWT_SECRET);

    const protectedRequests: Array<[string, string, unknown?]> = [
      ["GET", "/v1/brands/me"],
      ["GET", `/v1/owners/${account}/units`],
      ["POST", "/v1/brands/register", { domain: "brand.example.com" }],
      ["POST", "/v1/claims", { unitId: "a".repeat(64), serviceCenter: account }],
      ["POST", "/v1/files", { contentBase64: "aGk=", mime: "text/plain" }],
      ["POST", "/v1/sponsor", { innerTxXdr: "x".repeat(16) }],
      ["POST", "/v1/maintenance/ttl-sweep"],
      ["GET", `/v1/service-centers/${account}/claims`],
    ];

    for (const [method, path, body] of protectedRequests) {
      const res = await app.request(path, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }

    const notBearer = await app.request("/v1/brands/me", {
      headers: { Authorization: "Token abc" },
    });
    expect(notBearer.status).toBe(401);

    const malformed = await app.request("/v1/brands/me", {
      headers: bearer("not-a-jwt"),
    });
    expect(malformed.status).toBe(401);

    const foreign = await app.request("/v1/brands/me", {
      headers: bearer(new AuthService("other-secret").signToken(account)),
    });
    expect(foreign.status).toBe(401);

    const expired = await app.request("/v1/brands/me", {
      headers: bearer(auth.signToken(account, -10)),
    });
    expect(expired.status).toBe(401);
  });
});

describe("authorization matrix on /v1 routes", () => {
  it("forbids non-owners from owner, transfer, claim, and service-center views", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());

    const ownerView = await world.app.request(
      `/v1/owners/${world.aliceKp.publicKey()}/units`,
      { headers: bearer(world.bobToken) },
    );
    expect(ownerView.status).toBe(403);

    const transfer = await world.app.request("/v1/transfer/offer", {
      method: "POST",
      headers: jsonHeaders(world.bobToken),
      body: JSON.stringify({ unitId: seeded.unitId, ttlSeconds: 60 }),
    });
    expect(transfer.status).toBe(403);
    expect(((await transfer.json()) as { error: string }).error).toBe("NotAuthorized");

    const claim = await world.app.request("/v1/claims", {
      method: "POST",
      headers: jsonHeaders(world.bobToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        serviceCenter: world.serviceKp.publicKey(),
      }),
    });
    expect(claim.status).toBe(403);

    const scView = await world.app.request(
      `/v1/service-centers/${world.serviceKp.publicKey()}/claims`,
      { headers: bearer(world.aliceToken) },
    );
    expect(scView.status).toBe(403);
  });

  it("blocks unverified brands from service centers, batches, and domain verification", async () => {
    const repo = new InMemoryRepository();
    const app = makeApp({ repo });
    const brandKp = Keypair.random();
    await seedBrand(repo, brandKp, { verified: false, domain: "localhost" });
    const token = await authenticate(app, brandKp);

    const scRes = await app.request("/v1/brands/service-centers", {
      method: "POST",
      headers: jsonHeaders(token),
      body: JSON.stringify({ serviceCenter: Keypair.random().publicKey() }),
    });
    expect(scRes.status).toBe(403);
    expect(((await scRes.json()) as { error: string }).error).toBe("BrandNotVerified");

    const batchRes = await app.request("/v1/brands/batches", {
      method: "POST",
      headers: jsonHeaders(token),
      body: JSON.stringify({
        batchCode: "UNVERIFIED",
        warrantyMonths: 12,
        productMeta: "meta",
        count: 1,
      }),
    });
    expect(batchRes.status).toBe(403);
    expect(((await batchRes.json()) as { error: string }).error).toBe("BrandNotVerified");

    const tomlRes = await app.request("/v1/brands/verify-domain", {
      method: "POST",
      headers: bearer(token),
    });
    expect(tomlRes.status).toBe(422);
    expect(((await tomlRes.json()) as { verified: boolean }).verified).toBe(false);
  });

  it("returns 404 for unknown units, batches, files, wallets, offers, and claims", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());
    const unknown = "9".repeat(64);
    const strangerKp = Keypair.random();
    const strangerToken = await authenticate(world.app, strangerKp);

    const expectations: Array<[string, string, unknown?, string?]> = [
      ["GET", `/v1/units/${unknown}`, undefined, world.aliceToken],
      ["GET", `/v1/files/${unknown}`, undefined, undefined],
      ["GET", "/v1/wallets/passkey/missing-credential", undefined, undefined],
      ["POST", "/v1/transfer/offer", { unitId: unknown, ttlSeconds: 60 }, world.aliceToken],
      [
        "POST",
        "/v1/claims",
        { unitId: unknown, serviceCenter: world.serviceKp.publicKey() },
        world.aliceToken,
      ],
      ["POST", "/v1/brands/verify-domain", undefined, strangerToken],
      ["GET", `/v1/brands/batches/${unknown}/export`, undefined, world.brandToken],
      ["POST", "/v1/brands/recall", { mode: "batch", batchId: unknown, reason: "test" }, world.brandToken],
      ["POST", "/v1/brands/recall", { mode: "unit", unitId: unknown, reason: "test" }, world.brandToken],
      [
        "POST",
        "/v1/activate",
        {
          brand: world.brandKp.publicKey(),
          batchId: unknown,
          serial: "SN-X",
          secret: "secret",
          firstOwner: world.aliceKp.publicKey(),
        },
        undefined,
      ],
      [
        "POST",
        "/v1/transfer/redeem",
        { unitId: seeded.unitId, code: "CODE" },
        world.aliceToken,
      ],
      [
        "POST",
        "/v1/claims/99/resolve",
        { unitId: seeded.unitId, outcome: "Repaired", reportHash: "a".repeat(64) },
        world.serviceToken,
      ],
    ];

    for (const [method, path, body, token] of expectations) {
      const res = await world.app.request(path, {
        method,
        headers: token
          ? body
            ? jsonHeaders(token)
            : bearer(token)
          : body
            ? { "Content-Type": "application/json" }
            : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  it("returns 400 for malformed identifiers, payloads, proofs, and codes", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());

    const expectations: Array<[string, string, unknown?, string?, string?]> = [
      ["GET", `/v1/verify/${world.brandKp.publicKey()}/${"zz".repeat(32)}/SN-1`, undefined, undefined, "Invalid 32-byte hex batch ID"],
      ["GET", `/v1/verify/not-an-address/${"aa".repeat(32)}/SN-1`, undefined, undefined, "Invalid Stellar brand address"],
      ["GET", "/v1/files/not-a-hash", undefined, undefined, "Invalid file hash"],
      ["POST", "/v1/auth/challenge", { account: "short" }, undefined, "Invalid account"],
      ["POST", "/v1/auth/verify", {}, undefined, "Invalid payload"],
      [
        "POST",
        "/v1/wallets/passkey",
        { credentialId: "cred-1", publicKeyHex: "zz".repeat(64) },
        undefined,
        undefined,
      ],
      ["POST", "/v1/brands/register", { domain: "x" }, world.brandToken, "Invalid brand payload"],
      ["POST", "/v1/transfer/offer", { unitId: "short" }, world.aliceToken, "Invalid offer payload"],
      ["POST", "/v1/claims/abc/resolve", {}, world.serviceToken, "Invalid claim ID"],
      ["POST", "/v1/sponsor", { innerTxXdr: "not-a-valid-xdr-at-all" }, world.aliceToken, undefined],
    ];

    for (const [method, path, body, token, expectedError] of expectations) {
      const res = await world.app.request(path, {
        method,
        headers: token ? jsonHeaders(token) : body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `${method} ${path}`).toBe(400);
      if (expectedError) {
        expect(((await res.json()) as { error: string }).error).toBe(expectedError);
      }
    }

    const badProof = await world.app.request("/v1/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brand: world.brandKp.publicKey(),
        batchId: seeded.batch.batchId,
        serial: seeded.serial,
        secret: seeded.secret,
        firstOwner: world.aliceKp.publicKey(),
        proof: ["00".repeat(32)],
      }),
    });
    expect(badProof.status).toBe(400);
    expect(((await badProof.json()) as { error: string }).error).toBe("InvalidProof");

    await world.repo.setTransferOffer({
      unitId: seeded.unitId,
      codeHash: sha256("RIGHT-CODE").toString("hex"),
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });
    const wrongCode = await world.app.request("/v1/transfer/redeem", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({ unitId: seeded.unitId, code: "WRONG-CODE" }),
    });
    expect(wrongCode.status).toBe(400);
    expect(((await wrongCode.json()) as { error: string }).error).toBe("InvalidTransferCode");
  });

  it("returns 409 for duplicate activation, recalled batches, inactive units, claim limits, and expired warranty", async () => {
    const world = await brandWorld();
    const seeded = await seedProvision(world.repo, world.brandKp.publicKey());

    const activateBody = JSON.stringify({
      brand: world.brandKp.publicKey(),
      batchId: seeded.batch.batchId,
      serial: seeded.serial,
      secret: seeded.secret,
      firstOwner: world.aliceKp.publicKey(),
    });
    const firstActivation = await world.app.request("/v1/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: activateBody,
    });
    expect(firstActivation.status).toBe(201);
    const duplicateActivation = await world.app.request("/v1/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: activateBody,
    });
    expect(duplicateActivation.status).toBe(409);

    const recalled = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());
    await world.repo.markBatchRecalled(world.brandKp.publicKey(), recalled.batch.batchId, "f".repeat(64));
    const recalledActivation = await world.app.request("/v1/activate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        brand: world.brandKp.publicKey(),
        batchId: recalled.batch.batchId,
        serial: recalled.serial,
        secret: recalled.secret,
        firstOwner: world.aliceKp.publicKey(),
      }),
    });
    expect(recalledActivation.status).toBe(409);
    expect(((await recalledActivation.json()) as { error: string }).error).toBe("BatchRecalled");

    const flagged = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey(), {
      status: "Flagged",
    });
    const flaggedTransfer = await world.app.request("/v1/transfer/offer", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({ unitId: flagged.unitId, ttlSeconds: 60 }),
    });
    expect(flaggedTransfer.status).toBe(409);
    expect(((await flaggedTransfer.json()) as { error: string }).error).toBe("UnitFlagged");

    const claimLimited = await seedUnit(
      world.repo,
      world.brandKp.publicKey(),
      world.aliceKp.publicKey(),
      { claimsUsed: 5 },
    );
    const claimLimitRes = await world.app.request("/v1/claims", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({
        unitId: claimLimited.unitId,
        serviceCenter: world.serviceKp.publicKey(),
      }),
    });
    expect(claimLimitRes.status).toBe(409);
    expect(((await claimLimitRes.json()) as { error: string }).error).toBe("ClaimLimitReached");

    const expiredWarranty = await seedUnit(
      world.repo,
      world.brandKp.publicKey(),
      world.aliceKp.publicKey(),
      { warrantyExpiry: Math.floor(Date.now() / 1000) - 60 },
    );
    const warrantyRes = await world.app.request("/v1/claims", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({
        unitId: expiredWarranty.unitId,
        serviceCenter: world.serviceKp.publicKey(),
      }),
    });
    expect(warrantyRes.status).toBe(409);
    expect(((await warrantyRes.json()) as { error: string }).error).toBe("WarrantyExpired");

    await world.repo.upsertClaim({
      unitId: seeded.unitId,
      claimId: 1,
      serviceCenter: world.serviceKp.publicKey(),
      outcome: "Repaired",
      reportHash: "a".repeat(64),
      filedAt: Math.floor(Date.now() / 1000),
      resolvedAt: Math.floor(Date.now() / 1000),
    });
    const alreadyResolved = await world.app.request("/v1/claims/1/resolve", {
      method: "POST",
      headers: jsonHeaders(world.serviceToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        outcome: "Approved",
        reportHash: "b".repeat(64),
      }),
    });
    expect(alreadyResolved.status).toBe(409);
    expect(((await alreadyResolved.json()) as { error: string }).error).toBe("ClaimAlreadyResolved");
  });

  it("returns 410 for expired transfer offers and purged exports", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());

    await world.repo.setTransferOffer({
      unitId: seeded.unitId,
      codeHash: sha256("EXPIRED-CODE").toString("hex"),
      expiresAt: Math.floor(Date.now() / 1000) - 1,
    });
    const expiredRedeem = await world.app.request("/v1/transfer/redeem", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({ unitId: seeded.unitId, code: "EXPIRED-CODE" }),
    });
    expect(expiredRedeem.status).toBe(410);
    expect(((await expiredRedeem.json()) as { error: string }).error).toBe("TransferOfferExpired");

    const exportPath = `/v1/brands/batches/${seeded.batch.batchId}/export`;
    const purged = await world.app.request(`${exportPath}?purge=true&qrSvg=false`, {
      headers: bearer(world.brandToken),
    });
    expect(purged.status).toBe(200);
    const afterPurge = await world.app.request(exportPath, {
      headers: bearer(world.brandToken),
    });
    expect(afterPurge.status).toBe(410);
    expect(((await afterPurge.json()) as { error: string }).error).toBe("SecretsAlreadyPurged");
  });

  it("returns 413 for oversized file uploads", async () => {
    const world = await brandWorld();
    const oversized = Buffer.alloc(10 * 1024 * 1024 + 1, 7).toString("base64");

    const res = await world.app.request("/v1/files", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({ contentBase64: oversized, mime: "application/octet-stream" }),
    });
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: string }).error).toContain("10MB");
  });

  it("returns 429 with rate-limit headers once the window is exhausted", async () => {
    const app = makeApp({ rateLimiter: new SlidingWindowRateLimiter(1, 60_000) });
    const kp = Keypair.random();
    const body = JSON.stringify({ account: kp.publicKey() });

    const first = await app.request("/v1/auth/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("X-RateLimit-Limit")).toBe("1");
    expect(first.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(first.headers.get("X-RateLimit-Reset")).toMatch(/^\d+$/);

    const second = await app.request("/v1/auth/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: string }).error).toBe("RateLimitExceeded");
  });

  it("retires a unit when a service center resolves a claim as Replaced", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());

    const claimRes = await world.app.request("/v1/claims", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        serviceCenter: world.serviceKp.publicKey(),
      }),
    });
    expect(claimRes.status).toBe(201);

    const resolveRes = await world.app.request("/v1/claims/1/resolve", {
      method: "POST",
      headers: jsonHeaders(world.serviceToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        outcome: "Replaced",
        reportHash: "a".repeat(64),
      }),
    });
    expect(resolveRes.status).toBe(200);

    expect((await world.repo.getUnit(seeded.unitId))?.status).toBe("Retired");
    const verifyRes = await world.app.request(
      `/v1/verify/${world.brandKp.publicKey()}/${seeded.batch.batchId}/${seeded.serial}`,
    );
    expect(((await verifyRes.json()) as { status: string }).status).toBe("Retired");

    const transfer = await world.app.request("/v1/transfer/offer", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({ unitId: seeded.unitId, ttlSeconds: 60 }),
    });
    expect(transfer.status).toBe(409);
    expect(((await transfer.json()) as { error: string }).error).toBe("UnitRetired");
  });

  it("flags a single unit on mode:unit recall, clears offers, and enforces brand ownership", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());
    await world.repo.setTransferOffer({
      unitId: seeded.unitId,
      codeHash: sha256("OFFER").toString("hex"),
      expiresAt: Math.floor(Date.now() / 1000) + 600,
    });

    const otherBrandKp = Keypair.random();
    const otherBrandToken = await authenticate(world.app, otherBrandKp);
    const forbidden = await world.app.request("/v1/brands/recall", {
      method: "POST",
      headers: jsonHeaders(otherBrandToken),
      body: JSON.stringify({ mode: "unit", unitId: seeded.unitId, reason: "not mine" }),
    });
    expect(forbidden.status).toBe(403);
    expect(((await forbidden.json()) as { error: string }).error).toBe("NotAuthorized");

    const recallRes = await world.app.request("/v1/brands/recall", {
      method: "POST",
      headers: jsonHeaders(world.brandToken),
      body: JSON.stringify({ mode: "unit", unitId: seeded.unitId, reason: "gasket defect" }),
    });
    expect(recallRes.status).toBe(200);
    expect(((await recallRes.json()) as { flagged: boolean }).flagged).toBe(true);

    expect((await world.repo.getUnit(seeded.unitId))?.status).toBe("Flagged");
    expect(await world.repo.getTransferOffer(seeded.unitId)).toBeNull();

    const events = await world.repo.getUnitEvents(seeded.unitId);
    expect(events.map((event) => event.type)).toContain("unit_flagged");

    const verifyRes = await world.app.request(
      `/v1/verify/${world.brandKp.publicKey()}/${seeded.batch.batchId}/${seeded.serial}`,
    );
    const verifyBody = (await verifyRes.json()) as { status: string; authentic: boolean };
    expect(verifyBody.status).toBe("Flagged");
    expect(verifyBody.authentic).toBe(false);

    const transfer = await world.app.request("/v1/transfer/offer", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({ unitId: seeded.unitId, ttlSeconds: 60 }),
    });
    expect(transfer.status).toBe(409);
    expect(((await transfer.json()) as { error: string }).error).toBe("UnitFlagged");
  });

  it("rejects claims and resolutions from a revoked service center", async () => {
    const world = await brandWorld();
    const seeded = await seedUnit(world.repo, world.brandKp.publicKey(), world.aliceKp.publicKey());

    const claimRes = await world.app.request("/v1/claims", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        serviceCenter: world.serviceKp.publicKey(),
      }),
    });
    expect(claimRes.status).toBe(201);

    await world.repo.setServiceCenter(
      world.brandKp.publicKey(),
      world.serviceKp.publicKey(),
      false,
    );

    const resolveRes = await world.app.request("/v1/claims/1/resolve", {
      method: "POST",
      headers: jsonHeaders(world.serviceToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        outcome: "Repaired",
        reportHash: "a".repeat(64),
      }),
    });
    expect(resolveRes.status).toBe(403);
    expect(((await resolveRes.json()) as { error: string }).error).toBe(
      "ServiceCenterNotAuthorized",
    );

    const secondClaim = await world.app.request("/v1/claims", {
      method: "POST",
      headers: jsonHeaders(world.aliceToken),
      body: JSON.stringify({
        unitId: seeded.unitId,
        serviceCenter: world.serviceKp.publicKey(),
      }),
    });
    expect(secondClaim.status).toBe(403);
    expect(((await secondClaim.json()) as { error: string }).error).toBe(
      "ServiceCenterNotAuthorized",
    );
  });
});
