import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig, type BackendConfig } from "../src/config.js";
import { InMemoryRepository } from "../src/db/repository.js";
import { hasValidFileMagicBytes } from "../src/routes/api.js";
import {
  ContentAddressedMemoryStorage,
  EncryptedObjectStorageAdapter,
} from "../src/services/storage.js";

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from("VP8 ", "ascii"),
]);

function makeConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    ...loadConfig({}),
    jwtSecret: "245-test-jwt-secret-key-32-bytes!!",
    batchEncryptionKey: "245-test-encryption-key-32-bytes!!",
    ...overrides,
  };
}

async function tokenFor(app: ReturnType<typeof createApp>, kp: Keypair): Promise<string> {
  const chRes = await app.request("/v1/auth/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: kp.publicKey() }),
  });
  const challenge = (await chRes.json()) as { nonce: string; message: string };
  const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
  const verRes = await app.request("/v1/auth/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce: challenge.nonce, signature }),
  });
  const { token } = (await verRes.json()) as { token: string };
  return token;
}

async function uploadFile(
  app: ReturnType<typeof createApp>,
  token: string,
  bytes: Buffer,
  mime: string,
): Promise<Response> {
  return app.request("/v1/files", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ contentBase64: bytes.toString("base64"), mime }),
  });
}

