import {
  Account,
  Keypair,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { sha256 } from "@veritag/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import type { BatchRecord, Repository, UnitRecord } from "../src/db/repository.js";
import {
  SorobanTransactionService,
  computeDeterministicPasskeyAddress,
} from "../src/services/soroban-tx.js";
import { TtlMaintenanceWorker } from "../src/services/ttl-worker.js";

type ServerStub = {
  getAccount: ReturnType<typeof vi.fn>;
  simulateTransaction: ReturnType<typeof vi.fn>;
  sendTransaction: ReturnType<typeof vi.fn>;
  getTransaction: ReturnType<typeof vi.fn>;
};

function makeServer(overrides: Partial<ServerStub> = {}): { server: rpc.Server; stub: ServerStub } {
  const stub: ServerStub = {
    getAccount: vi.fn(),
    simulateTransaction: vi.fn(),
    sendTransaction: vi.fn(),
    getTransaction: vi.fn(),
    ...overrides,
  };
  return { server: stub as unknown as rpc.Server, stub };
}

function signedEnvelope(kp: Keypair, networkPassphrase: string): string {
  const tx = new TransactionBuilder(new Account(kp.publicKey(), "1"), {
    fee: "100",
    networkPassphrase,
  })
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(30)
    .build();
  tx.sign(kp);
  return tx.toXDR();
}

function restoreSimulation(): rpc.Api.SimulateTransactionRestoreResponse {
  const transactionData = new SorobanDataBuilder().setResourceFee(500);
  return {
    _parsed: true,
    id: "sim-1",
    latestLedger: 10,
    events: [],
    transactionData: transactionData.build(),
    minResourceFee: "100",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
    restorePreamble: { minResourceFee: "500", transactionData },
  } as unknown as rpc.Api.SimulateTransactionRestoreResponse;
}

function successSimulation(): rpc.Api.SimulateTransactionSuccessResponse {
  return {
    _parsed: true,
    id: "sim-2",
    latestLedger: 10,
    events: [],
    transactionData: new SorobanDataBuilder().setResourceFee(100).build(),
    minResourceFee: "100",
  } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
}

describe("computeDeterministicPasskeyAddress", () => {
  const config = loadConfig({});

  it("is stable for the same factory, credential, and network", () => {
    const first = computeDeterministicPasskeyAddress(
      config.accountFactoryContractId,
      "credential-1",
      config.networkPassphrase,
    );
    const second = computeDeterministicPasskeyAddress(
      config.accountFactoryContractId,
      "credential-1",
      config.networkPassphrase,
    );
    expect(first.walletAddress).toBe(second.walletAddress);
    expect(first.walletAddress.startsWith("C")).toBe(true);
    expect(first.salt).toHaveLength(32);
  });

  it("changes with the credential or the network", () => {
    const base = computeDeterministicPasskeyAddress(
      config.accountFactoryContractId,
      "credential-1",
      config.networkPassphrase,
    );
    const otherCredential = computeDeterministicPasskeyAddress(
      config.accountFactoryContractId,
      "credential-2",
      config.networkPassphrase,
    );
    const otherNetwork = computeDeterministicPasskeyAddress(
      config.accountFactoryContractId,
      "credential-1",
      "Public Global Stellar Network ; September 2015",
    );
    expect(otherCredential.walletAddress).not.toBe(base.walletAddress);
    expect(otherNetwork.walletAddress).not.toBe(base.walletAddress);
  });
});

describe("SorobanTransactionService with a mocked rpc.Server", () => {
  const config = loadConfig({});
  const signer = Keypair.random();

  it("returns SIMULATED_OFFLINE without a live RPC server", async () => {
    const service = new SorobanTransactionService(config);
    const xdr = signedEnvelope(signer, config.networkPassphrase);

    const submission = await service.submitSponsoredEnvelope(xdr);
    expect(submission.status).toBe("SIMULATED_OFFLINE");
    expect(submission.txHash).toBe(sha256(xdr).toString("hex"));

    const relayed = await service.relayContractCall({
      contractId: config.registryContractId,
      method: "bump_batch_ttl",
      args: [],
    });
    expect(relayed.status).toBe("SIMULATED_OFFLINE");
  });

  it("polls getTransaction until the submitted transaction succeeds", async () => {
    const { server, stub } = makeServer({
      sendTransaction: vi.fn(async () => ({
        status: "PENDING",
        hash: "tx-hash-1",
        latestLedger: 5,
        latestLedgerCloseTime: 0,
      })),
      getTransaction: vi
        .fn()
        .mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.NOT_FOUND })
        .mockResolvedValueOnce({
          status: rpc.Api.GetTransactionStatus.SUCCESS,
          ledger: 42,
        }),
    });
    const service = new SorobanTransactionService(config, server);

    const submission = await service.submitSponsoredEnvelope(
      signedEnvelope(signer, config.networkPassphrase),
    );
    expect(submission).toMatchObject({ txHash: "tx-hash-1", ledger: 42, status: "SUCCESS" });
    expect(stub.getTransaction).toHaveBeenCalledTimes(2);
  });

  it("falls back to SIMULATED_OFFLINE when the transaction fails on-chain", async () => {
    const { server, stub } = makeServer({
      sendTransaction: vi.fn(async () => ({
        status: "PENDING",
        hash: "tx-hash-2",
        latestLedger: 5,
        latestLedgerCloseTime: 0,
      })),
      getTransaction: vi.fn(async () => ({
        status: rpc.Api.GetTransactionStatus.FAILED,
      })),
    });
    const service = new SorobanTransactionService(config, server);

    const submission = await service.submitSponsoredEnvelope(
      signedEnvelope(signer, config.networkPassphrase),
    );
    expect(submission.status).toBe("SIMULATED_OFFLINE");
    expect(stub.sendTransaction).toHaveBeenCalledTimes(1);
  });

  it("skips restoration for non-restore simulations and when no signer is configured", async () => {
    const noSignerConfig = { ...config, sponsorSecret: "", registryAdminSecret: "" };
    const noSignerService = new SorobanTransactionService(noSignerConfig, makeServer().server);
    expect(await noSignerService.ensureEntriesRestored(restoreSimulation())).toBe(false);

    const service = new SorobanTransactionService(
      { ...config, sponsorSecret: signer.secret() },
      makeServer().server,
    );
    expect(await service.ensureEntriesRestored(successSimulation())).toBe(false);
  });

  it("submits a signed restoreFootprint transaction for restore simulations", async () => {
    const { server, stub } = makeServer({
      getAccount: vi.fn(async () => new Account(signer.publicKey(), "7")),
      sendTransaction: vi.fn(async () => ({
        status: "PENDING",
        hash: "restore-hash",
        latestLedger: 5,
        latestLedgerCloseTime: 0,
      })),
      getTransaction: vi.fn(async () => ({
        status: rpc.Api.GetTransactionStatus.SUCCESS,
        ledger: 77,
      })),
    });
    const service = new SorobanTransactionService(
      { ...config, sponsorSecret: signer.secret() },
      server,
    );

    expect(await service.ensureEntriesRestored(restoreSimulation())).toBe(true);

    const sent = stub.sendTransaction.mock.calls[0]![0] as Transaction;
    expect(sent.operations).toHaveLength(1);
    expect(sent.operations[0]!.type).toBe("restoreFootprint");
    expect(sent.source).toBe(signer.publicKey());
    expect(sent.signatures).toHaveLength(1);
  });

  it("falls back to SIMULATED_OFFLINE when simulation reports an error", async () => {
    const { server } = makeServer({
      getAccount: vi.fn(async () => new Account(signer.publicKey(), "7")),
      simulateTransaction: vi.fn(async () => ({
        _parsed: true,
        id: "sim-err",
        latestLedger: 10,
        events: [],
        error: "host invocation failed",
      })),
    });
    const service = new SorobanTransactionService(
      { ...config, sponsorSecret: signer.secret() },
      server,
    );

    const result = await service.relayContractCall({
      contractId: config.registryContractId,
      method: "verify_brand",
      args: [],
      useAdminSigner: true,
    });
    expect(result.status).toBe("SIMULATED_OFFLINE");
  });
});

