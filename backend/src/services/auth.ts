import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
import { Account, Keypair, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { base64UrlEncode, sha256 } from "@veritag/sdk";

export interface AuthTokenPayload {
  sub: string;
  iat: number;
  exp: number;
}

export interface ChallengeRecord {
  nonce: string;
  account: string;
  challengeHashHex: string;
  message: string;
  expiresAt: number;
}

export interface Sep10ChallengeOptions {
  serverSecret?: string;
  networkPassphrase: string;
  homeDomain: string;
  webAuthDomain?: string;
  timeoutSeconds?: number;
}

export interface Sep10ChallengeResponse {
  transaction: string;
  network_passphrase: string;
}

export interface PasskeyAssertionInput {
  publicKeyHex: string;
  authenticatorDataHex?: string;
  clientDataJsonBase64?: string;
}

const P256_SPKI_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex",
);

const DEFAULT_MAX_CHALLENGES = 10_000;
const DEFAULT_CHALLENGE_PRUNE_INTERVAL_MS = 60_000;

export interface AuthServiceOptions {
  maxChallenges?: number;
  challengePruneIntervalMs?: number;
}

export class AuthService {
  private readonly challenges = new Map<string, ChallengeRecord>();
  private readonly secret: string;
  private readonly maxChallenges: number;
  private readonly challengePruneIntervalMs: number;
  private lastChallengePruneMs = 0;

  constructor(jwtSecret: string, options: AuthServiceOptions = {}) {
    this.secret = jwtSecret;
    this.maxChallenges = Math.max(1, Math.floor(options.maxChallenges ?? DEFAULT_MAX_CHALLENGES));
    this.challengePruneIntervalMs = Math.max(
      0,
      options.challengePruneIntervalMs ?? DEFAULT_CHALLENGE_PRUNE_INTERVAL_MS,
    );
  }

  /**
   * Builds and signs a SEP-10 challenge transaction XDR (sequence 0, manageData auth nonce
   * and web_auth_domain operations) for a Stellar `G...` Ed25519 account.
   */
  createSep10Challenge(account: string, options: Sep10ChallengeOptions): Sep10ChallengeResponse {
    if (!StrKey.isValidEd25519PublicKey(account)) {
      throw new Error("Invalid Stellar Ed25519 account address");
    }

    const serverKeypair =
      options.serverSecret &&
      options.serverSecret !== "SAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4" &&
      StrKey.isValidEd25519SecretSeed(options.serverSecret)
        ? Keypair.fromSecret(options.serverSecret)
        : Keypair.fromRawEd25519Seed(sha256(`veritag-sep10:${this.secret}`));

    const timeoutSeconds = options.timeoutSeconds ?? 300;
    const nowSec = Math.floor(Date.now() / 1000);
    const nonce = randomBytes(48).toString("base64");
    const homeDomain = options.homeDomain.trim() || "veritag.local";
    const webAuthDomain = (options.webAuthDomain ?? homeDomain).trim();

    // Per SEP-10: sequence number is 0 (TransactionBuilder increments "-1" to "0").
    const serverAccount = new Account(serverKeypair.publicKey(), "-1");
    const tx = new TransactionBuilder(serverAccount, {
      fee: "100",
      networkPassphrase: options.networkPassphrase,
      timebounds: {
        minTime: nowSec,
        maxTime: nowSec + timeoutSeconds,
      },
    })
      .addOperation(
        Operation.manageData({
          source: account,
          name: `${homeDomain} auth`,
          value: nonce,
        }),
      )
      .addOperation(
        Operation.manageData({
          source: serverKeypair.publicKey(),
          name: "web_auth_domain",
          value: webAuthDomain,
        }),
      )
      .build();

    tx.sign(serverKeypair);

    return {
      transaction: tx.toXDR(),
      network_passphrase: options.networkPassphrase,
    };
  }

  /**
   * Issues a SEP-10 style challenge message bound to `account` (either a Stellar G... Ed25519
   * public key or a Soroban C... passkey smart contract address) and a short-lived nonce.
   */
  createChallenge(account: string, ttlSeconds = 300): ChallengeRecord {
    if (!StrKey.isValidEd25519PublicKey(account) && !StrKey.isValidContract(account)) {
      throw new Error("Invalid Stellar account or Soroban contract address");
    }
    const nonce = randomBytes(24).toString("hex");
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    const message = `Veritag Authentication\nAccount: ${account}\nNonce: ${nonce}\nExpires: ${expiresAt}`;
    const challengeHashHex = sha256(message).toString("hex");

    const record: ChallengeRecord = {
      nonce,
      account,
      challengeHashHex,
      message,
      expiresAt,
    };
    this.pruneChallenges();
    this.challenges.set(nonce, record);
    return record;
  }

  private pruneChallenges(nowMs = Date.now()): void {
    if (
      this.challenges.size < this.maxChallenges &&
      nowMs - this.lastChallengePruneMs < this.challengePruneIntervalMs
    ) {
      return;
    }
    this.lastChallengePruneMs = nowMs;
    const nowSec = Math.floor(nowMs / 1000);
    for (const [nonce, challenge] of this.challenges) {
      if (challenge.expiresAt < nowSec) {
        this.challenges.delete(nonce);
      }
    }
    while (this.challenges.size >= this.maxChallenges) {
      const oldest = this.challenges.keys().next();
      if (oldest.done) {
        break;
      }
      this.challenges.delete(oldest.value);
    }
  }

  peekChallenge(nonce: string): ChallengeRecord | undefined {
    return this.challenges.get(nonce);
  }

