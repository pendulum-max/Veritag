import { describe, expect, it } from "vitest";
import {
  derSignatureToCompactLowS,
  extractP256UncompressedPublicKey,
  parseAuthenticatorDataFlags,
} from "../src/webauthn.js";

const P256_CURVE_ORDER =
  0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const P256_HALF_ORDER = P256_CURVE_ORDER >> 1n;

function bytesToBigInt(bytes: Uint8Array): bigint {
  if (bytes.length === 0) return 0n;
  return BigInt("0x" + Buffer.from(bytes).toString("hex"));
}

function bigIntToBytes32(value: bigint): Buffer {
  if (value <= 0n || value >= P256_CURVE_ORDER) {
    throw new Error("ECDSA scalar out of P-256 curve order range");
  }
  const hex = value.toString(16).padStart(64, "0");
  return Buffer.from(hex, "hex");
}

describe("parseAuthenticatorDataFlags", () => {
  it("parses UP flag only", () => {
    const authData = Buffer.alloc(37, 0);
    authData[32] = 0x01;
    const flags = parseAuthenticatorDataFlags(authData);
    expect(flags.up).toBe(true);
    expect(flags.uv).toBe(false);
    expect(flags.be).toBe(false);
    expect(flags.bs).toBe(false);
    expect(flags.at).toBe(false);
    expect(flags.ed).toBe(false);
    expect(flags.raw).toBe(0x01);
  });

  it("parses multiple flags (UP, UV, BE)", () => {
    const authData = Buffer.alloc(37, 0);
    authData[32] = 0x0F; // bits 0-3 set: UP(1), UV(bit2), BE(bit3), bs NOT set
    const flags = parseAuthenticatorDataFlags(authData);
    expect(flags.up).toBe(true);
    expect(flags.uv).toBe(true);
    expect(flags.be).toBe(true);
    expect(flags.bs).toBe(false);
    expect(flags.at).toBe(false);
    expect(flags.ed).toBe(false);
    expect(flags.raw).toBe(0x0F);
  });

  it("throws error for insufficient length", () => {
    expect(() => parseAuthenticatorDataFlags(Buffer.alloc(36))).toThrow(
      "Invalid WebAuthn authenticatorData length",
    );
  });

  it("parses AT and ED flags", () => {
    const authData = Buffer.alloc(37, 0);
    authData[32] = 0x41; // bits 0=UP, 6=AT
    const flags = parseAuthenticatorDataFlags(authData);
    expect(flags.up).toBe(true);
    expect(flags.at).toBe(true);
    expect(flags.raw).toBe(0x41);
  });
});

describe("extractP256UncompressedPublicKey", () => {
  it("extracts from 65-byte uncompressed SEC1 key (0x04 || X || Y)", () => {
    const fakeXY = Buffer.alloc(64, 0x33);
    const spkiHeader = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex");
    const spkiDer = Buffer.concat([spkiHeader, fakeXY]);

    const extracted = extractP256UncompressedPublicKey(spkiDer);
    expect(extracted.length).toBe(65);
    expect(extracted[0]).toBe(0x04);
    expect(extracted.subarray(1).equals(fakeXY)).toBe(true);
  });

  it("extracts from 64-byte raw XY coordinates", () => {
    const xy = Buffer.alloc(64, 0x42);
    const result = extractP256UncompressedPublicKey(xy);
    expect(result.length).toBe(65);
    expect(result[0]).toBe(0x04);
    expect(result.subarray(1).equals(xy)).toBe(true);
  });

  it("extracts from COSE_Key CBOR map", () => {
    const xCoord = Buffer.alloc(32, 0x01);
    const yCoord = Buffer.alloc(32, 0x02);
    // Build buffer with 0x21 0x58 0x20 <32B X> pattern for X and 0x22 0x58 0x20 <32B Y> for Y
    // The code scans for these patterns anywhere in the buffer
    const inner: Buffer = Buffer.alloc(2 + 3 + 32 + 3 + 32);
    let off = 0;
    inner[off++] = 0x21;
    inner[off++] = 0x58;
    inner[off++] = 0x20;
    inner.set(xCoord, off);
    off += 32;
    inner[off++] = 0x22;
    inner[off++] = 0x58;
    inner[off++] = 0x20;
    inner.set(yCoord, off);
    off += 32;

    const extracted = extractP256UncompressedPublicKey(inner.subarray(0, off));
    expect(extracted.length).toBe(65);
    expect(extracted[0]).toBe(0x04);
    expect(extracted.subarray(1, 33).equals(xCoord)).toBe(true);
    expect(extracted.subarray(33).equals(yCoord)).toBe(true);
  });

  it("throws error when unable to extract key", () => {
    const junk = Buffer.alloc(20, 0xAA);
    expect(() => extractP256UncompressedPublicKey(junk)).toThrow(
      "Unable to extract 65-byte uncompressed P-256 public key",
    );
  });
});

describe("derSignatureToCompactLowS", () => {
  it("normalizes high-S to low-S", () => {
    const r = 12345678901234567890n;
    const highS = P256_HALF_ORDER + 1n; // Just above half order
    const expectedLowS = P256_CURVE_ORDER - highS;

    const rBytes = Buffer.from(r.toString(16).padStart(64, "0"), "hex");
    const sBytes = Buffer.concat([
      Buffer.from([0x00]),
      Buffer.from(highS.toString(16).padStart(64, "0"), "hex"),
    ]);
    const derBody = Buffer.concat([
      Buffer.from([0x02, rBytes.length]),
      rBytes,
      Buffer.from([0x02, sBytes.length]),
      sBytes,
    ]);
    const derSig = Buffer.concat([Buffer.from([0x30, derBody.length]), derBody]);

    const compact = derSignatureToCompactLowS(derSig);
    expect(compact.length).toBe(64);
    const parsedS = BigInt("0x" + compact.subarray(32, 64).toString("hex"));
    expect(parsedS).toBe(expectedLowS);
    expect(parsedS <= P256_HALF_ORDER).toBe(true);
  });

  it("handles raw 64-byte signature input (no ASN.1 DER header)", () => {
    const rawSig = Buffer.alloc(64, 0xAA);
    const result = derSignatureToCompactLowS(rawSig);
    expect(result.length).toBe(64);
  });

  it("throws on invalid DER header", () => {
    expect(() => derSignatureToCompactLowS(Buffer.alloc(1))).toThrow(
      "Invalid ASN.1 DER ECDSA signature header",
    );
  });

  it("throws on truncated DER signature", () => {
    expect(() => derSignatureToCompactLowS(Buffer.from([0x30, 0x07, 0x01, 0x01, 0x01, 0x01, 0x01, 0x01]))).toThrow(
      "ASN.1 DER signature truncated",
    );
  });
});