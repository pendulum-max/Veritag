import { Buffer } from "buffer";
import { VeritagError } from "./errors.js";

/**
 * NFC Forum RTD-URI Identifier Codes (0x00..0x23) per NFCForum-TS-RTD_URI_1.0.
 */
export const NDEF_URI_PREFIXES: readonly string[] = [
  "", // 0x00
  "http://www.", // 0x01
  "https://www.", // 0x02
  "http://", // 0x03
  "https://", // 0x04
  "tel:", // 0x05
  "mailto:", // 0x06
  "ftp://anonymous:anonymous@", // 0x07
  "ftp://ftp.", // 0x08
  "ftps://", // 0x09
  "sftp://", // 0x0A
  "smb://", // 0x0B
  "nfs://", // 0x0C
  "ftp://", // 0x0D
  "dav://", // 0x0E
  "news:", // 0x0F
  "telnet://", // 0x10
  "imap:", // 0x11
  "rtsp://", // 0x12
  "urn:", // 0x13
  "pop:", // 0x14
  "sip:", // 0x15
  "sips:", // 0x16
  "tftp:", // 0x17
  "btspp://", // 0x18
  "btl2cap://", // 0x19
  "btgoep://", // 0x1A
  "tcpobex://", // 0x1B
  "irdaobex://", // 0x1C
  "file://", // 0x1D
  "urn:epc:id:", // 0x1E
  "urn:epc:tag:", // 0x1F
  "urn:epc:pat:", // 0x20
  "urn:epc:raw:", // 0x21
  "urn:epc:", // 0x22
  "urn:nfc:", // 0x23
];

/**
 * Encodes a URI string as a single-record NDEF Well-Known Type "U" (URI) record.
 */
export function encodeNdefUriRecord(uri: string): Buffer {
  if (typeof uri !== "string" || uri.length === 0) {
    throw new VeritagError("URI must be a non-empty string", "NFC_INVALID_NDEF");
  }

  let bestCode = 0;
  let bestPrefixLen = 0;
  for (let code = 1; code < NDEF_URI_PREFIXES.length; code++) {
    const prefix = NDEF_URI_PREFIXES[code]!;
    if (uri.startsWith(prefix) && prefix.length > bestPrefixLen) {
      bestCode = code;
      bestPrefixLen = prefix.length;
    }
  }

  const remainder = Buffer.from(uri.slice(bestPrefixLen), "utf8");
  const payloadLen = 1 + remainder.length;

  if (payloadLen <= 0xff) {
    // MB=1, ME=1, CF=0, SR=1, IL=0, TNF=0x01 -> 0xD1
    return Buffer.concat([
      Buffer.from([0xd1, 0x01, payloadLen, 0x55, bestCode]),
      remainder,
    ]);
  }

  // MB=1, ME=1, CF=0, SR=0, IL=0, TNF=0x01 -> 0xC1
  const header = Buffer.alloc(7);
  header[0] = 0xc1;
  header[1] = 0x01;
  header.writeUInt32BE(payloadLen, 2);
  header[6] = 0x55;
  return Buffer.concat([header, Buffer.from([bestCode]), remainder]);
}

/**
 * Decodes a single NDEF Well-Known Type "U" (URI) record into a URI string.
 */
export function decodeNdefUriRecord(bytes: Uint8Array): string {
  const buf = Buffer.from(bytes);
  if (buf.length < 5) {
    throw new VeritagError(
      `NDEF record too short (${buf.length} bytes)`,
      "NFC_INVALID_NDEF",
      { byteLength: buf.length },
    );
  }

  const flags = buf[0]!;
  const tnf = flags & 0x07;
  const cf = (flags & 0x20) !== 0;
  const sr = (flags & 0x10) !== 0;
  const il = (flags & 0x08) !== 0;

  if (tnf !== 0x01 || cf) {
    throw new VeritagError(
      `Unsupported NDEF URI record flags/TNF (0x${flags.toString(16)})`,
      "NFC_INVALID_NDEF",
    );
  }

  const typeLen = buf[1]!;
  let offset = 2;
  let payloadLen: number;
  if (sr) {
    payloadLen = buf[offset++]!;
  } else {
    if (offset + 4 > buf.length) {
      throw new VeritagError("Truncated NDEF long record length", "NFC_INVALID_NDEF");
    }
    payloadLen = buf.readUInt32BE(offset);
    offset += 4;
  }

  const idLen = il ? (buf[offset++] ?? -1) : 0;
  if (idLen < 0 || offset + typeLen + idLen + payloadLen > buf.length) {
    throw new VeritagError("NDEF record length exceeds buffer bounds", "NFC_INVALID_NDEF");
  }

  const recordType = buf.subarray(offset, offset + typeLen);
  if (typeLen !== 1 || recordType[0] !== 0x55) {
    throw new VeritagError("Expected NDEF Well-Known URI record type 'U'", "NFC_INVALID_NDEF");
  }
  offset += typeLen + idLen;

  if (payloadLen < 1) {
    throw new VeritagError("NDEF URI payload must contain identifier code byte", "NFC_INVALID_NDEF");
  }

  const prefixCode = buf[offset]!;
  const prefix = NDEF_URI_PREFIXES[prefixCode];
  if (prefix === undefined) {
    throw new VeritagError(
      `Unknown NDEF URI identifier code: 0x${prefixCode.toString(16)}`,
      "NFC_INVALID_NDEF",
      { prefixCode },
    );
  }

  const rest = buf.subarray(offset + 1, offset + payloadLen).toString("utf8");
  return prefix + rest;
}

