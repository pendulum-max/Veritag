import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import {
  AccountFactoryContract,
  MerkleTree,
  PasskeyAccountContract,
  RegistryContract,
  VeritagError,
  computeLeaf,
  computeUnitId,
  derSignatureToCompactLowS,
  encodeQrMatrix,
  extractContractErrorCode,
  extractP256UncompressedPublicKey,
  hashPair,
  hexToBytes32,
  parseAuthenticatorDataFlags,
  parseBatchIngestion,
  parseContractError,
} from "../src/index.js";

function captureError(fn: () => unknown): VeritagError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(VeritagError);
    return err as VeritagError;
  }
  throw new Error("Expected function to throw");
}

describe("VeritagError", () => {
  it("carries a typed code, details, and an optional cause", () => {
    const cause = new Error("underlying failure");
    const err = new VeritagError("invalid hex", "MERKLE_INVALID_HEX", { length: 3 }, cause);

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(VeritagError);
    expect(err.name).toBe("VeritagError");
    expect(err.code).toBe("MERKLE_INVALID_HEX");
    expect(err.details).toEqual({ length: 3 });
    expect(err.cause).toBe(cause);

    const withoutCause = new VeritagError("too large", "QR_PAYLOAD_TOO_LARGE");
    expect(withoutCause.cause).toBeUndefined();
  });
});

describe("parseContractError", () => {
  const registryErrors = RegistryContract.RegistryError as Record<number, { message: string }>;

  it("maps every registry contract error (#1..#26) to a typed VeritagError", () => {
    for (let code = 1; code <= 26; code++) {
      const err = parseContractError(`HostError: Error(Contract, #${code})`);

      expect(err).toBeInstanceOf(VeritagError);
      expect(err.code).toBe(`CONTRACT_REGISTRY_${code}`);
      expect(err.details).toMatchObject({ contract: "registry", code });
      expect(err.message).toContain(registryErrors[code]!.message);
      expect(err.cause).toBe(`HostError: Error(Contract, #${code})`);
    }
  });

  it("maps passkey account and account factory errors with contract aliases", () => {
    const accountErrors = PasskeyAccountContract.AccountError as Record<number, { message: string }>;
    const factoryErrors = AccountFactoryContract.FactoryError as Record<number, { message: string }>;

    const accountErr = parseContractError(new Error("Error(Contract, #4)"), "passkey-account");
    expect(accountErr.code).toBe("CONTRACT_PASSKEY_ACCOUNT_4");
    expect(accountErr.message).toContain(accountErrors[4]!.message);

    const factoryErr = parseContractError({ code: 2 }, "factory");
    expect(factoryErr.code).toBe("CONTRACT_ACCOUNT_FACTORY_2");
    expect(factoryErr.message).toContain(factoryErrors[2]!.message);
  });

  it("extracts contract error numbers from strings, errors, objects, and causes", () => {
    expect(extractContractErrorCode("Error(Contract, #9)")).toBe(9);
    expect(extractContractErrorCode(new Error("HostError: Error(Contract, #18)"))).toBe(18);
    expect(extractContractErrorCode({ code: 22 })).toBe(22);
    expect(extractContractErrorCode({ code: "7" })).toBe(7);
    expect(
      extractContractErrorCode(new Error("outer", { cause: new Error("Error(Contract, #13)") })),
    ).toBe(13);
    expect(extractContractErrorCode("not a contract error")).toBeUndefined();
  });

  it("returns a CONTRACT_ERROR fallback for unknown or unparseable errors", () => {
    const unknownCode = parseContractError("Error(Contract, #99)");
    expect(unknownCode.code).toBe("CONTRACT_ERROR");
    expect(unknownCode.message).toContain("#99");
    expect(unknownCode.details).toMatchObject({ contract: "registry", code: 99 });

    const original = new Error("network unavailable");
    const unparseable = parseContractError(original);
    expect(unparseable.code).toBe("CONTRACT_ERROR");
    expect(unparseable.cause).toBe(original);
  });

  it("is idempotent when given an already parsed contract error", () => {
    const parsed = parseContractError("Error(Contract, #9)");
    expect(parseContractError(parsed)).toBe(parsed);
  });
});

describe("SDK modules throw VeritagError", () => {
  it("Merkle helpers reject malformed inputs with typed codes", () => {
    expect(captureError(() => hexToBytes32("0x12")).code).toBe("MERKLE_INVALID_HEX");
    expect(captureError(() => computeLeaf(Buffer.alloc(31), Buffer.alloc(32))).code).toBe(
      "MERKLE_INVALID_HASH_LENGTH",
    );
    expect(captureError(() => computeUnitId("GABC", Buffer.alloc(31), Buffer.alloc(32))).code).toBe(
      "MERKLE_INVALID_HASH_LENGTH",
    );
    expect(captureError(() => hashPair(Buffer.alloc(1), Buffer.alloc(32))).code).toBe(
      "MERKLE_INVALID_HASH_LENGTH",
    );
    expect(captureError(() => new MerkleTree([])).code).toBe("MERKLE_EMPTY_LEAVES");
    expect(captureError(() => new MerkleTree([Buffer.alloc(31)])).code).toBe(
      "MERKLE_INVALID_LEAF_LENGTH",
    );

    const tree = new MerkleTree([Buffer.alloc(32, 1)]);
    expect(captureError(() => tree.getProof(3)).code).toBe("MERKLE_PROOF_INDEX_OUT_OF_BOUNDS");
  });

  it("QR generation rejects payloads beyond the supported capacity", () => {
    expect(captureError(() => encodeQrMatrix("x".repeat(459))).code).toBe("QR_PAYLOAD_TOO_LARGE");
  });

  it("WebAuthn helpers reject malformed keys, signatures, and authenticator data", () => {
    expect(captureError(() => extractP256UncompressedPublicKey(Buffer.alloc(3))).code).toBe(
      "WEBAUTHN_INVALID_PUBLIC_KEY",
    );
    expect(
      captureError(() => derSignatureToCompactLowS(Buffer.from([0x01, 2, 3, 4, 5, 6, 7, 8]))).code,
    ).toBe("WEBAUTHN_INVALID_SIGNATURE");
    expect(
      captureError(() => derSignatureToCompactLowS(Buffer.from([0x30, 6, 0x02, 1, 0, 0x02, 1, 0])))
        .code,
    ).toBe("WEBAUTHN_INVALID_SCALAR");
    expect(captureError(() => parseAuthenticatorDataFlags(Buffer.alloc(36))).code).toBe(
      "WEBAUTHN_INVALID_AUTHENTICATOR_DATA",
    );
  });

  it("batch ingestion rejects malformed JSON payloads", () => {
    const invalidJson = captureError(() => parseBatchIngestion("[{"));
    expect(invalidJson.code).toBe("INGESTION_INVALID_JSON");
    expect(invalidJson.cause).toBeInstanceOf(SyntaxError);

    expect(captureError(() => parseBatchIngestion('{"units": 5}')).code).toBe(
      "INGESTION_INVALID_SHAPE",
    );
    expect(captureError(() => parseBatchIngestion("[1]")).code).toBe("INGESTION_INVALID_ENTRY");

    expect(parseBatchIngestion('[{"serial":" S1 ","secret":"sec"}]')).toEqual([
      { serial: "S1", secret: "sec", metadata: undefined },
    ]);
  });
});
