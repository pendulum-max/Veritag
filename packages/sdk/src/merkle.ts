import { Buffer } from "buffer";
import { Address, hash as stellarSha256, nativeToScVal } from "@stellar/stellar-sdk";
import { VeritagError } from "./errors.js";

export const MAX_PROOF_DEPTH = 32;

export interface MerkleStreamOptions {
  chunkSize?: number;
  onProgress?: (processed: number) => void;
}

export function toBytes(input: Uint8Array | string): Buffer {
  if (typeof input === "string") {
    return Buffer.from(input, "utf8");
  }
  return Buffer.from(input);
}

export function hexToBytes32(hex: string): Buffer {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new VeritagError(
      `Expected 32-byte hex string (64 hex chars), got length ${clean.length}`,
      "MERKLE_INVALID_HEX",
      { length: clean.length },
    );
  }
  return Buffer.from(clean, "hex");
}

export function sha256(data: Uint8Array | string): Buffer<ArrayBuffer> {
  return Buffer.from(stellarSha256(toBytes(data)));
}

export function computeSerialHash(serial: Uint8Array | string): Buffer {
  return sha256(serial);
}

export function computeSecretHash(secret: Uint8Array | string): Buffer {
  return sha256(secret);
}

/**
 * Matches Soroban contract `merkle::compute_leaf`:
 * `leaf = sha256(serial_hash || secret_hash)`
 */
export function computeLeaf(serialHash: Uint8Array, secretHash: Uint8Array): Buffer {
  if (serialHash.length !== 32 || secretHash.length !== 32) {
    throw new VeritagError(
      "serialHash and secretHash must each be 32 bytes",
      "MERKLE_INVALID_HASH_LENGTH",
      { serialHashLength: serialHash.length, secretHashLength: secretHash.length },
    );
  }
  return sha256(Buffer.concat([Buffer.from(serialHash), Buffer.from(secretHash)]));
}

/**
 * Matches Soroban contract `merkle::compute_unit_id`:
 * `unit_id = sha256(brand.to_xdr() || batch_id || serial_hash)`
 */
export function computeUnitId(
  brandAddress: string,
  batchId: Uint8Array,
  serialHash: Uint8Array,
): Buffer {
  if (batchId.length !== 32 || serialHash.length !== 32) {
    throw new VeritagError(
      "batchId and serialHash must each be 32 bytes",
      "MERKLE_INVALID_HASH_LENGTH",
      { batchIdLength: batchId.length, serialHashLength: serialHash.length },
    );
  }
  const brandScVal = nativeToScVal(Address.fromString(brandAddress), { type: "address" });
  const brandXdr = Buffer.from(brandScVal.toXDR());
  return sha256(Buffer.concat([brandXdr, Buffer.from(batchId), Buffer.from(serialHash)]));
}

/**
 * Sorted-pair internal node hash matching Soroban contract `merkle::hash_pair`:
 * `sha256(min(a, b) || max(a, b))`
 */
export function hashPair(a: Uint8Array, b: Uint8Array): Buffer {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== 32 || bufB.length !== 32) {
    throw new VeritagError(
      "Merkle node hashes must be 32 bytes",
      "MERKLE_INVALID_HASH_LENGTH",
      { leftLength: bufA.length, rightLength: bufB.length },
    );
  }
  const ordered = Buffer.compare(bufA, bufB) <= 0 ? [bufA, bufB] : [bufB, bufA];
  return sha256(Buffer.concat(ordered)) as Buffer<ArrayBuffer>;
}

export function verifyMerkleProof(
  merkleRoot: Uint8Array,
  leaf: Uint8Array,
  proof: readonly Uint8Array[],
): boolean {
  if (proof.length > MAX_PROOF_DEPTH || merkleRoot.length !== 32 || leaf.length !== 32) {
    return false;
  }
  let computed: Buffer<ArrayBuffer> = Buffer.from(leaf);
  for (const sibling of proof) {
    if (sibling.length !== 32) {
      return false;
    }
    computed = hashPair(computed, sibling) as Buffer<ArrayBuffer>;
  }
  return Buffer.compare(computed, Buffer.from(merkleRoot)) === 0;
}

