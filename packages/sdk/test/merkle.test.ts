import { Keypair } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import {
  MAX_PROOF_DEPTH,
  MerkleTree,
  VeritagError,
  computeLeaf,
  computeSecretHash,
  computeSerialHash,
  computeUnitId,
  hashPair,
  hexToBytes32,
  sha256,
  toBytes,
  verifyMerkleProof,
} from "../src/index.js";

describe("merkle helpers & boundary cases", () => {
  it("converts string and Uint8Array inputs via toBytes and hexToBytes32", () => {
    expect(toBytes("abc").equals(Buffer.from("abc", "utf8"))).toBe(true);
    expect(toBytes(new Uint8Array([1, 2])).equals(Buffer.from([1, 2]))).toBe(true);

    const hex = "ab".repeat(32);
    expect(hexToBytes32(hex).length).toBe(32);
    expect(hexToBytes32(`0x${hex}`).equals(hexToBytes32(hex))).toBe(true);

    expect(() => hexToBytes32("abcd")).toThrow(/Expected 32-byte hex string/);
    expect(() => hexToBytes32("zz".repeat(32))).toThrow(/Expected 32-byte hex string/);
  });

  it("validates 32-byte inputs on computeLeaf, computeUnitId, and hashPair", () => {
    const valid = sha256("ok");
    const short = Buffer.alloc(16);

    expect(() => computeLeaf(short, valid)).toThrow(/must each be 32 bytes/);
    expect(() => computeLeaf(valid, short)).toThrow(/must each be 32 bytes/);

    const brand = Keypair.random().publicKey();
    expect(() => computeUnitId(brand, short, valid)).toThrow(/must each be 32 bytes/);
    expect(() => computeUnitId(brand, valid, short)).toThrow(/must each be 32 bytes/);

    expect(() => hashPair(short, valid)).toThrow(/must be 32 bytes/);
    expect(() => hashPair(valid, short)).toThrow(/must be 32 bytes/);

    const other = sha256("other");
    expect(hashPair(valid, other).equals(hashPair(other, valid))).toBe(true);
  });

  it("handles MerkleTree construction and getProof boundary errors", () => {
    expect(() => new MerkleTree([])).toThrow(/empty leaf list/);
    expect(() => new MerkleTree([Buffer.alloc(31)])).toThrow(/32-byte hashes/);

    const leaf = computeLeaf(computeSerialHash("SN-1"), computeSecretHash("SEC-1"));
    const single = new MerkleTree([leaf]);
    expect(single.leafCount).toBe(1);
    expect(single.root.equals(leaf)).toBe(true);
    expect(single.getProof(0)).toEqual([]);
    expect(verifyMerkleProof(single.root, leaf, [])).toBe(true);

    expect(() => single.getProof(-1)).toThrow(VeritagError);
    expect(() => single.getProof(1)).toThrow(VeritagError);
    expect(() => single.getProof(0.5)).toThrow(VeritagError);
  });

  it("returns false in verifyMerkleProof for invalid lengths or excessive depth", () => {
    const leaf = sha256("leaf");
    const tooDeepProof = Array.from({ length: MAX_PROOF_DEPTH + 1 }, () => leaf);

    expect(verifyMerkleProof(leaf, leaf, tooDeepProof)).toBe(false);
    expect(verifyMerkleProof(Buffer.alloc(31), leaf, [])).toBe(false);
    expect(verifyMerkleProof(leaf, Buffer.alloc(31), [])).toBe(false);
    expect(verifyMerkleProof(leaf, leaf, [Buffer.alloc(31)])).toBe(false);
  });
});