// ---------------------------------------------------------------------------
// Pure TypeScript AES-128 (ECB / CBC / CMAC) for Node.js & Browser runtimes
// ---------------------------------------------------------------------------

// prettier-ignore
const AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
]);

const AES_INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  AES_INV_SBOX[AES_SBOX[i]!] = i;
}

const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36] as const;

function xtime(a: number): number {
  return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff;
}

function gfMul(a: number, b: number): number {
  let res = 0;
  let x = a;
  let y = b;
  for (let i = 0; i < 8; i++) {
    if (y & 1) res ^= x;
    x = xtime(x);
    y >>>= 1;
  }
  return res;
}

function aes128ExpandKey(key: Uint8Array): Uint8Array {
  const rk = new Uint8Array(176);
  rk.set(key.subarray(0, 16), 0);
  for (let i = 4; i < 44; i++) {
    const prev = (i - 1) * 4;
    let t0 = rk[prev]!;
    let t1 = rk[prev + 1]!;
    let t2 = rk[prev + 2]!;
    let t3 = rk[prev + 3]!;
    if (i % 4 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1]! ^ AES_RCON[i / 4 - 1]!;
      t1 = AES_SBOX[t2]!;
      t2 = AES_SBOX[t3]!;
      t3 = AES_SBOX[tmp]!;
    }
    const base = i * 4;
    const prev4 = (i - 4) * 4;
    rk[base] = rk[prev4]! ^ t0;
    rk[base + 1] = rk[prev4 + 1]! ^ t1;
    rk[base + 2] = rk[prev4 + 2]! ^ t2;
    rk[base + 3] = rk[prev4 + 3]! ^ t3;
  }
  return rk;
}

function addRoundKey(state: Uint8Array, rk: Uint8Array, round: number): void {
  const off = round * 16;
  for (let i = 0; i < 16; i++) {
    state[i] = state[i]! ^ rk[off + i]!;
  }
}

export function aes128EncryptBlock(block: Uint8Array, key: Uint8Array): Buffer {
  const rk = key.length === 176 ? key : aes128ExpandKey(key);
  const s = new Uint8Array(block.subarray(0, 16));
  addRoundKey(s, rk, 0);

  for (let round = 1; round <= 10; round++) {
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]!]!;

    // ShiftRows
    let tmp = s[1]!;
    s[1] = s[5]!;
    s[5] = s[9]!;
    s[9] = s[13]!;
    s[13] = tmp;

    tmp = s[2]!;
    s[2] = s[10]!;
    s[10] = tmp;
    tmp = s[6]!;
    s[6] = s[14]!;
    s[14] = tmp;

    tmp = s[15]!;
    s[15] = s[11]!;
    s[11] = s[7]!;
    s[7] = s[3]!;
    s[3] = tmp;

    if (round < 10) {
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = s[i]!;
        const a1 = s[i + 1]!;
        const a2 = s[i + 2]!;
        const a3 = s[i + 3]!;
        const t = a0 ^ a1 ^ a2 ^ a3;
        s[i] = a0 ^ t ^ xtime(a0 ^ a1);
        s[i + 1] = a1 ^ t ^ xtime(a1 ^ a2);
        s[i + 2] = a2 ^ t ^ xtime(a2 ^ a3);
        s[i + 3] = a3 ^ t ^ xtime(a3 ^ a0);
      }
    }
    addRoundKey(s, rk, round);
  }
  return Buffer.from(s);
}

