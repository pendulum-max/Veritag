import { RegistryError } from "./generated/contract.js";
import { AccountError } from "./generated/passkey_account.js";
import { FactoryError } from "./generated/account_factory.js";

export type VeritagErrorCode =
  | "MERKLE_INVALID_HEX"
  | "MERKLE_INVALID_HASH_LENGTH"
  | "MERKLE_EMPTY_LEAVES"
  | "MERKLE_INDEX_OUT_OF_BOUNDS"
  | "MERKLE_LEAF_NOT_FOUND"
  | "MERKLE_INVALID_PROOF"
  | "MERKLE_INVALID_CHUNK_SIZE"
  | "QR_PAYLOAD_TOO_LARGE"
  | "WEBAUTHN_SCALAR_OUT_OF_RANGE"
  | "WEBAUTHN_INVALID_PUBLIC_KEY"
  | "WEBAUTHN_INVALID_SIGNATURE"
  | "WEBAUTHN_INVALID_AUTH_DATA"
  | "INGESTION_INVALID_JSON"
  | "INGESTION_INVALID_INPUT"
  | "NFC_INVALID_NDEF"
  | "NFC_INVALID_SUN_PARAMS"
  | "NFC_VERIFICATION_FAILED"
  | "CONTRACT_ERROR"
  | "UNKNOWN_CONTRACT_ERROR"
  | "INVALID_GTIN"
  | "INVALID_GS1_SERIAL"
  | "INVALID_BATCH_ID"
  | "EMPTY_BATCH"
  | "INVALID_VERIFY_URI"
  | "MISSING_ACCOUNT_FACTORY"
  | "INVALID_CSV"
  | "INVALID_JSON"
  | "INVALID_QR_OPTIONS"
  | "INVALID_ZPL_OPTIONS";

export type VeritagContractKind = "registry" | "passkey_account" | "account_factory";

export class VeritagError extends Error {
  readonly code: VeritagErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: VeritagErrorCode,
    details?: Record<string, unknown>,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "VeritagError";
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

type ContractErrorTable = Record<number, { message: string }>;

const CONTRACT_ERROR_TABLES: Record<VeritagContractKind, ContractErrorTable> = {
  registry: RegistryError,
  passkey_account: AccountError,
  account_factory: FactoryError,
};

function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (err && typeof err === "object" && "message" in err) {
    return String((err as { message: unknown }).message);
  }
  return String(err);
}

/**
 * Parses a Soroban `Error(Contract, #N)` error into a typed `VeritagError`
 * using the generated `RegistryError`, `AccountError`, or `FactoryError` tables.
 */
export function parseContractError(
  err: unknown,
  contract: VeritagContractKind = "registry",
): VeritagError {
  if (err instanceof VeritagError) {
    return err;
  }

  const rawMessage = extractErrorMessage(err);
  const match = /Error\(\s*Contract\s*,\s*#(\d+)\s*\)/i.exec(rawMessage);
  const numericCode =
    match?.[1] !== undefined
      ? Number.parseInt(match[1], 10)
      : err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "number"
        ? (err as { code: number }).code
        : undefined;

  if (numericCode === undefined || !Number.isInteger(numericCode)) {
    return new VeritagError(
      rawMessage || "Unknown Soroban contract error",
      "UNKNOWN_CONTRACT_ERROR",
      { contract },
      err,
    );
  }

  const table = CONTRACT_ERROR_TABLES[contract];
  const entry = table[numericCode];
  if (!entry) {
    return new VeritagError(
      `Unknown ${contract} contract error #${numericCode}`,
      "UNKNOWN_CONTRACT_ERROR",
      { contract, contractErrorCode: numericCode },
      err,
    );
  }

  return new VeritagError(
    `Contract ${contract} error #${numericCode}: ${entry.message}`,
    "CONTRACT_ERROR",
    {
      contract,
      contractErrorCode: numericCode,
      contractErrorName: entry.message,
    },
    err,
  );
}