describe("File MIME allowlist, magic bytes, and GDPR deletion (#245)", () => {
  it("validates magic bytes for binary MIME types", () => {
    expect(hasValidFileMagicBytes("application/pdf", PDF_BYTES)).toBe(true);
    expect(hasValidFileMagicBytes("image/png", PNG_BYTES)).toBe(true);
    expect(hasValidFileMagicBytes("image/jpeg", JPEG_BYTES)).toBe(true);
    expect(hasValidFileMagicBytes("image/webp", WEBP_BYTES)).toBe(true);
    expect(hasValidFileMagicBytes("text/plain", Buffer.from("hello"))).toBe(true);
    expect(hasValidFileMagicBytes("application/json", Buffer.from('{"ok":true}'))).toBe(true);

    expect(hasValidFileMagicBytes("image/png", Buffer.from("not a png"))).toBe(false);
    expect(hasValidFileMagicBytes("application/pdf", PNG_BYTES)).toBe(false);
    expect(hasValidFileMagicBytes("image/jpeg", Buffer.from([0xff, 0xd8]))).toBe(false);
    expect(
      hasValidFileMagicBytes(
        "image/webp",
        Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE")]),
      ),
    ).toBe(false);
    expect(hasValidFileMagicBytes("text/html", Buffer.from("<html></html>"))).toBe(false);
  });

  it("rejects unsupported MIME types and mismatched magic bytes", async () => {
    const app = createApp({ config: makeConfig(), repo: new InMemoryRepository() });
    const user = Keypair.random();
    const token = await tokenFor(app, user);

    const htmlRes = await uploadFile(app, token, Buffer.from("<script>alert(1)</script>"), "text/html");
    expect(htmlRes.status).toBe(400);
    expect(((await htmlRes.json()) as { error: string }).error).toBe("UnsupportedMediaType");

    const svgRes = await uploadFile(app, token, Buffer.from("<svg></svg>"), "image/svg+xml");
    expect(svgRes.status).toBe(400);
    expect(((await svgRes.json()) as { error: string }).error).toBe("UnsupportedMediaType");

    const fakePngRes = await uploadFile(app, token, Buffer.from("not a png"), "image/png");
    expect(fakePngRes.status).toBe(400);
    expect(((await fakePngRes.json()) as { error: string }).error).toBe("InvalidFileContent");

    const fakePdfRes = await uploadFile(app, token, PNG_BYTES, "application/pdf");
    expect(fakePdfRes.status).toBe(400);
    expect(((await fakePdfRes.json()) as { error: string }).error).toBe("InvalidFileContent");
  });

  it("accepts allowlisted files and serves them back by content hash", async () => {
    const storage = new ContentAddressedMemoryStorage("files-bucket");
    const app = createApp({ config: makeConfig(), repo: new InMemoryRepository(), storage });
    const user = Keypair.random();
    const token = await tokenFor(app, user);

    const uploadRes = await uploadFile(app, token, PNG_BYTES, "IMAGE/PNG");
    expect(uploadRes.status).toBe(201);
    const meta = (await uploadRes.json()) as {
      hash: string;
      mime: string;
      size: number;
      storageKey: string;
      uploader: string;
    };
    expect(meta.mime).toBe("image/png");
    expect(meta.size).toBe(PNG_BYTES.byteLength);
    expect(meta.uploader).toBe(user.publicKey());
    expect(meta.hash).toMatch(/^[0-9a-f]{64}$/);

    const getRes = await app.request(`/v1/files/${meta.hash}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/png");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await getRes.arrayBuffer()).equals(PNG_BYTES)).toBe(true);
  });

  it("restricts deletion to the uploader or an admin", async () => {
    const admin = Keypair.random();
    const owner = Keypair.random();
    const other = Keypair.random();
    const repo = new InMemoryRepository();
    const storage = new ContentAddressedMemoryStorage("files-bucket");
    const app = createApp({
      config: makeConfig({ adminAccounts: [admin.publicKey()] }),
      repo,
      storage,
    });

    const ownerToken = await tokenFor(app, owner);
    const otherToken = await tokenFor(app, other);
    const adminToken = await tokenFor(app, admin);

    const uploadRes = await uploadFile(app, ownerToken, PDF_BYTES, "application/pdf");
    expect(uploadRes.status).toBe(201);
    const { hash, storageKey } = (await uploadRes.json()) as {
      hash: string;
      storageKey: string;
    };

    const unauthenticated = await app.request(`/v1/files/${hash}`, { method: "DELETE" });
    expect(unauthenticated.status).toBe(401);

    const invalidHash = await app.request("/v1/files/not-a-hash", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(invalidHash.status).toBe(400);

    const unknown = await app.request(`/v1/files/${"ab".repeat(32)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(unknown.status).toBe(404);

    const forbidden = await app.request(`/v1/files/${hash}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(forbidden.status).toBe(403);
    expect(await repo.getFileMetadata(hash)).not.toBeNull();

    const deleted = await app.request(`/v1/files/${hash}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deleted: true, hash });
    expect(await repo.getFileMetadata(hash)).toBeNull();
    expect(await storage.get(storageKey)).toBeNull();

    const afterDelete = await app.request(`/v1/files/${hash}`);
    expect(afterDelete.status).toBe(404);

    const adminUpload = await uploadFile(app, ownerToken, PDF_BYTES, "application/pdf");
    expect(adminUpload.status).toBe(201);
    const adminTarget = (await adminUpload.json()) as { hash: string };
    const adminDelete = await app.request(`/v1/files/${adminTarget.hash}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(adminDelete.status).toBe(200);
    expect(await repo.getFileMetadata(adminTarget.hash)).toBeNull();
  });
});

describe("optional object encryption wiring (#245)", () => {
  it("reads ENABLE_OBJECT_ENCRYPTION and OBJECT_ENCRYPTION_KEY from the environment", () => {
    const off = loadConfig({ ENABLE_OBJECT_ENCRYPTION: "false" });
    expect(off.enableObjectEncryption).toBe(false);
    expect(off.objectEncryptionKey).toBeUndefined();

    const on = loadConfig({
      ENABLE_OBJECT_ENCRYPTION: "true",
      OBJECT_ENCRYPTION_KEY: "0".repeat(64),
    });
    expect(on.enableObjectEncryption).toBe(true);
    expect(on.objectEncryptionKey).toBe("0".repeat(64));

    // Off by default even when a key is present, so existing deployments stay plaintext.
    const implicit = loadConfig({ OBJECT_ENCRYPTION_KEY: "0".repeat(64) });
    expect(implicit.enableObjectEncryption).toBe(false);
  });

  it("encrypts at rest and still serves files through the full upload/delete flow", async () => {
    const inner = new ContentAddressedMemoryStorage("enc-bucket");
    const adapter = new EncryptedObjectStorageAdapter(inner, "0".repeat(64));
    const app = createApp({
      config: makeConfig(),
      repo: new InMemoryRepository(),
      storage: adapter,
    });
    const user = Keypair.random();
    const token = await tokenFor(app, user);

    const uploadRes = await uploadFile(app, token, PDF_BYTES, "application/pdf");
    expect(uploadRes.status).toBe(201);
    const { hash, storageKey } = (await uploadRes.json()) as { hash: string; storageKey: string };

    // The inner (physical) store must not contain plaintext.
    const raw = await inner.get(storageKey);
    expect(raw).not.toBeNull();
    expect(Buffer.from(raw!).includes(PDF_BYTES)).toBe(false);

    const getRes = await app.request(`/v1/files/${hash}`);
    expect(getRes.status).toBe(200);
    expect(Buffer.from(await getRes.arrayBuffer()).equals(PDF_BYTES)).toBe(true);

    const delRes = await app.request(`/v1/files/${hash}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(200);
    expect(await inner.get(storageKey)).toBeNull();
  });
});