/**
 * Serializes a Merkle proof into a packed `N * 32`-byte buffer,
 * validating 32-byte sibling hashes and `MAX_PROOF_DEPTH`.
 */
export function serializeProof(proof: readonly Uint8Array[]): Buffer {
  if (proof.length > MAX_PROOF_DEPTH) {
    throw new VeritagError(
      `Merkle proof exceeds MAX_PROOF_DEPTH (${proof.length} > ${MAX_PROOF_DEPTH})`,
      "MERKLE_INVALID_PROOF",
      { depth: proof.length, maxDepth: MAX_PROOF_DEPTH },
    );
  }
  const chunks: Buffer[] = [];
  for (let i = 0; i < proof.length; i++) {
    const node = proof[i]!;
    if (node.length !== 32) {
      throw new VeritagError(
        `Merkle proof element ${i} must be 32 bytes (got ${node.length})`,
        "MERKLE_INVALID_HASH_LENGTH",
        { index: i, length: node.length },
      );
    }
    chunks.push(Buffer.from(node));
  }
  return Buffer.concat(chunks);
}

/**
 * Deserializes a packed `N * 32`-byte buffer back into a Merkle proof array,
 * validating 32-byte alignment and `MAX_PROOF_DEPTH`.
 */
export function deserializeProof(bytes: Uint8Array): Buffer[] {
  if (bytes.length % 32 !== 0) {
    throw new VeritagError(
      `Serialized Merkle proof length (${bytes.length}) must be a multiple of 32 bytes`,
      "MERKLE_INVALID_PROOF",
      { byteLength: bytes.length },
    );
  }
  const depth = bytes.length / 32;
  if (depth > MAX_PROOF_DEPTH) {
    throw new VeritagError(
      `Serialized Merkle proof exceeds MAX_PROOF_DEPTH (${depth} > ${MAX_PROOF_DEPTH})`,
      "MERKLE_INVALID_PROOF",
      { depth, maxDepth: MAX_PROOF_DEPTH },
    );
  }
  const buf = Buffer.from(bytes);
  const proof: Buffer[] = [];
  for (let offset = 0; offset < buf.length; offset += 32) {
    proof.push(Buffer.from(buf.subarray(offset, offset + 32)));
  }
  return proof;
}

/**
 * Computes the Merkle root of an async stream of 32-byte leaves in O(log N) memory,
 * producing a root bit-identical to `new MerkleTree(leaves).root`.
 */
export async function computeMerkleRootStream(
  leaves: AsyncIterable<Uint8Array>,
): Promise<Buffer> {
  const frontier: Array<Buffer | undefined> = [];
  let count = 0;

  for await (const leaf of leaves) {
    if (leaf.length !== 32) {
      throw new VeritagError(
        `All leaves must be 32-byte hashes (got ${leaf.length} at index ${count})`,
        "MERKLE_INVALID_HASH_LENGTH",
        { index: count, length: leaf.length },
      );
    }
    count++;
    let current = Buffer.from(leaf);
    let level = 0;
    while (true) {
      const pending = frontier[level];
      if (pending === undefined) {
        frontier[level] = current;
        break;
      }
      current = hashPair(pending, current) as Buffer<ArrayBuffer>;
      frontier[level] = undefined;
      level++;
    }
  }

  if (count === 0) {
    throw new VeritagError(
      "Cannot compute Merkle root from an empty leaf stream",
      "MERKLE_EMPTY_LEAVES",
    );
  }

  const firstLevel = frontier.findIndex((node) => node !== undefined);
  let acc = frontier[firstLevel]!;
  if (firstLevel === frontier.length - 1) {
    return Buffer.from(acc);
  }

  // Duplicate-pair odd trailing node to match `MerkleTree` layer construction
  acc = hashPair(acc, acc);
  for (let level = firstLevel + 1; level < frontier.length; level++) {
    const sibling = frontier[level];
    acc = sibling !== undefined ? hashPair(sibling, acc) : hashPair(acc, acc);
  }
  return Buffer.from(acc);
}

export class MerkleTree {
  private readonly layers: Buffer[][];
  private leafIndexMap?: Map<string, number>;

