import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "@veritag/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContentAddressedMemoryStorage,
  EncryptedObjectStorageAdapter,
  LocalDiskObjectStorage,
  S3CompatibleObjectStorage,
  type ObjectStorageAdapter,
} from "../src/services/storage.js";

class MapObjectStorage implements ObjectStorageAdapter {
  readonly blobs = new Map<string, Uint8Array>();

  async put(content: Uint8Array, _mime: string) {
    const hash = sha256(content).toString("hex");
    const storageKey = `bucket/${hash.slice(0, 2)}/${hash}`;
    this.blobs.set(storageKey, new Uint8Array(content));
    return { hash, storageKey, size: content.byteLength };
  }

  async get(storageKey: string): Promise<Uint8Array | null> {
    return this.blobs.get(storageKey) ?? null;
  }

  async delete(storageKey: string): Promise<void> {
    this.blobs.delete(storageKey);
  }
}

describe("Object storage deletion and AES-256-GCM encryption (#245)", () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "veritag-storage-245-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("deletes blobs from memory and local disk storage", async () => {
    const payload = Buffer.from("delete-me", "utf8");

    const memory = new ContentAddressedMemoryStorage("mem-bucket");
    const memStored = await memory.put(payload, "text/plain");
    expect(await memory.get(memStored.storageKey)).not.toBeNull();
    await memory.delete(memStored.storageKey);
    expect(await memory.get(memStored.storageKey)).toBeNull();
    await expect(memory.delete(memStored.storageKey)).resolves.toBeUndefined();

    const disk = new LocalDiskObjectStorage(makeTempDir(), "disk-bucket");
    const diskStored = await disk.put(payload, "text/plain");
    expect(await disk.get(diskStored.storageKey)).not.toBeNull();
    await disk.delete(diskStored.storageKey);
    expect(await disk.get(diskStored.storageKey)).toBeNull();
    await expect(disk.delete(diskStored.storageKey)).resolves.toBeUndefined();
  });

  it("sends a signed S3 DELETE request and treats 404 as already deleted", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(null, { status: 200 });
    });
    const s3 = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "s3-bucket",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1",
      fetchImpl,
    });

    await s3.delete("s3-bucket/aa/file");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.init?.method).toBe("DELETE");
    const headers = requests[0]?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
    expect(headers["x-amz-content-sha256"]).toBeTruthy();

    const notFoundS3 = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "s3-bucket",
      fetchImpl: async () => new Response(null, { status: 404 }),
    });
    await expect(notFoundS3.delete("s3-bucket/aa/missing")).resolves.toBeUndefined();

    const failingS3 = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "s3-bucket",
      fetchImpl: async () => new Response(null, { status: 500 }),
    });
    await expect(failingS3.delete("s3-bucket/aa/file")).rejects.toThrow("S3 DELETE failed");
  });

  it("deletes local fallback blobs even when the remote DELETE fails", async () => {
    const dir = makeTempDir();
    let failRemote = false;
    const s3 = new S3CompatibleObjectStorage({
      endpoint: "https://s3.example",
      bucket: "s3-bucket",
      enableLocalFallback: true,
      localFallbackDir: dir,
      fetchImpl: async () => new Response(null, { status: failRemote ? 500 : 200 }),
    });

    failRemote = true;
    const stored = await s3.put(Buffer.from("fallback-delete", "utf8"), "text/plain");
    expect(await s3.get(stored.storageKey)).not.toBeNull();
    await expect(s3.delete(stored.storageKey)).resolves.toBeUndefined();
    expect(await s3.get(stored.storageKey)).toBeNull();
  });

  it("encrypts at rest with AES-256-GCM and round-trips plaintext", async () => {
    const inner = new ContentAddressedMemoryStorage("enc-bucket");
    const key = Buffer.alloc(32, 7);
    const adapter = new EncryptedObjectStorageAdapter(inner, key);
    const plaintext = Buffer.from("confidential receipt payload", "utf8");

    const stored = await adapter.put(plaintext, "text/plain");
    expect(stored.hash).toBe(sha256(plaintext).toString("hex"));
    expect(stored.size).toBe(plaintext.byteLength);

    const rawEnvelope = await inner.get(stored.storageKey);
    expect(rawEnvelope).not.toBeNull();
    expect(Buffer.from(rawEnvelope!).subarray(0, 4).toString("ascii")).toBe("VTG1");
    expect(Buffer.from(rawEnvelope!).includes(plaintext)).toBe(false);

    const decrypted = await adapter.get(stored.storageKey);
    expect(Buffer.from(decrypted!).equals(plaintext)).toBe(true);
    expect(await adapter.get("enc-bucket/00/missing")).toBeNull();

    const optionsAdapter = new EncryptedObjectStorageAdapter({ inner, key });
    const optionsStored = await optionsAdapter.put(plaintext, "text/plain");
    expect(
      Buffer.from((await optionsAdapter.get(optionsStored.storageKey))!).equals(plaintext),
    ).toBe(true);

    await adapter.delete(stored.storageKey);
    expect(await inner.get(stored.storageKey)).toBeNull();
  });

  it("rejects decryption with the wrong key or tampered ciphertext", async () => {
    const inner = new MapObjectStorage();
    const adapter = new EncryptedObjectStorageAdapter(inner, "correct-key-material-32-bytes!!");
    const plaintext = Buffer.from("tamper-evident", "utf8");
    const stored = await adapter.put(plaintext, "text/plain");

    const wrongKey = new EncryptedObjectStorageAdapter(inner, "different-key-material-32-byte!");
    await expect(wrongKey.get(stored.storageKey)).rejects.toThrow(
      "EncryptedObjectDecryptionFailed",
    );

    const envelope = inner.blobs.get(stored.storageKey)!;
    const tampered = new Uint8Array(envelope);
    tampered[tampered.length - 1] ^= 0x01;
    inner.blobs.set(stored.storageKey, tampered);
    await expect(adapter.get(stored.storageKey)).rejects.toThrow(
      "EncryptedObjectDecryptionFailed",
    );

    inner.blobs.set(stored.storageKey, new Uint8Array([1, 2, 3, 4]));
    await expect(adapter.get(stored.storageKey)).rejects.toThrow("InvalidEncryptedObject");
  });
});
