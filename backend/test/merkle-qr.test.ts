import { Keypair } from "@stellar/stellar-sdk";
import {
  computeUnitId,
  sha256,
  verifyMerkleProof,
} from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import type { BatchUnitProvisionRecord } from "../src/db/repository.js";
import {
  buildProductionBatch,
  decryptSecret,
  encryptSecret,
} from "../src/services/merkle.js";
import {
  formatPrintableExport,
  toCsvExport,
  type PrintableUnitRow,
} from "../src/services/qr.js";

const ENCRYPTION_KEY = "unit-test-encryption-key";

describe("AES-256-GCM secret encryption", () => {
  it("round-trips plaintext and produces a fresh IV per encryption", () => {
    const first = encryptSecret("SCRATCH-SECRET-1234", ENCRYPTION_KEY);
    const second = encryptSecret("SCRATCH-SECRET-1234", ENCRYPTION_KEY);

    expect(first.split(":")).toHaveLength(3);
    expect(first).not.toBe(second);
    expect(decryptSecret(first, ENCRYPTION_KEY)).toBe("SCRATCH-SECRET-1234");
    expect(decryptSecret(second, ENCRYPTION_KEY)).toBe("SCRATCH-SECRET-1234");
    expect(decryptSecret(encryptSecret("unicodé-秘密", ENCRYPTION_KEY), ENCRYPTION_KEY)).toBe(
      "unicodé-秘密",
    );
  });

  it("rejects a wrong key and tampered ciphertext, tag, or IV", () => {
    const payload = encryptSecret("SECRET", ENCRYPTION_KEY);
    const [iv, tag, data] = payload.split(":") as [string, string, string];

    expect(() => decryptSecret(payload, "wrong-key")).toThrow();

    const flip = (hex: string): string =>
      `${hex.slice(0, -1)}${hex.endsWith("0") ? "1" : "0"}`;
    expect(() => decryptSecret(`${iv}:${tag}:${flip(data)}`, ENCRYPTION_KEY)).toThrow();
    expect(() => decryptSecret(`${iv}:${flip(tag)}:${data}`, ENCRYPTION_KEY)).toThrow();
    expect(() => decryptSecret(`${flip(iv)}:${tag}:${data}`, ENCRYPTION_KEY)).toThrow();
  });

  it("rejects malformed payloads", () => {
    expect(() => decryptSecret("", ENCRYPTION_KEY)).toThrow("MalformedEncryptedSecret");
    expect(() => decryptSecret("aabb:ccdd", ENCRYPTION_KEY)).toThrow("MalformedEncryptedSecret");
  });
});

describe("buildProductionBatch", () => {
  const brand = Keypair.random().publicKey();

  it("builds verifiable Merkle proofs and encrypted secrets per serial", () => {
    const built = buildProductionBatch({
      brand,
      batchCode: "LOT-42",
      warrantyMonths: 24,
      productMeta: { model: "Titan", sku: "T-1" },
      serials: ["SN-1", "SN-2", "SN-3"],
      encryptionKeySecret: ENCRYPTION_KEY,
    });

    expect(built.batch.batchId).toBe(sha256("LOT-42").toString("hex"));
    expect(built.batch.unitCount).toBe(3);
    expect(built.batch.recalled).toBe(false);
    expect(built.batch.productMetaHash).toBe(
      sha256(JSON.stringify({ model: "Titan", sku: "T-1" })).toString("hex"),
    );

    const root = Buffer.from(built.batch.merkleRoot, "hex");
    for (const unit of built.units) {
      const secret = decryptSecret(unit.encryptedSecret!, ENCRYPTION_KEY);
      expect(sha256(secret).toString("hex")).toBe(unit.secretHash);
      expect(
        computeUnitId(
          brand,
          Buffer.from(built.batch.batchId, "hex"),
          Buffer.from(unit.serialHash, "hex"),
        ).toString("hex"),
      ).toBe(unit.unitId);
      const leaf = sha256(
        Buffer.concat([
          Buffer.from(unit.serialHash, "hex"),
          Buffer.from(unit.secretHash, "hex"),
        ]),
      );
      expect(
        verifyMerkleProof(root, leaf, unit.proof.map((hex) => Buffer.from(hex, "hex"))),
      ).toBe(true);
    }

    const first = built.units[0]!;
    const leaf = sha256(
      Buffer.concat([Buffer.from(first.serialHash, "hex"), Buffer.from(first.secretHash, "hex")]),
    );
    expect(
      verifyMerkleProof(root, leaf, first.proof.map((hex) => Buffer.from(hex, "hex")).slice(1)),
    ).toBe(false);
  });

  it("generates zero-padded serials from count and keeps object/string metadata hashes aligned", () => {
    const generated = buildProductionBatch({
      brand,
      batchCode: "GEN",
      warrantyMonths: 12,
      productMeta: "meta",
      count: 2,
      encryptionKeySecret: ENCRYPTION_KEY,
    });
    expect(generated.units.map((u) => u.serial)).toEqual(["GEN-000001", "GEN-000002"]);

    const asObject = buildProductionBatch({
      brand,
      batchCode: "META",
      warrantyMonths: 12,
      productMeta: { a: 1 },
      count: 1,
      encryptionKeySecret: ENCRYPTION_KEY,
    });
    const asString = buildProductionBatch({
      brand,
      batchCode: "META",
      warrantyMonths: 12,
      productMeta: JSON.stringify({ a: 1 }),
      count: 1,
      encryptionKeySecret: ENCRYPTION_KEY,
    });
    expect(asObject.batch.productMetaHash).toBe(asString.batch.productMetaHash);
  });

  it("rejects empty batches and duplicate serials", () => {
    expect(() =>
      buildProductionBatch({
        brand,
        batchCode: "EMPTY",
        warrantyMonths: 1,
        productMeta: "m",
        encryptionKeySecret: ENCRYPTION_KEY,
      }),
    ).toThrow("Batch must contain at least one unit");

    expect(() =>
      buildProductionBatch({
        brand,
        batchCode: "DUP",
        warrantyMonths: 1,
        productMeta: "m",
        serials: ["A", "A"],
        encryptionKeySecret: ENCRYPTION_KEY,
      }),
    ).toThrow("Duplicate serial numbers in batch");
  });
});