  constructor(leaves: readonly Uint8Array[]) {
    if (leaves.length === 0) {
      throw new VeritagError(
        "Cannot construct MerkleTree from an empty leaf list",
        "MERKLE_EMPTY_LEAVES",
      );
    }
    const baseLayer = leaves.map((leaf) => {
      if (leaf.length !== 32) {
        throw new VeritagError(
          "All leaves must be 32-byte hashes",
          "MERKLE_INVALID_HASH_LENGTH",
          { length: leaf.length },
        );
      }
      return Buffer.from(leaf);
    });

    this.layers = [baseLayer];
    while (this.layers[this.layers.length - 1]!.length > 1) {
      const current = this.layers[this.layers.length - 1]!;
      const next: Buffer[] = [];
      for (let i = 0; i < current.length; i += 2) {
        const left = current[i]!;
        const right = i + 1 < current.length ? current[i + 1]! : left;
        next.push(hashPair(left, right));
      }
      this.layers.push(next);
    }
  }

  /**
   * Builds a `MerkleTree` from an async iterable of 32-byte leaves, yielding to the
   * event loop every `chunkSize` leaves and reporting progress via `onProgress`.
   */
  static async fromAsyncIterable(
    leaves: AsyncIterable<Uint8Array>,
    options: MerkleStreamOptions = {},
  ): Promise<MerkleTree> {
    const chunkSize = options.chunkSize ?? 1024;
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new VeritagError(
        `chunkSize must be a positive integer (got ${chunkSize})`,
        "MERKLE_INVALID_CHUNK_SIZE",
        { chunkSize },
      );
    }

    const collected: Buffer[] = [];
    let sinceYield = 0;

    for await (const leaf of leaves) {
      if (leaf.length !== 32) {
        throw new VeritagError(
          `All leaves must be 32-byte hashes (got ${leaf.length})`,
          "MERKLE_INVALID_HASH_LENGTH",
          { length: leaf.length },
        );
      }
      collected.push(Buffer.from(leaf));
      sinceYield++;
      if (sinceYield >= chunkSize) {
        sinceYield = 0;
        options.onProgress?.(collected.length);
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    if (sinceYield > 0) {
      options.onProgress?.(collected.length);
    }

    return new MerkleTree(collected);
  }

  get root(): Buffer {
    return Buffer.from(this.layers[this.layers.length - 1]![0]!);
  }

  get leafCount(): number {
    return this.layers[0]!.length;
  }

  getProof(index: number): Buffer[] {
    const base = this.layers[0]!;
    if (!Number.isInteger(index) || index < 0 || index >= base.length) {
      throw new VeritagError(
        `Leaf index ${index} out of bounds (0..${base.length - 1})`,
        "MERKLE_INDEX_OUT_OF_BOUNDS",
        { index, leafCount: base.length },
      );
    }
    const proof: Buffer[] = [];
    let idx = index;
    for (let level = 0; level < this.layers.length - 1; level++) {
      const layer = this.layers[level]!;
      const siblingIdx =
        idx % 2 === 0 ? (idx + 1 < layer.length ? idx + 1 : idx) : idx - 1;
      proof.push(Buffer.from(layer[siblingIdx]!));
      idx = Math.floor(idx / 2);
    }
    return proof;
  }

  getProofByLeaf(leaf: Uint8Array): Buffer[] {
    if (leaf.length !== 32) {
      throw new VeritagError(
        `Leaf must be 32 bytes (got ${leaf.length})`,
        "MERKLE_INVALID_HASH_LENGTH",
        { length: leaf.length },
      );
    }
    if (!this.leafIndexMap) {
      const map = new Map<string, number>();
      const base = this.layers[0]!;
      for (let i = 0; i < base.length; i++) {
        const key = base[i]!.toString("hex");
        if (!map.has(key)) {
          map.set(key, i);
        }
      }
      this.leafIndexMap = map;
    }
    const idx = this.leafIndexMap.get(Buffer.from(leaf).toString("hex"));
    if (idx === undefined) {
      throw new VeritagError("Leaf not found in MerkleTree", "MERKLE_LEAF_NOT_FOUND");
    }
    return this.getProof(idx);
  }
}
