import {
  Account,
  Address,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  MAX_INNER_TIME_BOUND_SECONDS,
  StellarFeeSponsorService,
} from "../src/services/relayer.js";

const ALLOWED_CONTRACT = Address.contract(Buffer.alloc(32, 1)).toString();
const OTHER_CONTRACT = Address.contract(Buffer.alloc(32, 2)).toString();

function makeService(allowed: string[] = [ALLOWED_CONTRACT]): {
  service: StellarFeeSponsorService;
  user: Keypair;
  sponsor: Keypair;
} {
  const sponsor = Keypair.random();
  const user = Keypair.random();
  const service = new StellarFeeSponsorService({
    sponsorSecret: sponsor.secret(),
    networkPassphrase: Networks.TESTNET,
    allowedContractIds: new Set(allowed),
    quota: { maxStroopsPerUserWindow: 100_000_000 },
  });
  return { service, user, sponsor };
}

function buildInnerTx(
  user: Keypair,
  operation: ReturnType<typeof Operation.invokeContractFunction>,
  options: { timeout?: number; timebounds?: { minTime: number; maxTime: number } } = {},
): string {
  const source = new Account(user.publicKey(), "1");
  const builder = new TransactionBuilder(source, {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  }).addOperation(operation);

  if (options.timebounds) {
    builder.setTimebounds(options.timebounds.minTime, options.timebounds.maxTime);
  } else {
    builder.setTimeout(options.timeout ?? 60);
  }

  const tx = builder.build();
  tx.sign(user);
  return tx.toXDR();
}

function invoke(contract: string) {
  return Operation.invokeContractFunction({ contract, function: "ping", args: [] });
}

describe("Fee-bump sponsorship allowlist and time bounds (#243)", () => {
  it("sponsors an allowlisted contract invocation and returns a valid fee-bump envelope", async () => {
    const { service, user, sponsor } = makeService();
    const innerTxXdr = buildInnerTx(user, invoke(ALLOWED_CONTRACT));

    const result = await service.sponsorFeeBump({
      innerTxXdr,
      callerAccount: user.publicKey(),
      callerIp: "203.0.113.5",
    });

    expect(result.feeChargedStroops).toBeGreaterThanOrEqual(10_000);
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
    const parsed = TransactionBuilder.fromXDR(result.feeBumpTxXdr, Networks.TESTNET);
    expect(parsed).toBeInstanceOf(FeeBumpTransaction);
    expect((parsed as FeeBumpTransaction).feeSource).toBe(sponsor.publicKey());
  });

  it("rejects invocations targeting a third-party contract", async () => {
    const { service, user } = makeService();
    const innerTxXdr = buildInnerTx(user, invoke(OTHER_CONTRACT));

    await expect(
      service.sponsorFeeBump({
        innerTxXdr,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("ContractNotAllowed");
  });

  it("rejects WASM uploads and contract deployments", async () => {
    const { service, user } = makeService();

    const wasmTx = buildInnerTx(
      user,
      Operation.uploadContractWasm({ wasm: new Uint8Array([0x00, 0x61, 0x73, 0x6d]) }),
    );
    await expect(
      service.sponsorFeeBump({
        innerTxXdr: wasmTx,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("ContractNotAllowed");

    const deployTx = buildInnerTx(
      user,
      Operation.createCustomContract({
        address: Address.fromString(user.publicKey()),
        wasmHash: Buffer.alloc(32, 3),
      }),
    );
    await expect(
      service.sponsorFeeBump({
        innerTxXdr: deployTx,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("ContractNotAllowed");
  });

  it("still sponsors ledger-entry maintenance operations", async () => {
    const { service, user } = makeService();
    const restoreTx = buildInnerTx(user, Operation.restoreFootprint({}));

    await expect(
      service.sponsorFeeBump({
        innerTxXdr: restoreTx,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).resolves.toMatchObject({ feeChargedStroops: expect.any(Number) });
  });

  it("rejects transactions with excessively long or expired time bounds", async () => {
    const { service, user } = makeService();
    const nowSec = Math.floor(Date.now() / 1000);

    const longTimeout = buildInnerTx(user, invoke(ALLOWED_CONTRACT), {
      timeout: MAX_INNER_TIME_BOUND_SECONDS + 60,
    });
    await expect(
      service.sponsorFeeBump({
        innerTxXdr: longTimeout,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("TimeBoundsTooLong");

    const longExplicit = buildInnerTx(user, invoke(ALLOWED_CONTRACT), {
      timebounds: { minTime: nowSec, maxTime: nowSec + MAX_INNER_TIME_BOUND_SECONDS + 1 },
    });
    await expect(
      service.sponsorFeeBump({
        innerTxXdr: longExplicit,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("TimeBoundsTooLong");

    const expired = buildInnerTx(user, invoke(ALLOWED_CONTRACT), {
      timebounds: { minTime: nowSec - 120, maxTime: nowSec - 60 },
    });
    await expect(
      service.sponsorFeeBump({
        innerTxXdr: expired,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("InvalidTimeBounds");

    const infinite = buildInnerTx(user, invoke(ALLOWED_CONTRACT), { timeout: 0 });
    await expect(
      service.sponsorFeeBump({
        innerTxXdr: infinite,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.5",
      }),
    ).rejects.toThrow("InvalidTimeBounds");
  });
});

describe("fee-bump allowlist hardening (#243)", () => {
  it("fails closed when constructed with an empty allowlist", () => {
    expect(
      () =>
        new StellarFeeSponsorService({
          sponsorSecret: Keypair.random().secret(),
          networkPassphrase: Networks.TESTNET,
          allowedContractIds: [],
          quota: { maxStroopsPerUserWindow: 100_000_000 },
        }),
    ).toThrow("AllowedContractIdsRequired");
  });

  it("normalises contract ids and rejects a case-mismatched target", async () => {
    const allowed = ALLOWED_CONTRACT.toLowerCase();
    const { service, user } = makeService([allowed]);
    const innerTxXdr = buildInnerTx(user, invoke(OTHER_CONTRACT));
    await expect(
      service.sponsorFeeBump({
        innerTxXdr,
        callerAccount: user.publicKey(),
        callerIp: "203.0.113.9",
      }),
    ).rejects.toThrow("ContractNotAllowed");
  });
});
