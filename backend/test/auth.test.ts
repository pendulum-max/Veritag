import { generateKeyPairSync, sign } from "node:crypto";
import {
  Keypair,
  Networks,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  base64UrlEncode,
  extractP256UncompressedPublicKey,
  sha256,
} from "@veritag/sdk";
import { describe, expect, it } from "vitest";
import {
  AuthService,
  SlidingWindowRateLimiter,
} from "../src/services/auth.js";

const CONTRACT_ACCOUNT = "CDIHHVXIPD4GGRJ24375YZ5T6LIIH4USUWA2WZ5VJAJ4KNL7LFMW63C4";

function p256Keys() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const uncompressed = extractP256UncompressedPublicKey(spkiDer);
  return { privateKey, publicKeyHex: uncompressed.toString("hex") };
}

function signP256(privateKey: ReturnType<typeof p256Keys>["privateKey"], payload: Buffer): string {
  return sign("sha256", payload, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("hex");
}

describe("AuthService SEP-10 challenges", () => {
  const auth = new AuthService("sep10-test-secret");
  const account = Keypair.random().publicKey();

  it("builds a sequence-0 challenge transaction signed by the server key", () => {
    const response = auth.createSep10Challenge(account, {
      networkPassphrase: Networks.TESTNET,
      homeDomain: "veritag.example",
      webAuthDomain: "auth.veritag.example",
      timeoutSeconds: 120,
    });

    expect(response.network_passphrase).toBe(Networks.TESTNET);
    const tx = TransactionBuilder.fromXDR(response.transaction, Networks.TESTNET) as Transaction;
    expect(tx.sequence).toBe("0");
    expect(tx.operations).toHaveLength(2);

    const authOp = tx.operations[0]!;
    expect(authOp.type).toBe("manageData");
    expect(authOp.source).toBe(account);
    if (authOp.type === "manageData") {
      expect(authOp.name).toBe("veritag.example auth");
      expect(authOp.value?.length).toBeGreaterThan(0);
    }

    const domainOp = tx.operations[1]!;
    expect(domainOp.type).toBe("manageData");
    expect(domainOp.source).toBe(tx.source);
    if (domainOp.type === "manageData") {
      expect(domainOp.name).toBe("web_auth_domain");
      expect(Buffer.from(domainOp.value!).toString()).toBe("auth.veritag.example");
    }

    const timeBounds = tx.timeBounds!;
    expect(Number(timeBounds.maxTime) - Number(timeBounds.minTime)).toBe(120);
    expect(tx.signatures).toHaveLength(1);
  });

  it("derives a deterministic server key from the JWT secret and honors an explicit server secret", () => {
    const first = auth.createSep10Challenge(account, {
      networkPassphrase: Networks.TESTNET,
      homeDomain: "veritag.example",
    });
    const second = auth.createSep10Challenge(account, {
      networkPassphrase: Networks.TESTNET,
      homeDomain: "veritag.example",
    });
    const firstTx = TransactionBuilder.fromXDR(first.transaction, Networks.TESTNET) as Transaction;
    const secondTx = TransactionBuilder.fromXDR(second.transaction, Networks.TESTNET) as Transaction;
    expect(firstTx.source).toBe(secondTx.source);

    const explicit = Keypair.random();
    const explicitChallenge = auth.createSep10Challenge(account, {
      serverSecret: explicit.secret(),
      networkPassphrase: Networks.TESTNET,
      homeDomain: "veritag.example",
    });
    const explicitTx = TransactionBuilder.fromXDR(
      explicitChallenge.transaction,
      Networks.TESTNET,
    ) as Transaction;
    expect(explicitTx.source).toBe(explicit.publicKey());
  });

  it("falls back to veritag.local for an empty home domain and rejects invalid accounts", () => {
    const response = auth.createSep10Challenge(account, {
      networkPassphrase: Networks.TESTNET,
      homeDomain: "   ",
    });
    const tx = TransactionBuilder.fromXDR(response.transaction, Networks.TESTNET) as Transaction;
    const authOp = tx.operations[0]!;
    if (authOp.type === "manageData") {
      expect(authOp.name).toBe("veritag.local auth");
    }

    expect(() =>
      auth.createSep10Challenge("not-an-account", {
        networkPassphrase: Networks.TESTNET,
        homeDomain: "veritag.example",
      }),
    ).toThrow("Invalid Stellar Ed25519 account address");
  });
});

describe("AuthService challenge/verify flow", () => {
  it("creates, peeks, and burns an Ed25519 challenge while issuing a JWT", () => {
    const auth = new AuthService("flow-secret");
    const kp = Keypair.random();

    expect(() => auth.createChallenge("bogus")).toThrow(
      "Invalid Stellar account or Soroban contract address",
    );

    const challenge = auth.createChallenge(kp.publicKey(), 300);
    expect(challenge.nonce).toMatch(/^[0-9a-f]{48}$/);
    expect(challenge.message).toContain(kp.publicKey());
    expect(challenge.challengeHashHex).toBe(sha256(challenge.message).toString("hex"));
    expect(challenge.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(auth.peekChallenge(challenge.nonce)).toEqual(challenge);
    expect(auth.peekChallenge("missing")).toBeUndefined();

    const signature = Buffer.from(kp.sign(Buffer.from(challenge.message, "utf8"))).toString("hex");
    const token = auth.verifyChallenge(challenge.nonce, signature, 600);
    const payload = auth.verifyToken(token);
    expect(payload.sub).toBe(kp.publicKey());
    expect(payload.exp - payload.iat).toBe(600);

    expect(auth.peekChallenge(challenge.nonce)).toBeUndefined();
    expect(() => auth.verifyChallenge(challenge.nonce, signature)).toThrow("ChallengeNotFound");
  });

  it("rejects expired challenges and invalid Ed25519 signatures", () => {
    const auth = new AuthService("flow-secret");
    const kp = Keypair.random();

    const expired = auth.createChallenge(kp.publicKey(), -1);
    const expiredSig = Buffer.from(kp.sign(Buffer.from(expired.message, "utf8"))).toString("hex");
    expect(() => auth.verifyChallenge(expired.nonce, expiredSig)).toThrow("ChallengeExpired");

    const challenge = auth.createChallenge(kp.publicKey());
    const otherSig = Buffer.from(
      Keypair.random().sign(Buffer.from(challenge.message, "utf8")),
    ).toString("hex");
    expect(() => auth.verifyChallenge(challenge.nonce, otherSig)).toThrow("InvalidSignature");
  });

  it("verifies WebAuthn P-256 assertions against the hashed challenge", () => {
    const auth = new AuthService("passkey-secret");
    const { privateKey, publicKeyHex } = p256Keys();

    const challenge = auth.createChallenge(CONTRACT_ACCOUNT);
    const sig = signP256(privateKey, Buffer.from(challenge.message, "utf8"));
    const token = auth.verifyChallenge(challenge.nonce, sig, 3600, { publicKeyHex });
    expect(auth.verifyToken(token).sub).toBe(CONTRACT_ACCOUNT);

    const authData = Buffer.from("aabbccdd", "hex");
    const clientDataJson = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: base64UrlEncode(Buffer.from(challenge.challengeHashHex, "hex")),
      }),
      "utf8",
    );
    const payload = Buffer.concat([authData, sha256(clientDataJson)]);
    const webauthnSig = signP256(privateKey, payload);

    const second = auth.createChallenge(CONTRACT_ACCOUNT);
    const secondClientData = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: base64UrlEncode(Buffer.from(second.challengeHashHex, "hex")),
      }),
      "utf8",
    );
    const secondPayload = Buffer.concat([authData, sha256(secondClientData)]);
    const webauthnToken = auth.verifyChallenge(
      second.nonce,
      signP256(privateKey, secondPayload),
      3600,
      {
        publicKeyHex,
        authenticatorDataHex: authData.toString("hex"),
        clientDataJsonBase64: secondClientData.toString("base64"),
      },
    );
    expect(auth.verifyToken(webauthnToken).sub).toBe(CONTRACT_ACCOUNT);
  });

  it("rejects malformed passkeys, mismatched challenges, and bad P-256 signatures", () => {
    const auth = new AuthService("passkey-secret");
    const { privateKey, publicKeyHex } = p256Keys();

    const missingKey = auth.createChallenge(CONTRACT_ACCOUNT);
    expect(() =>
      auth.verifyChallenge(missingKey.nonce, signP256(privateKey, Buffer.from(missingKey.message))),
    ).toThrow("MissingPasskeyPublicKey");

    const badKey = auth.createChallenge(CONTRACT_ACCOUNT);
    expect(() =>
      auth.verifyChallenge(badKey.nonce, signP256(privateKey, Buffer.from(badKey.message)), 3600, {
        publicKeyHex: "04ff",
      }),
    ).toThrow("InvalidPasskeyPublicKey");

    const mismatch = auth.createChallenge(CONTRACT_ACCOUNT);
    const wrongClientData = Buffer.from(
      JSON.stringify({ type: "webauthn.get", challenge: "not-the-challenge" }),
      "utf8",
    );
    expect(() =>
      auth.verifyChallenge(
        mismatch.nonce,
        signP256(privateKey, Buffer.concat([Buffer.from("00", "hex"), sha256(wrongClientData)])),
        3600,
        {
          publicKeyHex,
          authenticatorDataHex: "00",
          clientDataJsonBase64: wrongClientData.toString("base64"),
        },
      ),
    ).toThrow("ChallengeMismatch");

    const badSig = auth.createChallenge(CONTRACT_ACCOUNT);
    expect(() =>
      auth.verifyChallenge(badSig.nonce, signP256(privateKey, Buffer.from("other message")), 3600, {
        publicKeyHex,
      }),
    ).toThrow("InvalidSignature");
  });
});