describe("TtlMaintenanceWorker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const brand = Keypair.random().publicKey();
  const nowSec = Math.floor(Date.now() / 1000);

  function batch(batchId: string, recalled = false): BatchRecord {
    return {
      brand,
      batchId,
      merkleRoot: "f".repeat(64),
      warrantyMonths: 12,
      productMetaHash: "e".repeat(64),
      unitCount: 1,
      recalled,
      recallReasonHash: null,
      createdAt: new Date().toISOString(),
    };
  }

  function unit(
    unitId: string,
    status: UnitRecord["status"],
    warrantyExpiry: number,
  ): UnitRecord {
    return {
      unitId,
      brand,
      batchId: "aa".repeat(32),
      owner: Keypair.random().publicKey(),
      status,
      activatedAt: nowSec,
      warrantyExpiry,
      claimsUsed: 0,
      duplicateAttempts: 0,
      scanCount: 0,
    };
  }

  function workerWith(batches: BatchRecord[], units: UnitRecord[], relay = vi.fn()) {
    const relayMock = relay as ReturnType<typeof vi.fn>;
    const repo = {
      listAllBatches: async () => batches,
      listAllUnits: async () => units,
    } as unknown as Repository;
    const sorobanTx = { relayContractCall: relayMock } as unknown as SorobanTransactionService;
    const worker = new TtlMaintenanceWorker({
      config: loadConfig({}),
      repo,
      sorobanTx,
    });
    return { worker, relayMock };
  }

  it("skips recalled batches, inactive units, and expired warranties", async () => {
    const relay = vi.fn(async (_params: { method: string }) => ({
      txHash: "h",
      ledger: 1,
      status: "SUCCESS" as const,
    }));
    const { worker } = workerWith(
      [batch("ab".repeat(32)), batch("cd".repeat(32), true)],
      [
        unit("11".repeat(32), "Active", nowSec + 86_400),
        unit("22".repeat(32), "Active", nowSec - 86_400),
        unit("33".repeat(32), "Retired", nowSec + 86_400),
        unit("44".repeat(32), "Flagged", nowSec + 86_400),
      ],
      relay,
    );

    const report = await worker.runSweep();
    expect(report).toMatchObject({
      batchesChecked: 2,
      unitsChecked: 4,
      batchesBumped: 1,
      unitsBumped: 1,
    });
    expect(report.lastSweepAt).toEqual(expect.any(String));
    expect(worker.getLastReport()).toEqual(report);
    const methods = relay.mock.calls.map((call) => call[0].method);
    expect(methods).toEqual(["bump_batch_ttl", "bump_unit_ttl"]);
  });

  it("continues sweeping after relay failures and reports only successful bumps", async () => {
    let batchCalls = 0;
    const relay = vi.fn(async (params: { method: string }) => {
      if (params.method === "bump_batch_ttl" && batchCalls++ === 0) {
        throw new Error("rpc unavailable");
      }
      return { txHash: "h", ledger: 1, status: "SUCCESS" as const };
    });
    const { worker } = workerWith(
      [batch("aa".repeat(32)), batch("bb".repeat(32))],
      [
        unit("11".repeat(32), "Active", nowSec + 86_400),
        unit("22".repeat(32), "Active", nowSec + 86_400),
      ],
      relay,
    );

    const report = await worker.runSweep();
    expect(report).toMatchObject({
      batchesChecked: 2,
      unitsChecked: 2,
      batchesBumped: 1,
      unitsBumped: 2,
    });
  });

  it("starts at most one interval timer and stops it cleanly", () => {
    vi.useFakeTimers();
    const { worker } = workerWith([], []);
    expect(worker.getLastReport()).toBeNull();

    worker.start(1_000);
    worker.start(1_000);
    expect(vi.getTimerCount()).toBe(1);

    worker.stop();
    expect(vi.getTimerCount()).toBe(0);
    worker.stop();
  });
});