describe("CSV export escaping", () => {
  const row = (overrides: Partial<PrintableUnitRow> = {}): PrintableUnitRow => ({
    unitId: "u1",
    serial: "SN-1",
    scratchSecret: "SECRET",
    qrUrl: "https://scan.example/v/b/1/2",
    serialHash: "a".repeat(64),
    proof: [],
    ...overrides,
  });

  it("emits only the header for an empty export", () => {
    expect(toCsvExport([])).toBe("unit_id,serial,scratch_secret,qr_url,serial_hash");
  });

  it("quotes commas, quotes, and newlines while doubling embedded quotes", () => {
    const csv = toCsvExport([
      row(),
      row({
        unitId: "a,b",
        serial: 'he said "hi"',
        scratchSecret: "line1\nline2",
      }),
    ]);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("unit_id,serial,scratch_secret,qr_url,serial_hash");
    expect(lines[1]).toBe("u1,SN-1,SECRET,https://scan.example/v/b/1/2," + "a".repeat(64));
    expect(csv).toContain('"a,b"');
    expect(csv).toContain('"he said ""hi"""');
    expect(csv).toContain('"line1\nline2"');
  });
});

describe("formatPrintableExport", () => {
  const brand = Keypair.random().publicKey();
  const provision = (encryptedSecret: string | null): BatchUnitProvisionRecord => ({
    unitId: "b".repeat(64),
    brand,
    batchId: "c".repeat(64),
    serial: "SN-9",
    serialHash: "d".repeat(64),
    secretHash: "e".repeat(64),
    encryptedSecret,
    proof: ["f".repeat(64)],
    exportedAt: null,
  });

  it("decrypts secrets, builds scan URLs, and optionally renders QR codes", () => {
    const rows = formatPrintableExport(
      [provision(encryptSecret("SCRATCH-9", ENCRYPTION_KEY))],
      "https://scan.veritag.io/",
      ENCRYPTION_KEY,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.scratchSecret).toBe("SCRATCH-9");
    expect(rows[0]!.qrUrl).toBe(
      `https://scan.veritag.io/v/${encodeURIComponent(brand)}/${"c".repeat(64)}/SN-9#s=SCRATCH-9`,
    );
    expect(rows[0]!.qrSvg).toContain("<svg");
    expect(rows[0]!.qrDataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    const withoutQr = formatPrintableExport(
      [provision(encryptSecret("SCRATCH-9", ENCRYPTION_KEY))],
      "https://scan.veritag.io",
      ENCRYPTION_KEY,
      false,
    );
    expect(withoutQr[0]!.qrSvg).toBeUndefined();
    expect(withoutQr[0]!.qrDataUrl).toBeUndefined();
  });

  it("throws SecretsAlreadyPurged when the encrypted secret is gone", () => {
    expect(() =>
      formatPrintableExport([provision(null)], "https://scan.veritag.io", ENCRYPTION_KEY),
    ).toThrow("SecretsAlreadyPurged");
  });
});
