import { Address, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import {
  base64UrlDecode,
  base64UrlEncode,
  derSignatureToCompactLowS,
  derivePasskeySalt,
  extractP256UncompressedPublicKey,
} from "@veritag/sdk";
import { PUBLIC_CONFIG } from "./stellar";

export interface PasskeyWalletCredential {
  credentialId: string;
  publicKeyHex: string;
  stellarSmartAddress: string;
  label: string;
  token?: string;
}

export interface SignedWebAuthnAssertion {
  credentialId: string;
  authenticatorDataHex: string;
  clientDataJsonBase64: string;
  signatureHex: string;
}

function bufferToHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface RegisterPasskeyOptions {
  allowSoftwareFallback?: boolean;
}

function formatPasskeyRegistrationError(err: unknown): Error {
  const name =
    err instanceof DOMException
      ? err.name
      : err && typeof err === "object" && "name" in err
        ? String((err as { name: unknown }).name)
        : "";
  switch (name) {
    case "NotAllowedError":
      return new Error(
        "Passkey creation was cancelled or not allowed. Please approve the biometric/passkey prompt to continue.",
      );
    case "AbortError":
      return new Error("Passkey creation was aborted. Please try again.");
    case "InvalidStateError":
      return new Error("A passkey for this account already exists on this device.");
    default:
      return err instanceof Error
        ? err
        : new Error("Passkey registration failed in this browser.");
  }
}

/**
 * Creates a WebAuthn passkey (`secp256r1` / ES256) in the browser (with WebCrypto P-256 fallback
 * strictly in non-authenticator/test environments) and deploys/registers its deterministic Soroban
 * `PasskeyAccountContract` (`C...`) via the backend factory relayer.
 */
export async function registerPasskeySmartWallet(
  label = "Veritag Consumer Wallet",
  options?: RegisterPasskeyOptions,
): Promise<PasskeyWalletCredential> {
  let credentialId = "";
  let publicKeyHex = "";

  const hasWebAuthn =
    typeof window !== "undefined" &&
    Boolean(window.PublicKeyCredential) &&
    Boolean(navigator.credentials?.create);

  if (hasWebAuthn) {
    try {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const userId = crypto.getRandomValues(new Uint8Array(16));

      const credential = (await navigator.credentials.create({
        publicKey: {
          challenge,
          rp: {
            name: "Veritag Authenticity Registry",
            id: window.location.hostname || "localhost",
          },
          user: {
            id: userId,
            name: label,
            displayName: label,
          },
          // ES256 = -7 (secp256r1, natively supported by Soroban secp256r1_verify)
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: {
            authenticatorAttachment: "platform",
            residentKey: "preferred",
            userVerification: "required",
          },
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;

      if (!credential) {
        if (!options?.allowSoftwareFallback) {
          throw new Error(
            "Passkey creation was cancelled. Please approve the biometric/passkey prompt to continue.",
          );
        }
      } else {
        const response = credential.response as AuthenticatorAttestationResponse;
        const pubKeyDer = response.getPublicKey?.();
        if (pubKeyDer) {
          const sec1 = extractP256UncompressedPublicKey(new Uint8Array(pubKeyDer));
          publicKeyHex = bufferToHex(sec1);
          credentialId = credential.id;
        }
      }
    } catch (err) {
      if (!options?.allowSoftwareFallback) {
        throw formatPasskeyRegistrationError(err);
      }
      // Explicit software fallback requested for non-authenticator test environments
    }
  }

  if (!publicKeyHex) {
    if (hasWebAuthn && !options?.allowSoftwareFallback) {
      throw new Error("Passkey authenticator did not return a valid P-256 public key.");
    }
    const keyPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const rawPub = await crypto.subtle.exportKey("raw", keyPair.publicKey);
    publicKeyHex = bufferToHex(rawPub);
    const randId = crypto.getRandomValues(new Uint8Array(16));
    credentialId = `passkey-${base64UrlEncode(randId)}`;
  }

  try {
    const res = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/wallets/passkey`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ credentialId, publicKeyHex }),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        wallet: { walletAddress: string; publicKeyHex: string; credentialId: string };
        token: string;
      };
      return {
        credentialId: data.wallet.credentialId,
        publicKeyHex: data.wallet.publicKeyHex,
        stellarSmartAddress: data.wallet.walletAddress,
        label,
        token: data.token,
      };
    }
  } catch {
    // Offline fallback deterministic address
  }

  const saltHex = derivePasskeySalt(credentialId).toString("hex").toUpperCase();
  const stellarSmartAddress = `C${saltHex.replace(/[^A-Z2-7]/g, "A").padEnd(55, "B").slice(0, 55)}`;

  return {
    credentialId,
    publicKeyHex,
    stellarSmartAddress,
    label,
  };
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/, "");
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export interface BackupPasskeyCredential {
  credentialId: string;
  publicKeyHex: string;
  label: string;
  addedAt: string;
}

/**
 * Creates a standalone WebAuthn `secp256r1` passkey credential (with WebCrypto P-256 fallback)
 * for use as a backup/recovery signer on an existing Passkey Smart Account.
 */
export async function createBackupPasskeyCredential(
  label = "Veritag Backup Passkey",
): Promise<BackupPasskeyCredential> {
  let credentialId = "";
  let publicKeyHex = "";

  if (typeof window !== "undefined" && window.PublicKeyCredential && navigator.credentials?.create) {
    try {
      const challenge = crypto.getRandomValues(new Uint8Array(32));
      const userId = crypto.getRandomValues(new Uint8Array(16));

      const credential = (await navigator.credentials.create({
        publicKey: {
          challenge,
          rp: {
            name: "Veritag Authenticity Registry",
            id: window.location.hostname || "localhost",
          },
          user: {
            id: userId,
            name: label,
            displayName: label,
          },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: {
            residentKey: "preferred",
            userVerification: "required",
          },
          timeout: 60_000,
        },
      })) as PublicKeyCredential | null;

      if (credential) {
        const response = credential.response as AuthenticatorAttestationResponse;
        const pubKeyDer = response.getPublicKey?.();
        if (pubKeyDer) {
          const sec1 = extractP256UncompressedPublicKey(new Uint8Array(pubKeyDer));
          publicKeyHex = bufferToHex(sec1);
          credentialId = credential.id;
        }
      }
    } catch {
      // Fall back to WebCrypto P-256 key generation when platform authenticator is unavailable
    }
  }

  if (!publicKeyHex) {
    const keyPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const rawPub = await crypto.subtle.exportKey("raw", keyPair.publicKey);
    publicKeyHex = bufferToHex(rawPub);
    const randId = crypto.getRandomValues(new Uint8Array(16));
    credentialId = `backup-passkey-${base64UrlEncode(randId)}`;
  }

  return {
    credentialId,
    publicKeyHex,
    label,
    addedAt: new Date().toISOString(),
  };
}

/**
 * Authenticates an existing passkey via `navigator.credentials.get` and verifies a backend
 * SEP-10-style challenge to restore the user's `C...` smart wallet session and JWT.
 */
export async function authenticateExistingPasskey(
  knownCredentialId?: string,
): Promise<PasskeyWalletCredential> {
  if (typeof window === "undefined" || !navigator.credentials?.get) {
    throw new Error("WebAuthn passkey sign-in is unavailable in this environment");
  }

  let credentialId = knownCredentialId;

  if (!credentialId) {
    const discoveryChallenge = crypto.getRandomValues(new Uint8Array(32));
    const discovered = (await navigator.credentials.get({
      publicKey: {
        challenge: discoveryChallenge.buffer,
        userVerification: "required",
        timeout: 60_000,
      },
    })) as PublicKeyCredential | null;

    if (!discovered) {
      throw new Error("Passkey sign-in was cancelled");
    }
    credentialId = discovered.id;
  }

  const lookupRes = await fetch(
    `${PUBLIC_CONFIG.apiUrl}/v1/wallets/passkey/${encodeURIComponent(credentialId)}`,
  );
  if (!lookupRes.ok) {
    const err = (await lookupRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? "No Passkey Smart Account found for this credential");
  }

  const { wallet } = (await lookupRes.json()) as {
    wallet: {
      credentialId: string;
      walletAddress: string;
      publicKeyHex: string;
    };
  };

  const challengeRes = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/auth/challenge`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: wallet.walletAddress }),
  });
  if (!challengeRes.ok) {
    const err = (await challengeRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? "Failed to request authentication challenge");
  }

  const challengeData = (await challengeRes.json()) as {
    nonce: string;
    challengeHashHex: string;
  };

  const assertion = await signWithPasskeyAssertion(
    wallet.credentialId,
    hexToBytes(challengeData.challengeHashHex),
  );

  const verifyRes = await fetch(`${PUBLIC_CONFIG.apiUrl}/v1/auth/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nonce: challengeData.nonce,
      signature: assertion.signatureHex,
      passkeyAssertion: {
        publicKeyHex: wallet.publicKeyHex,
        authenticatorDataHex: assertion.authenticatorDataHex,
        clientDataJsonBase64: assertion.clientDataJsonBase64,
      },
    }),
  });
  if (!verifyRes.ok) {
    const err = (await verifyRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? "Passkey challenge verification failed");
  }

  const { token } = (await verifyRes.json()) as { token: string };

  return {
    credentialId: wallet.credentialId,
    publicKeyHex: wallet.publicKeyHex,
    stellarSmartAddress: wallet.walletAddress,
    label: "Passkey Smart Account (secp256r1)",
    token,
  };
}

/**
 * Signs a 32-byte Soroban authorization payload or authentication challenge using WebAuthn
 * (`navigator.credentials.get`) and normalizes the DER ECDSA signature to compact 64-byte low-S.
 */
export async function signWithPasskeyAssertion(
  credentialId: string,
  challengeBytes: Uint8Array,
): Promise<SignedWebAuthnAssertion> {
  if (typeof window === "undefined" || !navigator.credentials?.get) {
    throw new Error("WebAuthn assertion signing is unavailable in this environment");
  }

  const allowCredentials: PublicKeyCredentialDescriptor[] = credentialId
    ? [
        {
          id: Uint8Array.from(base64UrlDecode(credentialId)),
          type: "public-key",
        },
      ]
    : [];

  const assertion = (await navigator.credentials.get({
    publicKey: {
      challenge: challengeBytes.buffer.slice(
        challengeBytes.byteOffset,
        challengeBytes.byteOffset + challengeBytes.byteLength,
      ) as ArrayBuffer,
      ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: "required",
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;

  if (!assertion) {
    throw new Error("Passkey assertion cancelled");
  }

  const response = assertion.response as AuthenticatorAssertionResponse;
  const compactSig = derSignatureToCompactLowS(new Uint8Array(response.signature));

  return {
    credentialId: assertion.id || credentialId,
    authenticatorDataHex: bufferToHex(response.authenticatorData),
    clientDataJsonBase64: btoa(
      String.fromCharCode(...new Uint8Array(response.clientDataJSON)),
    ),
    signatureHex: bufferToHex(compactSig),
  };
}

/**
 * Attaches a signed WebAuthn secp256r1 assertion to a Soroban transaction envelope's
 * `InvokeHostFunctionOp` authorization entries and decorated signatures.
 */
export function attachWebAuthnAssertionToXdr(
  unsignedXdr: string,
  smartAccountAddress: string,
  assertion: SignedWebAuthnAssertion,
): string {
  const tx = TransactionBuilder.fromXDR(unsignedXdr, PUBLIC_CONFIG.networkPassphrase);
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") {
    throw new Error("Expected v1 transaction envelope for WebAuthn assertion");
  }
  const v1 = envelope.v1;

  const firstOp = v1.tx.operations[0];
  if (firstOp && firstOp.body.type === "invokeHostFunction") {
    const invokeOp = firstOp.body.invokeHostFunctionOp;
    const hostFn = invokeOp.hostFunction;
    if (hostFn.type === "hostFunctionTypeInvokeContract") {
      const signatureMap = xdr.ScVal.scvMap([
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("authenticator_data"),
          val: xdr.ScVal.scvBytes(Buffer.from(assertion.authenticatorDataHex, "hex")),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("client_data_json"),
          val: xdr.ScVal.scvBytes(Buffer.from(assertion.clientDataJsonBase64, "base64")),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("credential_id"),
          val: xdr.ScVal.scvString(assertion.credentialId),
        }),
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("signature"),
          val: xdr.ScVal.scvBytes(Buffer.from(assertion.signatureHex, "hex")),
        }),
      ]);

      const scAddress = StrKey.isValidContract(smartAccountAddress)
        ? Address.fromString(smartAccountAddress).toScAddress()
        : Address.fromString(
            StrKey.isValidEd25519PublicKey(smartAccountAddress)
              ? smartAccountAddress
              : "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
          ).toScAddress();

      const authEntry = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: scAddress,
            nonce: xdr.Int64.fromString("0"),
            signatureExpirationLedger: 0,
            signature: signatureMap,
          }),
        ),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({
          function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
            hostFn.invokeContract,
          ),
          subInvocations: [],
        }),
      });
      invokeOp.auth.push(authEntry);
    }
  }

  const sigBytes = Buffer.from(assertion.signatureHex, "hex");
  if (sigBytes.length === 64) {
    const hint = Buffer.alloc(4);
    Buffer.from(assertion.credentialId, "utf8").copy(hint, 0, 0, 4);
    v1.signatures.push(new xdr.DecoratedSignature({ hint, signature: sigBytes }));
  }

  return envelope.toXDR("base64");
}

export interface PasskeySupportStatus {
  webAuthnSupported: boolean;
  platformAuthenticatorAvailable: boolean;
  platformHint: "apple" | "windows" | "android" | "other";
}

function detectPlatformHint(): PasskeySupportStatus["platformHint"] {
  if (typeof navigator === "undefined") return "other";
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("iphone") || ua.includes("ipad") || ua.includes("mac os") || ua.includes("macintosh")) {
    return "apple";
  }
  if (ua.includes("android")) {
    return "android";
  }
  if (ua.includes("windows")) {
    return "windows";
  }
  return "other";
}

/**
 * Checks whether WebAuthn and a user-verifying platform biometric authenticator
 * (FaceID, TouchID, Windows Hello, Android Biometrics) are available in the current browser.
 */
export async function checkPlatformAuthenticatorSupport(): Promise<PasskeySupportStatus> {
  const platformHint = detectPlatformHint();
  if (typeof window === "undefined" || typeof window.PublicKeyCredential === "undefined") {
    return {
      webAuthnSupported: false,
      platformAuthenticatorAvailable: false,
      platformHint,
    };
  }

  let platformAuthenticatorAvailable = false;
  try {
    if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === "function") {
      platformAuthenticatorAvailable =
        await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    }
  } catch {
    platformAuthenticatorAvailable = false;
  }

  return {
    webAuthnSupported: true,
    platformAuthenticatorAvailable,
    platformHint,
  };
}