  /**
   * Verifies an Ed25519 signature (for G... accounts) or a P-256 / WebAuthn signature
   * (for C... passkey smart contract accounts), burns the challenge nonce, and returns a JWT.
   */
  verifyChallenge(
    nonce: string,
    signatureInput: string,
    tokenTtlSeconds = 3600,
    passkeyAssertion?: PasskeyAssertionInput,
  ): string {
    const challenge = this.challenges.get(nonce);
    if (!challenge) {
      throw new Error("ChallengeNotFound");
    }
    this.challenges.delete(nonce);

    const now = Math.floor(Date.now() / 1000);
    if (now > challenge.expiresAt) {
      throw new Error("ChallengeExpired");
    }

    const sigBytes = /^[0-9a-fA-F]{128}$/.test(signatureInput)
      ? Buffer.from(signatureInput, "hex")
      : Buffer.from(signatureInput, "base64");

    if (StrKey.isValidEd25519PublicKey(challenge.account)) {
      const kp = Keypair.fromPublicKey(challenge.account);
      const valid = kp.verify(Buffer.from(challenge.message, "utf8"), sigBytes);
      if (!valid) {
        throw new Error("InvalidSignature");
      }
      return this.signToken(challenge.account, tokenTtlSeconds);
    }

    // Soroban C... Passkey Smart Account verification via secp256r1
    if (!passkeyAssertion?.publicKeyHex) {
      throw new Error("MissingPasskeyPublicKey");
    }
    const pubKeyBuf = Buffer.from(passkeyAssertion.publicKeyHex, "hex");
    if (pubKeyBuf.length !== 65 || pubKeyBuf[0] !== 0x04) {
      throw new Error("InvalidPasskeyPublicKey");
    }

    const spkiDer = Buffer.concat([P256_SPKI_PREFIX, pubKeyBuf]);
    const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });

    let signedPayload: Buffer;
    if (passkeyAssertion.authenticatorDataHex && passkeyAssertion.clientDataJsonBase64) {
      const authData = Buffer.from(passkeyAssertion.authenticatorDataHex, "hex");
      const clientDataJson = Buffer.from(passkeyAssertion.clientDataJsonBase64, "base64");
      const expectedChallengeB64 = base64UrlEncode(Buffer.from(challenge.challengeHashHex, "hex"));
      if (!clientDataJson.toString("utf8").includes(`"challenge":"${expectedChallengeB64}"`)) {
        throw new Error("ChallengeMismatch");
      }
      const clientDataHash = sha256(clientDataJson);
      signedPayload = Buffer.concat([authData, clientDataHash]);
    } else {
      signedPayload = Buffer.from(challenge.message, "utf8");
    }

    const validP256 = verify(
      "sha256",
      signedPayload,
      { key: keyObject, dsaEncoding: "ieee-p1363" },
      sigBytes,
    );
    if (!validP256) {
      throw new Error("InvalidSignature");
    }

    return this.signToken(challenge.account, tokenTtlSeconds);
  }

  signToken(account: string, ttlSeconds = 3600): string {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payloadObj: AuthTokenPayload = {
      sub: account,
      iat: now,
      exp: now + ttlSeconds,
    };
    const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
    const signingInput = `${header}.${payload}`;
    const sig = createHmac("sha256", this.secret).update(signingInput).digest("base64url");
    return `${signingInput}.${sig}`;
  }

  verifyToken(token: string): AuthTokenPayload {
    if (typeof token !== "string") {
      throw new Error("MalformedToken");
    }
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new Error("MalformedToken");
    }
    const [headerPart, payloadPart, providedSig] = parts;
    const header = this.decodeJwtSegment(headerPart);
    if (
      !header ||
      typeof header !== "object" ||
      Array.isArray(header) ||
      (header as Record<string, unknown>).alg !== "HS256" ||
      (header as Record<string, unknown>).typ !== "JWT"
    ) {
      throw new Error("MalformedToken");
    }

    const signingInput = `${headerPart}.${payloadPart}`;
    const expectedSig = createHmac("sha256", this.secret).update(signingInput).digest();
    const actualSig = Buffer.from(providedSig, "base64url");

    if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
      throw new Error("InvalidTokenSignature");
    }

    const decoded = this.decodeJwtSegment(payloadPart);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      throw new Error("MalformedToken");
    }
    const payload = decoded as Partial<AuthTokenPayload>;
    if (typeof payload.sub !== "string" || typeof payload.exp !== "number") {
      throw new Error("MalformedToken");
    }
    const now = Math.floor(Date.now() / 1000);
    if (now > payload.exp) {
      throw new Error("TokenExpired");
    }
    return payload as AuthTokenPayload;
  }

  private decodeJwtSegment(segment: string): unknown {
    try {
      const text = Buffer.from(segment, "base64url").toString("utf8");
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("MalformedToken");
    }
  }
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly maxHits: number;
  private readonly windowMs: number;

  constructor(maxHitsPerWindow: number, windowMs = 60_000) {
    this.maxHits = maxHitsPerWindow;
    this.windowMs = windowMs;
  }

  check(key: string, nowMs = Date.now()): RateLimitDecision {
    const cutoff = nowMs - this.windowMs;
    const existing = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (existing.length >= this.maxHits) {
      this.hits.set(key, existing);
      const oldest = existing[0] ?? nowMs;
      return {
        allowed: false,
        limit: this.maxHits,
        remaining: 0,
        resetAtSec: Math.ceil((oldest + this.windowMs) / 1000),
      };
    }
    existing.push(nowMs);
    this.hits.set(key, existing);
    const oldest = existing[0] ?? nowMs;
    return {
      allowed: true,
      limit: this.maxHits,
      remaining: Math.max(0, this.maxHits - existing.length),
      resetAtSec: Math.ceil((oldest + this.windowMs) / 1000),
    };
  }

  allow(key: string, nowMs = Date.now()): boolean {
    return this.check(key, nowMs).allowed;
  }
}
