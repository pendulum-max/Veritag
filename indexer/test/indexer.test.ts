import { Address, Keypair, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { sha256 } from "@veritag/sdk";
import type pg from "pg";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { AlertService } from "../src/alerts.js";
import {
  decodeAccountFactoryEvent,
  decodeContractEvent,
  decodePasskeyAccountEvent,
  decodeRegistryEvent,
  type ContractKind,
  type DecodedEvent,
  type RawSorobanEvent,
} from "../src/decoder.js";
import { createHealthServer, parseCliArgs } from "../src/index.js";
import { IndexerPoller, RpcEventsProvider, type SorobanEventsProvider } from "../src/poller.js";
import { InMemoryIndexerWriter, PostgresIndexerWriter } from "../src/writer.js";

function scSym(s: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(s);
}

function scAddr(pub: string): xdr.ScVal {
  return nativeToScVal(Address.fromString(pub), { type: "address" });
}

function scBytes32(buf: Buffer): xdr.ScVal {
  return xdr.ScVal.scvBytes(buf);
}

function scMap(entries: Array<[string, xdr.ScVal]>): xdr.ScVal {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return xdr.ScVal.scvMap(
    sorted.map(([k, val]) => new xdr.ScMapEntry({ key: scSym(k), val })),
  );
}

describe("@veritag/indexer XDR decoder, poller, and idempotent writer", () => {
  it("decodes base64 XDR Soroban contract events and projects full unit lifecycle idempotently", async () => {
    const brand = Keypair.random().publicKey();
    const serviceCenter = Keypair.random().publicKey();
    const alice = Keypair.random().publicKey();
    const bob = Keypair.random().publicKey();

    const batchId = sha256("BATCH-INDEXER-01");
    const root = sha256("MERKLE-ROOT-01");
    const unitId = sha256("UNIT-01");
    const reportHash = sha256("REPORT-01");
    const recallReason = sha256("RECALL-01");

    const rawEvents: RawSorobanEvent[] = [
      {
        id: "000100-1",
        ledger: 100,
        txHash: "tx1",
        topic: [scSym("brand_registered").toXDR("base64"), scAddr(brand).toXDR("base64")],
        value: scMap([["domain", xdr.ScVal.scvString("nordic-med.eu")]]).toXDR("base64"),
      },
      {
        id: "000101-1",
        ledger: 101,
        txHash: "tx2",
        topic: [scSym("brand_verified"), scAddr(brand)],
        value: scMap([]),
      },
      {
        id: "000102-1",
        ledger: 102,
        txHash: "tx3",
        topic: [scSym("batch_committed"), scAddr(brand), scBytes32(batchId)],
        value: scMap([
          ["root", scBytes32(root)],
          ["warranty_months", nativeToScVal(12, { type: "u32" })],
          ["unit_count", nativeToScVal(500n, { type: "u64" })],
        ]),
      },
      {
        id: "000103-1",
        ledger: 103,
        txHash: "tx4",
        topic: [scSym("unit_activated"), scBytes32(unitId)],
        value: scMap([
          ["brand", scAddr(brand)],
          ["batch_id", scBytes32(batchId)],
          ["owner", scAddr(alice)],
          ["warranty_expiry", nativeToScVal(1_800_000_000n, { type: "u64" })],
        ]),
      },
      {
        id: "000104-1",
        ledger: 104,
        txHash: "tx5",
        topic: [scSym("duplicate_attempt"), scBytes32(unitId)],
        value: scMap([["caller", scAddr(bob)]]),
      },
      {
        id: "000105-1",
        ledger: 105,
        txHash: "tx6",
        topic: [scSym("unit_transferred"), scBytes32(unitId)],
        value: scMap([
          ["from", scAddr(alice)],
          ["to", scAddr(bob)],
        ]),
      },
      {
        id: "000106-1",
        ledger: 106,
        txHash: "tx7",
        topic: [scSym("claim_filed"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["service_center", scAddr(serviceCenter)],
        ]),
      },
      {
        id: "000107-1",
        ledger: 107,
        txHash: "tx8",
        topic: [scSym("claim_resolved"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["outcome", nativeToScVal(3, { type: "u32" })], // Repaired = 3
          ["report_hash", scBytes32(reportHash)],
        ]),
      },
      {
        id: "000108-1",
        ledger: 108,
        txHash: "tx9",
        topic: [scSym("batch_recalled"), scAddr(brand), scBytes32(batchId)],
        value: scMap([["reason_hash", scBytes32(recallReason)]]),
      },
    ];

    // Quick sanity check on decoder directly
    const firstDecoded = decodeRegistryEvent(rawEvents[0]!);
    expect(firstDecoded?.type).toBe("brand_registered");

    const writer = new InMemoryIndexerWriter();
    let latestChainLedger = 108;
    let pollCalls = 0;

    const mockProvider: SorobanEventsProvider = {
      async fetchEvents(params) {
        pollCalls++;
        if (pollCalls === 1) {
          expect(params.cursor).toBeUndefined();
          return {
            latestLedger: latestChainLedger,
            cursor: "000108-1",
            events: rawEvents,
          };
        }
        // Second call replays last event + advances latestLedger to 112 so unconfirmed events finalize
        expect(params.cursor).toBe("000108-1");
        return {
          latestLedger: latestChainLedger,
          cursor: "000108-1",
          events: rawEvents.slice(-1),
        };
      },
    };

    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider: mockProvider,
      writer,
      confirmationLedgers: 2,
    });

    const cycle1 = await poller.pollOnce();
    expect(cycle1.fetched).toBe(9);
    expect(cycle1.applied).toBe(9);

    // Events at ledgers 107 and 108 are within 2 ledgers of 108, so not yet finalized
    expect(writer.events.get("000106-1")?.finalized).toBe(true);
    expect(writer.events.get("000107-1")?.finalized).toBe(false);
    expect(writer.events.get("000108-1")?.finalized).toBe(false);

    // Advance chain head & replay -> zero duplicate state mutations, all pending events finalized!
    latestChainLedger = 112;
    const cycle2 = await poller.pollOnce();
    expect(cycle2.fetched).toBe(1);
    expect(cycle2.applied).toBe(0);
    expect(cycle2.finalized).toBe(1);
    expect(writer.events.get("000107-1")?.finalized).toBe(true);
    expect(writer.events.get("000108-1")?.finalized).toBe(true);

    const unitHex = unitId.toString("hex");
    const projectedUnit = writer.units.get(unitHex)!;
    expect(projectedUnit.owner).toBe(bob);
    expect(projectedUnit.duplicateAttempts).toBe(1);
    expect(projectedUnit.claimsUsed).toBe(1);
    expect(projectedUnit.status).toBe("Recalled");

    const projectedClaim = writer.claims.get(`${unitHex}:1`)!;
    expect(projectedClaim.outcome).toBe("Repaired");
    expect(projectedClaim.reportHash).toBe(reportHash.toString("hex"));
  });

  it("backfills ledger ranges across pages and executes PostgresIndexerWriter SQL transactions", async () => {
    expect(parseCliArgs(["--backfill", "--from", "50", "--to", "150"])).toEqual({
      backfill: true,
      fromLedger: 50,
      toLedger: 150,
    });

    const brand = Keypair.random().publicKey();
    const rawPage1: RawSorobanEvent[] = [
      {
        id: "000050-1",
        ledger: 50,
        txHash: "tx50",
        topic: [scSym("brand_registered"), scAddr(brand)],
        value: scMap([["domain", xdr.ScVal.scvString("helvetia.ch")]]),
      },
    ];
    const rawPage2: RawSorobanEvent[] = [
      {
        id: "000080-1",
        ledger: 80,
        txHash: "tx80",
        topic: [scSym("brand_verified"), scAddr(brand)],
        value: scMap([]),
      },
    ];

    const seenIds = new Set<string>();
    const executedSql: string[] = [];

    const mockClient = {
      query: async (sql: string, params: unknown[] = []) => {
        executedSql.push(sql.trim());
        if (sql.includes("INSERT INTO unit_events")) {
          const evId = String(params[0]);
          if (seenIds.has(evId)) {
            return { rowCount: 0, rows: [] };
          }
          seenIds.add(evId);
          return { rowCount: 1, rows: [{ id: evId }] };
        }
        return { rowCount: 1, rows: [] };
      },
      release: () => {},
    };

    const mockPool = {
      connect: async () => mockClient,
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rowCount: 0, rows: [] };
      },
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);
    let pageCall = 0;
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        pageCall++;
        if (pageCall === 1) {
          return { latestLedger: 120, cursor: "c1", events: rawPage1 };
        }
        return { latestLedger: 120, cursor: "c2", events: rawPage2 };
      },
    };

    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer: pgWriter,
    });

    const summary = await poller.backfillRange(50, 80);
    expect(summary).toEqual({ pages: 2, fetched: 2, applied: 2 });
    expect(executedSql.some((s) => s.includes("INSERT INTO brands"))).toBe(true);
    expect(executedSql.some((s) => s.includes("UPDATE brands SET verified = TRUE"))).toBe(true);

    // Re-applying an already-seen event is idempotently ignored
    const duplicateDecoded = decodeRegistryEvent(rawPage1[0]!)!;
    const dupRes = await pgWriter.applyEvent(duplicateDecoded, true);
    expect(dupRes.applied).toBe(false);
  });

  it("materializes provenance edges across activation, multiple transfers, and retirement", async () => {
    const brand = Keypair.random().publicKey();
    const distributor = Keypair.random().publicKey();
    const retailer = Keypair.random().publicKey();
    const consumer = Keypair.random().publicKey();
    const batchId = sha256("BATCH-PROV-01");
    const unitId = sha256("UNIT-PROV-01");
    const reportHash = sha256("REPORT-PROV-01");

    const rawEvents: RawSorobanEvent[] = [
      {
        id: "000200-1",
        ledger: 200,
        txHash: "tx-act",
        ledgerClosedAt: "2026-01-01T00:00:00.000Z",
        topic: [scSym("unit_activated"), scBytes32(unitId)],
        value: scMap([
          ["brand", scAddr(brand)],
          ["batch_id", scBytes32(batchId)],
          ["owner", scAddr(distributor)],
          ["warranty_expiry", nativeToScVal(1_900_000_000n, { type: "u64" })],
        ]),
      },
      {
        id: "000201-1",
        ledger: 201,
        txHash: "tx-xfer-1",
        ledgerClosedAt: "2026-01-02T00:00:00.000Z",
        topic: [scSym("unit_transferred"), scBytes32(unitId)],
        value: scMap([
          ["from", scAddr(distributor)],
          ["to", scAddr(retailer)],
        ]),
      },
      {
        id: "000202-1",
        ledger: 202,
        txHash: "tx-xfer-2",
        ledgerClosedAt: "2026-01-03T00:00:00.000Z",
        topic: [scSym("unit_transferred"), scBytes32(unitId)],
        value: scMap([
          ["from", scAddr(retailer)],
          ["to", scAddr(consumer)],
        ]),
      },
      {
        id: "000203-1",
        ledger: 203,
        txHash: "tx-retire",
        ledgerClosedAt: "2026-01-04T00:00:00.000Z",
        topic: [scSym("claim_resolved"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["outcome", nativeToScVal(4, { type: "u32" })], // Replaced = 4 -> Retired
          ["report_hash", scBytes32(reportHash)],
        ]),
      },
    ];

    const writer = new InMemoryIndexerWriter();
    for (const raw of rawEvents) {
      const decoded = decodeRegistryEvent(raw)!;
      await writer.applyEvent(decoded, true);
    }

    const unitHex = unitId.toString("hex");
    const unitEdges = writer.provenanceEdges.filter((e) => e.unitId === unitHex);
    expect(unitEdges).toHaveLength(4);
    expect(unitEdges.map((e) => [e.fromNode, e.toNode, e.transitionType])).toEqual([
      [brand, distributor, "UnitActivated"],
      [distributor, retailer, "UnitTransferred"],
      [retailer, consumer, "UnitTransferred"],
      [consumer, "RETIRED", "UnitRetired"],
    ]);

    const executedSql: string[] = [];
    const mockClient = {
      query: async (sql: string) => {
        executedSql.push(sql.trim());
        return { rowCount: 1, rows: [{ id: "ok" }] };
      },
      release: () => {},
    };
    const mockPool = {
      connect: async () => mockClient,
      query: async () => ({ rowCount: 0, rows: [] }),
      end: async () => {},
    } as unknown as pg.Pool;

    const pgWriter = new PostgresIndexerWriter(mockPool);
    for (const raw of rawEvents) {
      await pgWriter.applyEvent(decodeRegistryEvent(raw)!, true);
    }
    expect(
      executedSql.filter((s) => s.includes("INSERT INTO unit_provenance_edges")).length,
    ).toBe(4);
  });

  it("reports healthy or lagging status via IndexerPoller and /healthz HTTP server", async () => {
    const writer = new InMemoryIndexerWriter();
    let shouldFail = false;
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        if (shouldFail) {
          throw new Error("RPC connection stalled");
        }
        return { latestLedger: 500, cursor: "c-500", events: [] };
      },
    };
    const poller = new IndexerPoller({
      contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
      provider,
      writer,
    });

    await poller.pollOnce();
    expect(poller.getHealthStatus(50)).toEqual({
      status: "healthy",
      lag: 0,
      latestLedger: 500,
      currentLedger: 500,
    });

    shouldFail = true;
    await expect(poller.pollOnce()).rejects.toThrow("RPC connection stalled");
    expect(poller.getHealthStatus(50).status).toBe("lagging");

    const server = createHealthServer(poller, 50);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { status: string; lag: number };
      expect(body.status).toBe("lagging");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("@veritag/indexer AlertService webhook dispatcher", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("dispatches BatchRecalled alerts to Discord and Slack with formatted markdown", async () => {
    const discordUrl = "https://discord.example/webhook";
    const slackUrl = "https://slack.example/webhook";
    const contractId = "CCONTRACT123";

    const alerts = new AlertService({
      discordUrl,
      slackUrl,
      contractId,
      network: "testnet",
    });

    const event = {
      type: "batch_recalled" as const,
      id: "alert-recall-001",
      ledger: 500,
      txHash: "tx-recall-hash-001",
      createdAt: "2026-01-15T10:00:00Z",
      brand: "GBRANDADDRESS001",
      batchId: "batch-id-abc",
      reasonHash: "reason-hash-abc",
    };

    await alerts.dispatchAlert(event, { brandDomain: "nordic-med.eu" });

    expect(fetchMock).toHaveBeenCalledTimes(2);

    const discordCall = fetchMock.mock.calls[0]!;
    expect(discordCall[0]).toBe(discordUrl);
    const discordBody = JSON.parse(discordCall[1].body as string);
    expect(discordBody.content).toContain("Batch Recalled");
    expect(discordBody.content).toContain("nordic-med.eu");
    expect(discordBody.content).toContain("batch-id-abc");
    expect(discordBody.content).toContain("CCONTRACT123");
    expect(discordBody.content).toContain("stellar.expert/explorer/testnet/tx/tx-recall-hash-001");

    const slackCall = fetchMock.mock.calls[1]!;
    expect(slackCall[0]).toBe(slackUrl);
    const slackBody = JSON.parse(slackCall[1].body as string);
    expect(slackBody.text).toContain("Batch Recalled");
    expect(slackBody.text).toContain("nordic-med.eu");
  });

  it("dispatches UnitFlagged alerts with severity and contract ID", async () => {
    const alerts = new AlertService({
      discordUrl: "https://discord.example/webhook",
      contractId: "CCONTRACT456",
      network: "testnet",
    });

    const event = {
      type: "unit_flagged" as const,
      id: "alert-flag-001",
      ledger: 501,
      txHash: "tx-flag-hash-001",
      createdAt: "2026-01-15T11:00:00Z",
      unitId: "unit-id-xyz",
      reasonHash: "flag-reason-hash",
    };

    await alerts.dispatchAlert(event, { brandDomain: "helvetia.ch" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0]!;
    const body = JSON.parse(call[1].body as string);
    expect(body.content).toContain("Unit Flagged");
    expect(body.content).toContain("helvetia.ch");
    expect(body.content).toContain("unit-id-xyz");
    expect(body.content).toContain("CCONTRACT456");
    expect(body.content).toContain("stellar.expert/explorer/testnet/tx/tx-flag-hash-001");
  });

  it("handles webhook delivery failures gracefully without throwing", async () => {
    fetchMock = vi.fn().mockRejectedValue(new Error("Connection refused"));
    vi.stubGlobal("fetch", fetchMock);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const alerts = new AlertService({
      discordUrl: "https://discord.example/webhook",
      slackUrl: "https://slack.example/webhook",
    });

    const event = {
      type: "batch_recalled" as const,
      id: "alert-fail-001",
      ledger: 600,
      txHash: "tx-fail-001",
      createdAt: "2026-01-15T12:00:00Z",
      brand: "GBRAND002",
      batchId: "batch-fail",
      reasonHash: "reason-fail",
    };

    // Should not throw
    await expect(alerts.dispatchAlert(event)).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("InMemoryIndexerWriter dispatches alerts when processing BatchRecalled and UnitFlagged events", async () => {
    const brand = Keypair.random().publicKey();
    const batchId = sha256("ALERT-BATCH-01").toString("hex");
    const unitId = sha256("ALERT-UNIT-01").toString("hex");

    const alerts = new AlertService({
      discordUrl: "https://discord.example/webhook",
      slackUrl: "https://slack.example/webhook",
      contractId: "CCONTRACT789",
      network: "testnet",
    });

    const writer = new InMemoryIndexerWriter(alerts);

    // Register brand so the writer has domain context for alerts
    await writer.applyEvent(
      {
        type: "brand_registered",
        id: "brand-reg-01",
        ledger: 100,
        txHash: "tx-brand-reg",
        createdAt: "2026-01-10T08:00:00Z",
        brand,
        domain: "chronos-watches.swiss",
      },
      true,
    );

    await writer.applyEvent(
      {
        type: "batch_committed",
        id: "batch-com-01",
        ledger: 101,
        txHash: "tx-batch-com",
        createdAt: "2026-01-10T09:00:00Z",
        brand,
        batchId,
        root: sha256("ROOT").toString("hex"),
        warrantyMonths: 24,
        unitCount: 100,
      },
      true,
    );

    await writer.applyEvent(
      {
        type: "unit_activated",
        id: "unit-act-01",
        ledger: 102,
        txHash: "tx-unit-act",
        createdAt: "2026-01-10T10:00:00Z",
        unitId,
        brand,
        batchId,
        owner: Keypair.random().publicKey(),
        warrantyExpiry: 1_900_000_000,
      },
      true,
    );

    fetchMock.mockClear();

    // BatchRecalled → should trigger alert with brand domain
    await writer.applyEvent(
      {
        type: "batch_recalled",
        id: "batch-recall-01",
        ledger: 103,
        txHash: "tx-recall-final",
        createdAt: "2026-01-15T10:00:00Z",
        brand,
        batchId,
        reasonHash: "recall-reason-hash",
      },
      true,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const recallBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(recallBody.content).toContain("chronos-watches.swiss");
    expect(recallBody.content).toContain("Batch Recalled");

    fetchMock.mockClear();

    // UnitFlagged → should trigger alert with brand domain looked up from unit
    await writer.applyEvent(
      {
        type: "unit_flagged",
        id: "unit-flag-01",
        ledger: 104,
        txHash: "tx-flag-final",
        createdAt: "2026-01-15T11:00:00Z",
        unitId,
        reasonHash: "flag-reason-hash",
      },
      true,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const flagBody = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(flagBody.content).toContain("Unit Flagged");
    expect(flagBody.content).toContain("chronos-watches.swiss");

    // Duplicate event should NOT re-trigger alert (idempotent)
    fetchMock.mockClear();
    await writer.applyEvent(
      {
        type: "batch_recalled",
        id: "batch-recall-01",
        ledger: 103,
        txHash: "tx-recall-final",
        createdAt: "2026-01-15T10:00:00Z",
        brand,
        batchId,
        reasonHash: "recall-reason-hash",
      },
      true,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("@veritag/indexer multi-contract decoders", () => {
  const account = Keypair.random().publicKey();
  const otherAccount = Keypair.random().publicKey();
  const salt = sha256("FACTORY-SALT-01");
  const credentialId = sha256("CREDENTIAL-01");
  const nextCredentialId = sha256("CREDENTIAL-02");

  it("decodes account factory deployment events with salt and credential metadata", () => {
    const decoded = decodeAccountFactoryEvent({
      id: "factory-1",
      ledger: 20,
      txHash: "tx-factory-1",
      contractId: "CFACTORY",
      ledgerClosedAt: "2026-02-01T00:00:00Z",
      topic: [scSym("account_deployed")],
      value: scMap([
        ["account", scAddr(account)],
        ["salt", scBytes32(salt)],
        ["credential_id", scBytes32(credentialId)],
      ]),
    });

    expect(decoded).toEqual({
      type: "account_deployed",
      id: "factory-1",
      ledger: 20,
      txHash: "tx-factory-1",
      createdAt: "2026-02-01T00:00:00Z",
      contractId: "CFACTORY",
      account,
      salt: salt.toString("hex"),
      credentialId: credentialId.toString("hex"),
    });
  });

  it("supports camelCase factory events, topic fallbacks, and malformed payloads", () => {
    const fromTopic = decodeAccountFactoryEvent({
      id: "factory-2",
      ledger: 21,
      txHash: "tx-factory-2",
      topic: [scSym("AccountDeployed"), scAddr(account)],
      value: scMap([]),
    });
    expect(fromTopic).toMatchObject({ type: "account_deployed", account });
    expect(fromTopic?.salt).toBeUndefined();
    expect(fromTopic?.credentialId).toBeUndefined();
    expect(fromTopic?.contractId).toBeUndefined();
    expect(fromTopic?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    expect(
      decodeAccountFactoryEvent({
        id: "factory-3",
        ledger: 22,
        txHash: "tx-factory-3",
        topic: [scSym("account_deployed")],
        value: scMap([]),
      }),
    ).toBeNull();

    expect(
      decodeAccountFactoryEvent({
        id: "factory-4",
        ledger: 23,
        txHash: "tx-factory-4",
        topic: [scSym("unrelated_event")],
        value: scMap([]),
      }),
    ).toBeNull();

    expect(
      decodeAccountFactoryEvent({
        id: "factory-5",
        ledger: 24,
        txHash: "tx-factory-5",
        topic: [],
        value: scMap([]),
      }),
    ).toBeNull();
  });

  it("decodes passkey account lifecycle events with data and topic fallbacks", () => {
    const added = decodePasskeyAccountEvent({
      id: "passkey-1",
      ledger: 30,
      txHash: "tx-passkey-1",
      contractId: "CPASSKEY",
      ledgerClosedAt: "2026-02-02T00:00:00Z",
      topic: [scSym("passkey_added"), scBytes32(credentialId)],
      value: scMap([
        ["account", scAddr(account)],
        ["credential_id", scBytes32(credentialId)],
      ]),
    });
    expect(added).toMatchObject({
      type: "passkey_added",
      account,
      credentialId: credentialId.toString("hex"),
      contractId: "CPASSKEY",
      createdAt: "2026-02-02T00:00:00Z",
    });

    const addedFromTopic = decodePasskeyAccountEvent({
      id: "passkey-2",
      ledger: 31,
      txHash: "tx-passkey-2",
      contractId: "CPASSKEY",
      topic: [scSym("PasskeyAdded"), scBytes32(credentialId)],
      value: scMap([]),
    });
    expect(addedFromTopic).toMatchObject({
      type: "passkey_added",
      account: "CPASSKEY",
      credentialId: credentialId.toString("hex"),
    });

    const removed = decodePasskeyAccountEvent({
      id: "passkey-3",
      ledger: 32,
      txHash: "tx-passkey-3",
      topic: [scSym("passkey_removed"), scBytes32(credentialId)],
      value: scMap([["account", scAddr(account)]]),
    });
    expect(removed).toMatchObject({
      type: "passkey_removed",
      account,
      credentialId: credentialId.toString("hex"),
    });

    const rotated = decodePasskeyAccountEvent({
      id: "passkey-4",
      ledger: 33,
      txHash: "tx-passkey-4",
      topic: [scSym("passkey_rotated")],
      value: scMap([
        ["account", scAddr(account)],
        ["old_credential_id", scBytes32(credentialId)],
        ["new_credential_id", scBytes32(nextCredentialId)],
      ]),
    });
    expect(rotated).toMatchObject({
      type: "passkey_rotated",
      account,
      oldCredentialId: credentialId.toString("hex"),
      newCredentialId: nextCredentialId.toString("hex"),
    });

    const rotatedFromData = decodePasskeyAccountEvent({
      id: "passkey-5",
      ledger: 34,
      txHash: "tx-passkey-5",
      topic: [scSym("PasskeyRotated")],
      value: scMap([["credential_id", scBytes32(credentialId)]]),
    });
    expect(rotatedFromData).toMatchObject({
      type: "passkey_rotated",
      newCredentialId: credentialId.toString("hex"),
    });
    expect((rotatedFromData as { oldCredentialId?: string }).oldCredentialId).toBeUndefined();

    const rotatedFromTopic = decodePasskeyAccountEvent({
      id: "passkey-6",
      ledger: 35,
      txHash: "tx-passkey-6",
      topic: [scSym("passkey_rotated"), scBytes32(nextCredentialId)],
      value: scMap([]),
    });
    expect(rotatedFromTopic).toMatchObject({
      type: "passkey_rotated",
      newCredentialId: nextCredentialId.toString("hex"),
    });

    const recovery = decodePasskeyAccountEvent({
      id: "passkey-7",
      ledger: 36,
      txHash: "tx-passkey-7",
      topic: [scSym("recovery_updated"), scAddr(otherAccount)],
      value: scMap([["recovery", scAddr(otherAccount)]]),
    });
    expect(recovery).toMatchObject({
      type: "recovery_updated",
      account: "",
      recovery: otherAccount,
    });

    const recoveryFromTopic = decodePasskeyAccountEvent({
      id: "passkey-8",
      ledger: 37,
      txHash: "tx-passkey-8",
      topic: [scSym("RecoveryUpdated"), scAddr(otherAccount)],
      value: scMap([]),
    });
    expect(recoveryFromTopic).toMatchObject({
      type: "recovery_updated",
      recovery: otherAccount,
    });

    expect(
      decodePasskeyAccountEvent({
        id: "passkey-9",
        ledger: 38,
        txHash: "tx-passkey-9",
        topic: [scSym("unknown_passkey_event")],
        value: scMap([]),
      }),
    ).toBeNull();

    expect(
      decodePasskeyAccountEvent({
        id: "passkey-10",
        ledger: 39,
        txHash: "tx-passkey-10",
        topic: [],
        value: scMap([]),
      }),
    ).toBeNull();
  });

  it("routes events by contract kind and falls back to probing every decoder", () => {
    const contractKinds = new Map<string, ContractKind>([
      ["CREGISTRY", "registry"],
      ["CFACTORY", "account_factory"],
      ["CPASSKEY", "passkey_account"],
    ]);

    const registryRaw: RawSorobanEvent = {
      id: "route-registry",
      ledger: 40,
      txHash: "tx-route-registry",
      contractId: "CREGISTRY",
      topic: [scSym("brand_verified"), scAddr(account)],
      value: scMap([]),
    };
    expect(decodeContractEvent(registryRaw, contractKinds)).toMatchObject({
      type: "brand_verified",
      brand: account,
    });

    expect(
      decodeContractEvent(
        {
          ...registryRaw,
          id: "route-registry-factory-event",
          topic: [scSym("account_deployed")],
          value: scMap([["account", scAddr(account)]]),
        },
        contractKinds,
      ),
    ).toBeNull();

    const factoryRaw: RawSorobanEvent = {
      id: "route-factory",
      ledger: 41,
      txHash: "tx-route-factory",
      contractId: "CFACTORY",
      topic: [scSym("account_deployed")],
      value: scMap([["account", scAddr(account)]]),
    };
    expect(decodeContractEvent(factoryRaw, contractKinds)).toMatchObject({
      type: "account_deployed",
      account,
    });

    const passkeyRaw: RawSorobanEvent = {
      id: "route-passkey",
      ledger: 42,
      txHash: "tx-route-passkey",
      contractId: "CPASSKEY",
      topic: [scSym("passkey_added"), scBytes32(credentialId)],
      value: scMap([]),
    };
    expect(decodeContractEvent(passkeyRaw, contractKinds)).toMatchObject({
      type: "passkey_added",
      credentialId: credentialId.toString("hex"),
    });

    expect(decodeContractEvent(registryRaw)).toMatchObject({ type: "brand_verified" });
    expect(decodeContractEvent(factoryRaw)).toMatchObject({ type: "account_deployed" });
    expect(decodeContractEvent(passkeyRaw)).toMatchObject({ type: "passkey_added" });
    expect(
      decodeContractEvent({ ...factoryRaw, contractId: "CUNKNOWN" }, contractKinds),
    ).toMatchObject({ type: "account_deployed" });
    expect(
      decodeContractEvent(
        { ...registryRaw, id: "route-unknown", topic: [scSym("nothing")] },
        contractKinds,
      ),
    ).toBeNull();
    expect(
      decodeContractEvent(
        {
          id: "route-no-contract",
          ledger: 43,
          txHash: "tx-route-none",
          topic: [scSym("nothing")],
          value: scMap([]),
        },
        contractKinds,
      ),
    ).toBeNull();
  });

  it("decodes the remaining registry variants and rejects malformed payload types", () => {
    const brand = Keypair.random().publicKey();
    const serviceCenter = Keypair.random().publicKey();
    const unitId = sha256("UNIT-VARIANTS");
    const codeHash = sha256("CODE-HASH");
    const reasonHash = sha256("REASON-HASH");
    const base = {
      id: "variant-1",
      ledger: 50,
      txHash: "tx-variant-1",
      ledgerClosedAt: "2026-03-01T00:00:00Z",
    };

    const registered = decodeRegistryEvent({
      ...base,
      topic: [scSym("service_center_registered"), scAddr(brand), scAddr(serviceCenter)],
      value: scMap([["authorized", xdr.ScVal.scvBool(true)]]),
    });
    expect(registered).toMatchObject({
      type: "service_center_registered",
      brand,
      serviceCenter,
      authorized: true,
    });

    const offered = decodeRegistryEvent({
      ...base,
      id: "variant-2",
      topic: [scSym("transfer_offered"), scBytes32(unitId)],
      value: scMap([
        ["code_hash", scBytes32(codeHash)],
        ["expires_at", nativeToScVal(999n, { type: "u64" })],
      ]),
    });
    expect(offered).toMatchObject({
      type: "transfer_offered",
      unitId: unitId.toString("hex"),
      codeHash: codeHash.toString("hex"),
      expiresAt: 999,
    });

    const cancelled = decodeRegistryEvent({
      ...base,
      id: "variant-3",
      topic: [scSym("transfer_cancelled"), scBytes32(unitId)],
      value: scMap([]),
    });
    expect(cancelled).toMatchObject({
      type: "transfer_cancelled",
      unitId: unitId.toString("hex"),
    });

    const flagged = decodeRegistryEvent({
      ...base,
      id: "variant-4",
      topic: [scSym("unit_flagged"), scBytes32(unitId)],
      value: scMap([["reason_hash", scBytes32(reasonHash)]]),
    });
    expect(flagged).toMatchObject({
      type: "unit_flagged",
      reasonHash: reasonHash.toString("hex"),
    });

    const batch = decodeRegistryEvent({
      ...base,
      id: "variant-5",
      topic: [scSym("batch_committed"), scAddr(brand), scBytes32(sha256("VARIANT-BATCH"))],
      value: scMap([
        ["root", xdr.ScVal.scvString("abcd")],
        ["warranty_months", xdr.ScVal.scvString("24")],
        ["unit_count", nativeToScVal(7, { type: "u32" })],
      ]),
    });
    expect(batch).toMatchObject({ root: "abcd", warrantyMonths: 24, unitCount: 7 });

    const outcomeCases: Array<[xdr.ScVal, string]> = [
      [xdr.ScVal.scvVec([xdr.ScVal.scvString("Rejected")]), "Rejected"],
      [xdr.ScVal.scvString("Approved"), "Approved"],
      [nativeToScVal(2n, { type: "u64" }), "Rejected"],
      [xdr.ScVal.scvBool(false), "Pending"],
      [xdr.ScVal.scvVec([xdr.ScVal.scvString("Bogus")]), "Pending"],
      [nativeToScVal(99, { type: "u32" }), "Pending"],
    ];
    outcomeCases.forEach(([outcome, expected], index) => {
      const decoded = decodeRegistryEvent({
        ...base,
        id: `variant-outcome-${index}`,
        topic: [scSym("claim_resolved"), scBytes32(unitId)],
        value: scMap([
          ["claim_id", nativeToScVal(1, { type: "u32" })],
          ["outcome", outcome],
          ["report_hash", scBytes32(reasonHash)],
        ]),
      });
      expect(decoded).toMatchObject({ type: "claim_resolved", outcome: expected });
    });

    expect(() =>
      decodeRegistryEvent({
        ...base,
        id: "variant-bad-hex",
        topic: [scSym("batch_committed"), scAddr(brand), scBytes32(sha256("VARIANT-BATCH"))],
        value: scMap([
          ["root", xdr.ScVal.scvBool(true)],
          ["warranty_months", nativeToScVal(1, { type: "u32" })],
          ["unit_count", nativeToScVal(1, { type: "u32" })],
        ]),
      }),
    ).toThrow("Expected byte buffer or hex string");

    expect(() =>
      decodeRegistryEvent({
        ...base,
        id: "variant-bad-number",
        topic: [scSym("batch_committed"), scAddr(brand), scBytes32(sha256("VARIANT-BATCH"))],
        value: scMap([
          ["root", scBytes32(sha256("VARIANT-BATCH"))],
          ["warranty_months", xdr.ScVal.scvBool(true)],
          ["unit_count", nativeToScVal(1, { type: "u32" })],
        ]),
      }),
    ).toThrow("Expected numeric value");

    expect(
      decodeRegistryEvent({ ...base, id: "variant-empty", topic: [], value: scMap([]) }),
    ).toBeNull();
    expect(
      decodeRegistryEvent({
        ...base,
        id: "variant-unknown",
        topic: [scSym("not_an_event")],
        value: scMap([]),
      }),
    ).toBeNull();
  });
});

describe("@veritag/indexer poller recovery paths", () => {
  const contractId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";

  it("falls back to ledger-based fetching when the stored cursor has expired", async () => {
    const writer = new InMemoryIndexerWriter();
    await writer.saveCursor({ lastLedger: 42, lastCursor: "expired-cursor" });
    const calls: Array<Parameters<SorobanEventsProvider["fetchEvents"]>[0]> = [];
    const provider: SorobanEventsProvider = {
      async fetchEvents(params) {
        calls.push(params);
        if (calls.length === 1) throw new Error("cursor outside retention window");
        return { latestLedger: 50, cursor: "fresh-cursor", events: [] };
      },
    };

    const poller = new IndexerPoller({ contractId, provider, writer });
    await expect(poller.pollOnce()).resolves.toEqual({ fetched: 0, applied: 0, finalized: 0 });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.cursor).toBe("expired-cursor");
    expect(calls[0]!.startLedger).toBeUndefined();
    expect(calls[1]!.cursor).toBeUndefined();
    expect(calls[1]!.startLedger).toBe(42);
    expect(await writer.getCursor()).toEqual({ lastLedger: 50, lastCursor: "fresh-cursor" });
  });

  it("retains the previous cursor when a fallback page is empty", async () => {
    const writer = new InMemoryIndexerWriter();
    await writer.saveCursor({ lastLedger: 10, lastCursor: "stale" });
    let calls = 0;
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        calls++;
        if (calls === 1) throw new Error("expired cursor");
        return { latestLedger: 12, cursor: "", events: [] };
      },
    };

    const poller = new IndexerPoller({ contractId, provider, writer });
    await poller.pollOnce();
    expect(await writer.getCursor()).toEqual({ lastLedger: 10, lastCursor: "stale" });
  });

  it("discovers deployed passkey accounts and routes contract kinds supplied as an object", async () => {
    const factoryId = "CACCOUNTFACTORY";
    const deployed = Keypair.random().publicKey();
    const writer = new InMemoryIndexerWriter();
    const events: RawSorobanEvent[] = [
      {
        id: "discover-1",
        ledger: 60,
        txHash: "tx-discover-1",
        contractId: factoryId,
        topic: [scSym("account_deployed")],
        value: scMap([["account", scAddr(deployed)]]),
      },
      {
        id: "discover-2",
        ledger: 61,
        txHash: "tx-discover-2",
        contractId: factoryId,
        topic: [scSym("totally_unknown")],
        value: scMap([]),
      },
    ];
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        return { latestLedger: 70, cursor: "c-70", events };
      },
    };

    const poller = new IndexerPoller({
      contractIds: [factoryId],
      contractKinds: { [factoryId]: "account_factory" },
      provider,
      writer,
    });
    expect(poller.getWatchedContractIds()).toEqual([factoryId]);

    const summary = await poller.pollOnce();
    expect(summary.fetched).toBe(2);
    expect(summary.applied).toBe(1);
    expect(writer.deployedAccounts.has(deployed)).toBe(true);
    expect(poller.getWatchedContractIds()).toEqual([factoryId, deployed]);
  });

  it("rejects invalid backfill ranges and stops pagination on empty or out-of-range pages", async () => {
    const provider: SorobanEventsProvider = {
      async fetchEvents() {
        return { latestLedger: 100, cursor: "c-empty", events: [] };
      },
    };
    const poller = new IndexerPoller({
      contractId,
      provider,
      writer: new InMemoryIndexerWriter(),
    });

    await expect(poller.backfillRange(0, 10)).rejects.toThrow("Invalid backfill ledger range");
    await expect(poller.backfillRange(10, 5)).rejects.toThrow("Invalid backfill ledger range");
    await expect(poller.backfillRange(5, 10)).resolves.toEqual({
      pages: 1,
      fetched: 0,
      applied: 0,
    });

    const outOfRange: RawSorobanEvent[] = [
      {
        id: "out-of-range-1",
        ledger: 90,
        txHash: "tx-out-of-range",
        topic: [scSym("brand_verified")],
        value: scMap([]),
      },
    ];
    const provider2: SorobanEventsProvider = {
      async fetchEvents() {
        return { latestLedger: 120, cursor: "c-90", events: outOfRange };
      },
    };
    const poller2 = new IndexerPoller({
      contractId,
      provider: provider2,
      writer: new InMemoryIndexerWriter(),
    });
    await expect(poller2.backfillRange(10, 80)).resolves.toEqual({
      pages: 1,
      fetched: 0,
      applied: 0,
    });
  });

  it("reports zero-lag health before the first poll and guards empty contract ids", () => {
    const poller = new IndexerPoller({
      provider: {
        async fetchEvents() {
          return { latestLedger: 1, cursor: "", events: [] };
        },
      },
      writer: new InMemoryIndexerWriter(),
    });

    expect(poller.getHealthStatus()).toEqual({
      status: "healthy",
      lag: 0,
      latestLedger: null,
      currentLedger: 0,
    });

    poller.addWatchedContractId("");
    expect(poller.getWatchedContractIds()).toEqual([]);
    poller.addWatchedContractId(contractId, "registry");
    expect(poller.getWatchedContractIds()).toEqual([contractId]);
  });

  it("parses CLI arguments with missing values and serves 404 for unknown health routes", async () => {
    expect(parseCliArgs([])).toEqual({
      backfill: false,
      fromLedger: undefined,
      toLedger: undefined,
    });
    expect(parseCliArgs(["--backfill", "--from"])).toEqual({
      backfill: true,
      fromLedger: undefined,
      toLedger: undefined,
    });

    const poller = new IndexerPoller({
      provider: {
        async fetchEvents() {
          return { latestLedger: 1, cursor: "", events: [] };
        },
      },
      writer: new InMemoryIndexerWriter(),
    });
    const server = createHealthServer(poller);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/unknown`);
      expect(res.status).toBe(404);
      await expect(res.json()).resolves.toEqual({ error: "Not found" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("@veritag/indexer RpcEventsProvider request mapping", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("maps SDK event pages when fetching by cursor", async () => {
    vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockResolvedValue({ sequence: 900 } as never);
    const topic = [xdr.ScVal.scvSymbol("brand_verified")];
    const value = xdr.ScVal.scvVoid();
    const getEvents = vi.spyOn(rpc.Server.prototype, "getEvents").mockResolvedValue({
      latestLedger: 900,
      cursor: "cursor-900",
      events: [
        {
          id: "000900-1",
          ledger: 900,
          txHash: "tx-900",
          contractId: "C1",
          ledgerClosedAt: "2026-01-01T00:00:00Z",
          topic,
          value,
        },
        {
          id: "000900-2",
          ledger: 900,
          txHash: "tx-901",
          ledgerClosedAt: "2026-01-01T00:00:00Z",
          topic: [],
          value,
        },
      ],
    } as never);

    const provider = new RpcEventsProvider("http://rpc.example:8000");
    const page = await provider.fetchEvents({
      contractIds: ["C1", "C2"],
      cursor: "cur-1",
      limit: 10,
    });

    expect(getEvents).toHaveBeenCalledWith({
      cursor: "cur-1",
      filters: [{ type: "contract", contractIds: ["C1", "C2"] }],
      limit: 10,
    });
    expect(page.latestLedger).toBe(900);
    expect(page.cursor).toBe("cursor-900");
    expect(page.events[0]).toEqual({
      id: "000900-1",
      ledger: 900,
      txHash: "tx-900",
      contractId: "C1",
      ledgerClosedAt: "2026-01-01T00:00:00Z",
      topic,
      value,
    });
    expect(page.events[1]!.contractId).toBeUndefined();
  });

  it("defaults to a ledger window and infers the cursor from the last event", async () => {
    vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockResolvedValue({ sequence: 900 } as never);
    const getEvents = vi.spyOn(rpc.Server.prototype, "getEvents").mockResolvedValue({
      latestLedger: 900,
      cursor: undefined,
      events: [
        {
          id: "000800-1",
          ledger: 800,
          txHash: "tx-800",
          ledgerClosedAt: "2026-01-01T00:00:00Z",
          topic: [],
          value: xdr.ScVal.scvVoid(),
        },
      ],
    } as never);

    const provider = new RpcEventsProvider("https://rpc.example");
    const page = await provider.fetchEvents({ contractId: "C1" });

    expect(getEvents.mock.calls[0]![0]).toMatchObject({
      startLedger: 1,
      limit: 100,
      filters: [{ type: "contract", contractIds: ["C1"] }],
    });
    expect(page.cursor).toBe("000800-1");
  });

  it("returns an empty cursor for empty pages without a cursor", async () => {
    vi.spyOn(rpc.Server.prototype, "getLatestLedger").mockResolvedValue({ sequence: 500 } as never);
    vi.spyOn(rpc.Server.prototype, "getEvents").mockResolvedValue({
      latestLedger: 500,
      cursor: undefined,
      events: [],
    } as never);

    const provider = new RpcEventsProvider("https://rpc.example");
    expect((await provider.fetchEvents({})).cursor).toBe("");
  });
});

describe("@veritag/indexer PostgresIndexerWriter persistence paths", () => {
  function poolHarness(
    handler?: (
      sql: string,
      params: unknown[],
    ) => { rowCount: number | null; rows: unknown[] } | undefined,
  ) {
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        executed.push({ sql: sql.trim(), params });
        return handler?.(sql, params) ?? { rowCount: 1, rows: [{ id: "ok" }] };
      },
      release: vi.fn(),
    };
    const poolQueries: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      connect: async () => client,
      query: async (sql: string, params: unknown[] = []) => {
        poolQueries.push({ sql: sql.trim(), params });
        return handler?.(sql, params) ?? { rowCount: 0, rows: [] };
      },
      end: async () => {},
    } as unknown as pg.Pool;
    return { pool, client, executed, poolQueries };
  }

  const brand = Keypair.random().publicKey();
  const brandEvent: RawSorobanEvent = {
    id: "pg-brand-1",
    ledger: 10,
    txHash: "tx-pg-brand",
    ledgerClosedAt: "2026-01-01T00:00:00Z",
    topic: [scSym("brand_registered"), scAddr(brand)],
    value: scMap([["domain", xdr.ScVal.scvString("acme.example")]]),
  };

  it("reads, defaults, and persists indexer cursor state", async () => {
    const empty = poolHarness();
    const writer = new PostgresIndexerWriter(empty.pool);
    expect(await writer.getCursor()).toEqual({ lastLedger: 0, lastCursor: "" });
    expect(empty.poolQueries[0]!.params).toEqual(["soroban-registry"]);

    const withRow = poolHarness((sql) =>
      sql.includes("SELECT last_ledger")
        ? { rowCount: 1, rows: [{ last_ledger: "123", last_cursor: "abc" }] }
        : undefined,
    );
    const writer2 = new PostgresIndexerWriter(withRow.pool);
    expect(await writer2.getCursor("stream-x")).toEqual({ lastLedger: 123, lastCursor: "abc" });
    expect(withRow.poolQueries[0]!.params).toEqual(["stream-x"]);

    await writer.saveCursor({ lastLedger: 5, lastCursor: "cur-5" });
    const saved = empty.poolQueries.at(-1)!;
    expect(saved.sql).toContain("INSERT INTO indexer_state");
    expect(saved.params).toEqual(["soroban-registry", 5, "cur-5"]);
  });

  it("accepts a connection string and closes the pool", async () => {
    const writer = new PostgresIndexerWriter("postgres://user:pass@127.0.0.1:1/veritag");
    await expect(writer.close()).resolves.toBeUndefined();
  });

  it("finalizes events within ledger bounds and reads raw events by range", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    let finalizeCalls = 0;
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql: sql.trim(), params });
        if (sql.includes("UPDATE unit_events")) {
          finalizeCalls++;
          return finalizeCalls === 1
            ? { rowCount: 4, rows: [] }
            : { rowCount: null, rows: [] };
        }
        if (sql.includes("UPDATE raw_events")) return { rowCount: null, rows: [] };
        return {
          rowCount: 2,
          rows: [
            { id: "e1", contract_id: "C1", type: "brand_registered", ledger: 11 },
            { id: "e2", contract_id: null, type: "unit_flagged", ledger: 12 },
          ],
        };
      },
      end: async () => {},
    } as unknown as pg.Pool;
    const writer = new PostgresIndexerWriter(pool);

    expect(await writer.finalizeEventsUpTo(500, 100)).toBe(4);
    expect(calls[0]!.params).toEqual([100, 500]);
    expect(calls[1]!.sql).toContain("UPDATE raw_events");
    expect(calls[1]!.params).toEqual([100, 500]);

    expect(await writer.finalizeEventsUpTo(600)).toBe(0);
    expect(calls[2]!.params).toEqual([0, 600]);

    const rows = await writer.getRawEventsInLedgerRange(10, 20);
    expect(rows).toHaveLength(2);
    expect(calls[4]!.params).toEqual([10, 20]);
    expect(calls[4]!.sql).toContain("ORDER BY ledger ASC");
  });

  it("creates future partitions for raw event and transfer tables", async () => {
    const { pool, poolQueries } = poolHarness();
    const writer = new PostgresIndexerWriter(pool);

    await writer.ensurePartitionsForLedger(150_000, 0);
    expect(poolQueries.map((q) => q.sql)).toEqual([
      expect.stringContaining("raw_events_p100000"),
      expect.stringContaining("unit_transfers_p100000"),
    ]);

    poolQueries.length = 0;
    await writer.ensurePartitionsForLedger(250_001);
    expect(poolQueries).toHaveLength(4);
    expect(poolQueries.some((q) => q.sql.includes("raw_events_p300000"))).toBe(true);
    expect(poolQueries.some((q) => q.sql.includes("unit_transfers_p300000"))).toBe(true);

    await writer.close();
  });

  it("projects every remaining decoded event type through SQL projections", async () => {
    const { pool, executed } = poolHarness();
    const writer = new PostgresIndexerWriter(pool);
    const unitId = sha256("PG-UNIT").toString("hex");
    const batchId = sha256("PG-BATCH").toString("hex");
    const base = { ledger: 1, txHash: "tx", createdAt: "2026-01-01T00:00:00Z" };
    const events: DecodedEvent[] = [
      {
        ...base,
        id: "pg-service-center",
        type: "service_center_registered",
        brand,
        serviceCenter: "SC",
        authorized: true,
      },
      { ...base, id: "pg-duplicate", type: "duplicate_attempt", unitId, caller: brand },
      { ...base, id: "pg-claim", type: "claim_filed", unitId, claimId: 1, serviceCenter: "SC" },
      {
        ...base,
        id: "pg-resolve",
        type: "claim_resolved",
        unitId,
        claimId: 1,
        outcome: "Approved",
        reportHash: "aa",
      },
      {
        ...base,
        id: "pg-replace",
        type: "claim_resolved",
        unitId,
        claimId: 2,
        outcome: "Replaced",
        reportHash: "bb",
      },
      { ...base, id: "pg-flagged", type: "unit_flagged", unitId, reasonHash: "cc" },
      { ...base, id: "pg-recalled", type: "batch_recalled", brand, batchId, reasonHash: "dd" },
      { ...base, id: "pg-offered", type: "transfer_offered", unitId, codeHash: "ee", expiresAt: 1 },
      { ...base, id: "pg-cancelled", type: "transfer_cancelled", unitId },
      { ...base, id: "pg-passkey-added", type: "passkey_added", account: brand, credentialId: "ff" },
      { ...base, id: "pg-passkey-removed", type: "passkey_removed", account: brand, credentialId: "ff" },
      { ...base, id: "pg-passkey-rotated", type: "passkey_rotated", account: brand, newCredentialId: "ff" },
      { ...base, id: "pg-recovery", type: "recovery_updated", account: brand, recovery: "gg" },
      { ...base, id: "pg-deployed", type: "account_deployed", account: brand },
    ];

    for (const event of events) {
      await expect(writer.applyEvent(event, true)).resolves.toEqual({ applied: true });
    }

    const sql = executed.map((entry) => entry.sql).join("\n");
    expect(sql).toContain("INSERT INTO service_centers");
    expect(sql).toContain("UPDATE units SET duplicate_attempts");
    expect(sql).toContain("INSERT INTO claims");
    expect(sql).toContain("UPDATE claims SET outcome");
    expect(sql).toContain("INSERT INTO unit_provenance_edges");
    expect(sql).toContain("UPDATE units SET status = 'Flagged'");
    expect(sql).toContain("UPDATE batches SET recalled = TRUE");
    expect(sql).toContain("UPDATE passkey_wallets SET deployed = TRUE");
  });

  it("marks duplicates finalized only when requested and commits without projections", async () => {
    const event = decodeRegistryEvent(brandEvent)!;
    let unitEventInserts = 0;
    const { pool, executed } = poolHarness((sql) => {
      if (sql.includes("INSERT INTO unit_events")) {
        unitEventInserts++;
        return unitEventInserts === 1 ? { rowCount: 1, rows: [{ id: event.id }] } : { rowCount: 0, rows: [] };
      }
      return undefined;
    });
    const writer = new PostgresIndexerWriter(pool);

    await writer.applyEvent(event, false);
    await writer.applyEvent(event, false);
    expect(executed.some((entry) => entry.sql.startsWith("UPDATE unit_events SET finalized"))).toBe(
      false,
    );

    await writer.applyEvent(event, true);
    expect(executed.some((entry) => entry.sql.includes("UPDATE unit_events SET finalized = TRUE"))).toBe(
      true,
    );
    expect(executed.some((entry) => entry.sql.includes("UPDATE raw_events SET finalized = TRUE"))).toBe(
      true,
    );
  });

  it("rolls back the transaction and releases the client when a projection query fails", async () => {
    const executed: string[] = [];
    const release = vi.fn();
    const client = {
      query: async (sql: string) => {
        executed.push(sql.trim());
        if (sql.includes("INSERT INTO unit_events")) throw new Error("deadlock detected");
        return { rowCount: 1, rows: [{ id: "ok" }] };
      },
      release,
    };
    const pool = {
      connect: async () => client,
      query: async () => ({ rowCount: 0, rows: [] }),
      end: async () => {},
    } as unknown as pg.Pool;

    const writer = new PostgresIndexerWriter(pool);
    await expect(writer.applyEvent(decodeRegistryEvent(brandEvent)!, true)).rejects.toThrow(
      "deadlock detected",
    );
    expect(executed).toContain("ROLLBACK");
    expect(release).toHaveBeenCalled();
  });

  it("dispatches committed recall and flag alerts with brand domain context", async () => {
    const alerts = new AlertService({ contractId: "C-PG" });
    const dispatchSpy = vi.spyOn(alerts, "dispatchAlert").mockResolvedValue(undefined);
    let domainRows: Array<{ domain: string }> = [{ domain: "acme.example" }];
    const { pool } = poolHarness((sql) => {
      if (sql.includes("SELECT domain FROM brands") || sql.includes("JOIN brands b")) {
        return { rowCount: domainRows.length, rows: domainRows };
      }
      return undefined;
    });
    const writer = new PostgresIndexerWriter(pool, alerts);

    const recall: DecodedEvent = {
      type: "batch_recalled",
      id: "pg-alert-recall",
      ledger: 70,
      txHash: "tx-alert-recall",
      createdAt: "2026-01-01T00:00:00Z",
      brand,
      batchId: "batch-1",
      reasonHash: "reason-1",
    };
    await writer.applyEvent(recall, true);
    expect(dispatchSpy).toHaveBeenLastCalledWith(recall, { brandDomain: "acme.example" });

    domainRows = [];
    const flag: DecodedEvent = {
      type: "unit_flagged",
      id: "pg-alert-flag",
      ledger: 71,
      txHash: "tx-alert-flag",
      createdAt: "2026-01-01T00:00:00Z",
      unitId: "unit-1",
      reasonHash: "reason-2",
    };
    await writer.applyEvent(flag, true);
    expect(dispatchSpy).toHaveBeenLastCalledWith(flag, { brandDomain: undefined });

    dispatchSpy.mockRestore();
  });
});

describe("@veritag/indexer AlertService Telegram webhooks", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("formats Telegram payloads with Markdown parse mode and chat id", async () => {
    const alerts = new AlertService({
      discordUrl: "",
      slackUrl: "",
      telegramUrl: "https://telegram.example/bot",
      telegramChatId: "chat-42",
      contractId: "CCONTRACT-TG",
      network: "mainnet",
    });
    expect(alerts.configured).toBe(true);

    const event = {
      type: "batch_recalled" as const,
      id: "alert-tg-001",
      ledger: 700,
      txHash: "tx-tg-001",
      createdAt: "2026-01-20T09:00:00Z",
      brand: "GBRAND-TG",
      batchId: "batch-tg",
      reasonHash: "reason-tg",
    };
    await alerts.dispatchAlert(event, { brandDomain: "tg.example" });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://telegram.example/bot");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string);
    expect(body.chat_id).toBe("chat-42");
    expect(body.parse_mode).toBe("Markdown");
    expect(body.text).toContain("CRITICAL: Product Batch Recalled");
    expect(body.text).toContain("tg.example");
    expect(body.text).toContain("stellar.expert/explorer/public/tx/tx-tg-001");
    expect(body.text).toContain("stellar.expert/explorer/public/contract/CCONTRACT-TG");
  });

  it("omits Telegram chat_id when unset and reports unconfigured services", async () => {
    const alerts = new AlertService({
      discordUrl: "",
      slackUrl: "",
      telegramUrl: "https://telegram.example/bot",
      network: "public",
    });
    expect(alerts.configured).toBe(true);

    const event = {
      type: "unit_flagged" as const,
      id: "alert-tg-002",
      ledger: 701,
      txHash: "tx-tg-002",
      createdAt: "2026-01-20T10:00:00Z",
      unitId: "unit-tg",
      reasonHash: "reason-tg",
    };
    await alerts.dispatchAlert(event);

    const body = JSON.parse(fetchMock.mock.calls[0]![1].body as string);
    expect(body.chat_id).toBeUndefined();
    expect(body.text).toContain("HIGH: Unit Flagged");
    expect(body.text).toContain("stellar.expert/explorer/public/tx/tx-tg-002");

    const unconfigured = new AlertService({ discordUrl: "", slackUrl: "", telegramUrl: "" });
    expect(unconfigured.configured).toBe(false);
  });

  it("ignores registry events that are not alerts", async () => {
    const alerts = new AlertService({ discordUrl: "https://discord.example/webhook" });
    await alerts.dispatchAlert({
      type: "brand_verified",
      id: "brand-verified-1",
      ledger: 1,
      txHash: "tx-brand-verified",
      createdAt: "2026-01-01T00:00:00Z",
      brand: "GBRAND",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