export function aes128DecryptBlock(block: Uint8Array, key: Uint8Array): Buffer {
  const rk = key.length === 176 ? key : aes128ExpandKey(key);
  const s = new Uint8Array(block.subarray(0, 16));
  addRoundKey(s, rk, 10);

  for (let round = 9; round >= 0; round--) {
    // InvShiftRows
    let tmp = s[13]!;
    s[13] = s[9]!;
    s[9] = s[5]!;
    s[5] = s[1]!;
    s[1] = tmp;

    tmp = s[2]!;
    s[2] = s[10]!;
    s[10] = tmp;
    tmp = s[6]!;
    s[6] = s[14]!;
    s[14] = tmp;

    tmp = s[3]!;
    s[3] = s[7]!;
    s[7] = s[11]!;
    s[11] = s[15]!;
    s[15] = tmp;

    for (let i = 0; i < 16; i++) s[i] = AES_INV_SBOX[s[i]!]!;
    addRoundKey(s, rk, round);

    if (round > 0) {
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = s[i]!;
        const a1 = s[i + 1]!;
        const a2 = s[i + 2]!;
        const a3 = s[i + 3]!;
        s[i] = gfMul(a0, 14) ^ gfMul(a1, 11) ^ gfMul(a2, 13) ^ gfMul(a3, 9);
        s[i + 1] = gfMul(a0, 9) ^ gfMul(a1, 14) ^ gfMul(a2, 11) ^ gfMul(a3, 13);
        s[i + 2] = gfMul(a0, 13) ^ gfMul(a1, 9) ^ gfMul(a2, 14) ^ gfMul(a3, 11);
        s[i + 3] = gfMul(a0, 11) ^ gfMul(a1, 13) ^ gfMul(a2, 9) ^ gfMul(a3, 14);
      }
    }
  }
  return Buffer.from(s);
}

export function aes128CbcDecrypt(
  ciphertext: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array = Buffer.alloc(16),
): Buffer {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new VeritagError(
      "AES-128-CBC ciphertext must be a non-empty multiple of 16 bytes",
      "NFC_INVALID_SUN_PARAMS",
    );
  }
  const rk = aes128ExpandKey(key);
  const out = Buffer.alloc(ciphertext.length);
  let prev: Uint8Array = iv;
  for (let off = 0; off < ciphertext.length; off += 16) {
    const block = ciphertext.subarray(off, off + 16);
    const dec = aes128DecryptBlock(block, rk);
    for (let i = 0; i < 16; i++) {
      out[off + i] = dec[i]! ^ prev[i]!;
    }
    prev = block;
  }
  return out;
}

function shiftLeft1(block: Uint8Array): Buffer {
  const out = Buffer.alloc(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    const b = block[i]!;
    out[i] = ((b << 1) | carry) & 0xff;
    carry = (b & 0x80) !== 0 ? 1 : 0;
  }
  return out;
}

/**
 * Computes RFC 4493 AES-128-CMAC over `message` using a 16-byte `key`.
 */
export function aes128Cmac(key: Uint8Array, message: Uint8Array): Buffer {
  const rk = aes128ExpandKey(key);
  const zero = Buffer.alloc(16);
  const l = aes128EncryptBlock(zero, rk);

  const k1 = shiftLeft1(l);
  if (l[0]! & 0x80) k1[15] = k1[15]! ^ 0x87;

  const k2 = shiftLeft1(k1);
  if (k1[0]! & 0x80) k2[15] = k2[15]! ^ 0x87;

  const n = message.length === 0 ? 1 : Math.ceil(message.length / 16);
  const complete = message.length > 0 && message.length % 16 === 0;

  let x: Buffer<ArrayBuffer> = Buffer.alloc(16);
  for (let i = 0; i < n - 1; i++) {
    const block = message.subarray(i * 16, (i + 1) * 16);
    for (let j = 0; j < 16; j++) x[j] = x[j]! ^ block[j]!;
    x = aes128EncryptBlock(x, rk) as Buffer<ArrayBuffer>;
  }

  const lastStart = (n - 1) * 16;
  const lastBlock = Buffer.alloc(16);
  const rem = message.subarray(lastStart);
  lastBlock.set(rem, 0);
  const subkey = complete ? k1 : k2;
  if (!complete) {
    lastBlock[rem.length] = 0x80;
  }
  for (let j = 0; j < 16; j++) {
    x[j] = x[j]! ^ lastBlock[j]! ^ subkey[j]!;
  }
  return aes128EncryptBlock(x, rk);
}

// ---------------------------------------------------------------------------
// NXP NTAG 424 DNA SUN (Secure Unique NFC) Helpers (AN12196)
// ---------------------------------------------------------------------------

export interface SunParams {
  piccData: Buffer;
  cmac: Buffer;
  rawPiccData: string;
  rawCmac: string;
}

export interface VerifyNtag424SunParams {
  piccData: Uint8Array | string;
  cmac: Uint8Array | string;
  sdmMetaReadKey: Uint8Array | string;
  sdmFileReadKey: Uint8Array | string;
}

export interface VerifyNtag424SunResult {
  valid: boolean;
  uid: Buffer;
  uidHex: string;
  counter: number;
  piccDataTag: number;
}

