import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import {
  MAX_PROOF_DEPTH,
  MerkleTree,
  VeritagError,
  computeMerkleRootStream,
  deserializeProof,
  serializeProof,
  sha256,
  verifyMerkleProof,
} from "../src/index.js";

function makeLeaf(index: number): Buffer {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(index, 0);
  return sha256(buf);
}

async function* toAsyncIterable<T>(items: readonly T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

describe("@veritag/sdk streaming MerkleTree & proof serialization", () => {
  it("produces bit-identical roots between new MerkleTree(leaves) and computeMerkleRootStream across sizes 1..1025", async () => {
    const allLeaves = Array.from({ length: 1025 }, (_, i) => makeLeaf(i));
    const sizes = [
      ...Array.from({ length: 65 }, (_, i) => i + 1),
      127, 128, 129,
      255, 256, 257,
      511, 512, 513,
      1023, 1024, 1025,
    ];

    for (const size of sizes) {
      const slice = allLeaves.slice(0, size);
      const syncTree = new MerkleTree(slice);
      const streamRoot = await computeMerkleRootStream(toAsyncIterable(slice));
      expect(streamRoot.equals(syncTree.root)).toBe(true);
    }
  }, 30_000);

  it("builds MerkleTree from async iterable in chunks with progress callbacks", async () => {
    const leaves = Array.from({ length: 25 }, (_, i) => makeLeaf(i));
    const progressCalls: number[] = [];

    const tree = await MerkleTree.fromAsyncIterable(toAsyncIterable(leaves), {
      chunkSize: 10,
      onProgress: (processed) => progressCalls.push(processed),
    });

    const syncTree = new MerkleTree(leaves);
    expect(tree.leafCount).toBe(25);
    expect(tree.root.equals(syncTree.root)).toBe(true);
    expect(progressCalls).toEqual([10, 20, 25]);
  });

  it("supports getProofByLeaf and serializeProof / deserializeProof round-trips", () => {
    const leaves = Array.from({ length: 9 }, (_, i) => makeLeaf(i));
    const tree = new MerkleTree(leaves);

    const targetLeaf = leaves[5]!;
    const proof = tree.getProofByLeaf(targetLeaf);
    expect(proof).toEqual(tree.getProof(5));
    expect(verifyMerkleProof(tree.root, targetLeaf, proof)).toBe(true);

    const packed = serializeProof(proof);
    expect(packed.length).toBe(proof.length * 32);

    const unpacked = deserializeProof(packed);
    expect(unpacked).toHaveLength(proof.length);
    expect(verifyMerkleProof(tree.root, targetLeaf, unpacked)).toBe(true);

    // Unknown leaf throws MERKLE_LEAF_NOT_FOUND
    expect(() => tree.getProofByLeaf(sha256("missing-leaf"))).toThrowError(VeritagError);

    // Validation on serializeProof / deserializeProof
    const tooDeep = Array.from({ length: MAX_PROOF_DEPTH + 1 }, () => Buffer.alloc(32, 1));
    expect(() => serializeProof(tooDeep)).toThrowError(VeritagError);
    expect(() => serializeProof([Buffer.alloc(16)])).toThrowError(VeritagError);
    expect(() => deserializeProof(Buffer.alloc(33))).toThrowError(VeritagError);
    expect(() => deserializeProof(Buffer.alloc((MAX_PROOF_DEPTH + 1) * 32))).toThrowError(
      VeritagError,
    );
  });
});
