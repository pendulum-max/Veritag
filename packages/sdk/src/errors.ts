import { AccountError } from "./generated/passkey_account.js";
import { FactoryError } from "./generated/account_factory.js";
import { RegistryError } from "./generated/contract.js";

export class VeritagError extends Error {
  readonly code: VeritagErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    message: string,
    code: VeritagErrorCode,
    details?: Record<string, unknown>,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "VeritagError";
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Error code families exposed by the SDK.
 *
 * Contract codes are derived from the generated bindings, for example
 * `CONTRACT_REGISTRY_9` for `RegistryError.InvalidProof`.
 */
export type VeritagErrorCode =
  // Merkle
  | "MERKLE_INVALID_HEX"
  | "MERKLE_INVALID_HASH_LENGTH"
  | "MERKLE_EMPTY_LEAVES"
  | "MERKLE_INVALID_LEAF_LENGTH"
  | "MERKLE_PROOF_INDEX_OUT_OF_BOUNDS"
  // QR
  | "QR_PAYLOAD_TOO_LARGE"
  // WebAuthn
  | "WEBAUTHN_INVALID_SCALAR"
  | "WEBAUTHN_INVALID_PUBLIC_KEY"
  | "WEBAUTHN_INVALID_SIGNATURE"
  | "WEBAUTHN_INVALID_AUTHENTICATOR_DATA"
  // Ingestion
  | "INGESTION_INVALID_JSON"
  | "INGESTION_INVALID_SHAPE"
  | "INGESTION_INVALID_ENTRY"
  // Contract
  | "CONTRACT_ERROR"
  | ContractErrorCode;

export const CONTRACT_ERRORS = {
  registry: RegistryError,
  passkey_account: AccountError,
  account_factory: FactoryError,
} as const;

export type ContractName = keyof typeof CONTRACT_ERRORS;

type ContractErrorNumber<C extends ContractName> = Extract<
  keyof (typeof CONTRACT_ERRORS)[C],
  number
>;

export type ContractErrorCode = {
  [C in ContractName]: `CONTRACT_${Uppercase<C>}_${ContractErrorNumber<C>}`;
}[ContractName];

const CONTRACT_LABELS: Record<ContractName, string> = {
  registry: "Registry",
  passkey_account: "Passkey account",
  account_factory: "Account factory",
};

const CONTRACT_ALIASES: Record<string, ContractName> = {
  registry: "registry",
  veritag_registry: "registry",
  passkey_account: "passkey_account",
  passkey: "passkey_account",
  account: "passkey_account",
  account_factory: "account_factory",
  factory: "account_factory",
};

const SOROBAN_CONTRACT_ERROR = /Error\s*\(\s*Contract\s*,\s*#(\d+)\s*\)/i;
const CONTRACT_ERROR_HASH = /(?:contract|error)[^#\d]*#(\d+)/i;
const CONTRACT_ERROR_NUMBER = /contract(?:\s+error)?[^0-9]*(\d+)/i;

function normalizeContractName(contract?: string): ContractName {
  if (!contract) return "registry";
  const key = contract.trim().toLowerCase().replace(/[-\s]+/g, "_");
  return CONTRACT_ALIASES[key] ?? (key in CONTRACT_ERRORS ? (key as ContractName) : "registry");
}

function matchContractErrorCode(value: string): number | undefined {
  const match =
    SOROBAN_CONTRACT_ERROR.exec(value) ??
    CONTRACT_ERROR_HASH.exec(value) ??
    CONTRACT_ERROR_NUMBER.exec(value);
  if (!match?.[1]) return undefined;
  const code = Number.parseInt(match[1], 10);
  return Number.isInteger(code) && code > 0 ? code : undefined;
}

/**
 * Extracts the contract error number from a Soroban `Error(Contract, #N)`
 * message, an error-like object, or a plain number.
 */
export function extractContractErrorCode(err: unknown): number | undefined {
  if (typeof err === "number") {
    return Number.isInteger(err) && err > 0 ? err : undefined;
  }
  if (typeof err === "string") {
    return matchContractErrorCode(err);
  }
  if (err instanceof Error) {
    const fromMessage = matchContractErrorCode(err.message);
    if (fromMessage !== undefined) return fromMessage;
    return extractContractErrorCode(err.cause);
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (typeof record.code === "number" && Number.isInteger(record.code) && record.code > 0) {
      return record.code;
    }
    if (typeof record.code === "string" && /^\d+$/.test(record.code)) {
      return Number.parseInt(record.code, 10);
    }
    if ("cause" in record) {
      const fromCause = extractContractErrorCode(record.cause);
      if (fromCause !== undefined) return fromCause;
    }
    if (typeof record.message === "string") {
      return matchContractErrorCode(record.message);
    }
  }
  return undefined;
}

/**
 * Translates a Soroban contract error into a typed {@link VeritagError}.
 *
 * `contract` selects which generated error table is used and defaults to the
 * registry contract. Unknown or unparseable inputs produce a `CONTRACT_ERROR`
 * instance that keeps the original error as `cause`.
 */
export function parseContractError(
  err: unknown,
  contract: ContractName | string = "registry",
): VeritagError {
  if (
    err instanceof VeritagError &&
    err.code.startsWith("CONTRACT_") &&
    typeof err.details?.code === "number"
  ) {
    return err;
  }

  const contractName = normalizeContractName(contract);
  const label = CONTRACT_LABELS[contractName];
  const code = extractContractErrorCode(err);
  if (code === undefined) {
    return new VeritagError(
      `Unable to parse ${label} contract error`,
      "CONTRACT_ERROR",
      { contract: contractName },
      err,
    );
  }

  const entry = (
    CONTRACT_ERRORS[contractName] as Record<number, { message: string } | undefined>
  )[code];
  if (!entry) {
    return new VeritagError(
      `${label} contract error #${code}: unknown error code`,
      "CONTRACT_ERROR",
      { contract: contractName, code },
      err,
    );
  }

  return new VeritagError(
    `${label} contract error #${code}: ${entry.message}`,
    `CONTRACT_${contractName.toUpperCase()}_${code}` as ContractErrorCode,
    { contract: contractName, code, name: entry.message },
    err,
  );
}