function parseFixedHexOrBytes(
  input: Uint8Array | string,
  expectedBytes: number,
  label: string,
): Buffer {
  if (typeof input === "string") {
    const clean = input.startsWith("0x") ? input.slice(2) : input;
    const expectedHex = expectedBytes * 2;
    if (!new RegExp(`^[0-9a-fA-F]{${expectedHex}}$`).test(clean)) {
      throw new VeritagError(
        `${label} must be a ${expectedHex}-character hex string (${expectedBytes} bytes)`,
        "NFC_INVALID_SUN_PARAMS",
        { label, expectedBytes, actualLength: clean.length },
      );
    }
    return Buffer.from(clean, "hex");
  }
  if (input.length !== expectedBytes) {
    throw new VeritagError(
      `${label} must be ${expectedBytes} bytes (got ${input.length})`,
      "NFC_INVALID_SUN_PARAMS",
      { label, expectedBytes, actualLength: input.length },
    );
  }
  return Buffer.from(input);
}

/**
 * Extracts `picc_data` (16 bytes) and `cmac` (8 bytes) query parameters from an NTAG 424 DNA SUN URL.
 */
export function parseSunParams(url: string | URL): SunParams {
  let parsed: URL;
  try {
    parsed = typeof url === "string" ? new URL(url, "https://veritag.local") : url;
  } catch (err) {
    throw new VeritagError("Invalid SUN URL", "NFC_INVALID_SUN_PARAMS", undefined, err);
  }

  const rawPiccData = parsed.searchParams.get("picc_data");
  const rawCmac = parsed.searchParams.get("cmac");
  if (!rawPiccData || !rawCmac) {
    throw new VeritagError(
      "SUN URL must include both picc_data and cmac query parameters",
      "NFC_INVALID_SUN_PARAMS",
      { hasPiccData: Boolean(rawPiccData), hasCmac: Boolean(rawCmac) },
    );
  }

  const piccData = parseFixedHexOrBytes(rawPiccData, 16, "picc_data");
  const cmac = parseFixedHexOrBytes(rawCmac, 8, "cmac");

  return {
    piccData,
    cmac,
    rawPiccData,
    rawCmac,
  };
}

/**
 * Verifies an NXP NTAG 424 DNA SUN (Secure Unique NFC) payload per AN12196:
 * 1. Decrypts `piccData` with `sdmMetaReadKey` (AES-128-CBC, zero IV) to extract UID (7B) + SDMReadCtr (3B LE).
 * 2. Derives `KSesSDMFileReadMAC = AES-CMAC(sdmFileReadKey, 3CC300010080 || UID || SDMReadCtr)`.
 * 3. Computes `AES-CMAC(KSesSDMFileReadMAC, empty)` and compares odd-indexed bytes (8B) against `cmac`.
 */
export function verifyNtag424Sun(params: VerifyNtag424SunParams): VerifyNtag424SunResult {
  const piccData = parseFixedHexOrBytes(params.piccData, 16, "piccData");
  const cmac = parseFixedHexOrBytes(params.cmac, 8, "cmac");
  const metaKey = parseFixedHexOrBytes(params.sdmMetaReadKey, 16, "sdmMetaReadKey");
  const fileKey = parseFixedHexOrBytes(params.sdmFileReadKey, 16, "sdmFileReadKey");

  const decrypted = aes128CbcDecrypt(piccData, metaKey, Buffer.alloc(16));
  const piccDataTag = decrypted[0]!;
  const uid = Buffer.from(decrypted.subarray(1, 8));
  const ctrBytes = decrypted.subarray(8, 11);
  const counter = ctrBytes[0]! | (ctrBytes[1]! << 8) | (ctrBytes[2]! << 16);

  // AN12196 SV2 = 3C C3 00 01 00 80 || UID[7] || SDMReadCtr[3]
  const sv2 = Buffer.concat([
    Buffer.from([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80]),
    uid,
    ctrBytes,
  ]);
  const sesMacKey = aes128Cmac(fileKey, sv2);
  const fullMac = aes128Cmac(sesMacKey, Buffer.alloc(0));

  // Truncate to 8 bytes using odd-indexed bytes (1, 3, 5, 7, 9, 11, 13, 15)
  const expectedCmac = Buffer.from([
    fullMac[1]!,
    fullMac[3]!,
    fullMac[5]!,
    fullMac[7]!,
    fullMac[9]!,
    fullMac[11]!,
    fullMac[13]!,
    fullMac[15]!,
  ]);

  let diff = 0;
  for (let i = 0; i < 8; i++) {
    diff |= expectedCmac[i]! ^ cmac[i]!;
  }

  return {
    valid: diff === 0,
    uid,
    uidHex: uid.toString("hex"),
    counter,
    piccDataTag,
  };
}