describe("AuthService JWT handling", () => {
  const auth = new AuthService("jwt-secret");

  it("round-trips a signed token", () => {
    const token = auth.signToken("GACCOUNT", 3600);
    expect(token.split(".")).toHaveLength(3);
    const payload = auth.verifyToken(token);
    expect(payload.sub).toBe("GACCOUNT");
  });

  it("rejects malformed, tampered, expired, and foreign-signed tokens", () => {
    expect(() => auth.verifyToken("not-a-token")).toThrow("MalformedToken");
    expect(() => auth.verifyToken("a..b")).toThrow("MalformedToken");

    const token = auth.signToken("GACCOUNT", 3600);
    const [header, payload, signature] = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({ sub: "GOTHER", iat: 1, exp: 9999999999 }),
    ).toString("base64url");
    expect(() => auth.verifyToken(`${header}.${tamperedPayload}.${signature}`)).toThrow(
      "InvalidTokenSignature",
    );

    expect(() => auth.verifyToken(auth.signToken("GACCOUNT", -10))).toThrow("TokenExpired");

    const foreign = new AuthService("different-secret").signToken("GACCOUNT", 3600);
    expect(() => auth.verifyToken(foreign)).toThrow("InvalidTokenSignature");

    expect(() => auth.verifyToken(`${header}.${payload}.`)).toThrow("MalformedToken");
  });
});

describe("SlidingWindowRateLimiter", () => {
  it("tracks remaining hits and resets after the window", () => {
    const limiter = new SlidingWindowRateLimiter(2, 1_000);
    const start = 1_000_000;

    const first = limiter.check("ip", start);
    expect(first).toMatchObject({ allowed: true, limit: 2, remaining: 1 });

    const second = limiter.check("ip", start + 100);
    expect(second).toMatchObject({ allowed: true, remaining: 0 });

    const blocked = limiter.check("ip", start + 200);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);

    expect(limiter.allow("ip", start + 1_001)).toBe(true);
    expect(limiter.allow("other", start + 200)).toBe(true);
  });
});
