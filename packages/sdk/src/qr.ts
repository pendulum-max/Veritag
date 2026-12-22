import { VeritagError } from "./errors.js";

export interface ParsedVerifyParams {
  brand: string;
  batch: string;
  serial: string;
  secret?: string;
}

export interface Gs1DigitalLinkParams {
  gtin: string;
  lot?: string;
  serial: string;
}

export function buildVerifyUrl(
  appBaseUrl: string,
  brand: string,
  batch: string,
  serial: string,
  secret?: string,
): string {
  const trimmedBase = appBaseUrl.replace(/\/+$/, "");
  const base = `${trimmedBase}/v/${encodeURIComponent(brand)}/${encodeURIComponent(batch)}/${encodeURIComponent(serial)}`;
  if (secret !== undefined && secret.length > 0) {
    return `${base}#s=${encodeURIComponent(secret)}`;
  }
  return base;
}

export function parseVerifyPath(pathname: string): ParsedVerifyParams | null {
  const hashIdx = pathname.indexOf("#");
  const beforeHash = hashIdx >= 0 ? pathname.slice(0, hashIdx) : pathname;
  const fragment = hashIdx >= 0 ? pathname.slice(hashIdx + 1) : "";

  const clean = beforeHash.split("?")[0] ?? "";
  const match = /^\/v\/([^/]+)\/([^/]+)\/([^/]+)\/?$/.exec(clean);
  if (!match?.[1] || !match[2] || !match[3]) {
    return null;
  }

  try {
    const result: ParsedVerifyParams = {
      brand: decodeURIComponent(match[1]),
      batch: decodeURIComponent(match[2]),
      serial: decodeURIComponent(match[3]),
    };

    if (fragment) {
      const params = new URLSearchParams(fragment);
      const secret = params.get("s");
      if (secret !== null && secret.length > 0) {
        result.secret = secret;
      }
    }

    return result;
  } catch {
    return null;
  }
}

export function parseVerifyUri(uriOrUrl: string): ParsedVerifyParams | null {
  const raw = uriOrUrl.trim();
  if (!raw) return null;

  if (raw.startsWith("veritag://")) {
    const withoutScheme = raw.slice("veritag://".length);
    const hashIdx = withoutScheme.indexOf("#");
    const beforeHash = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
    const fragment = hashIdx >= 0 ? withoutScheme.slice(hashIdx) : "";
    const rest = beforeHash.split("?")[0] ?? "";
    const normalizedPath = rest.startsWith("v/") ? `/${rest}` : `/v/${rest}`;
    return parseVerifyPath(`${normalizedPath}${fragment}`);
  }

  if (raw.startsWith("https://") || raw.startsWith("http://")) {
    try {
      const parsed = new URL(raw);
      return parseVerifyPath(`${parsed.pathname}${parsed.hash}`);
    } catch {
      return null;
    }
  }

  return parseVerifyPath(raw);
}

const VALID_GTIN_LENGTHS = new Set([8, 12, 13, 14]);

/**
 * Validates a GS1 GTIN-8, GTIN-12, GTIN-13, or GTIN-14 check digit using the GS1 Modulo-10 algorithm.
 */
export function validateGtinCheckDigit(gtin: string): boolean {
  if (!/^\d+$/.test(gtin) || !VALID_GTIN_LENGTHS.has(gtin.length)) {
    return false;
  }
  const len = gtin.length;
  let sum = 0;
  for (let i = len - 2; i >= 0; i--) {
    const digit = Number(gtin[i]);
    const weight = (len - 2 - i) % 2 === 0 ? 3 : 1;
    sum += digit * weight;
  }
  const expected = (10 - (sum % 10)) % 10;
  return expected === Number(gtin[len - 1]);
}

/**
 * Builds a GS1 Digital Link URI: `https://<domain>/01/<GTIN>[/10/<LOT>]/21/<SERIAL>`.
 */
export function buildGs1DigitalLink(baseUrl: string, params: Gs1DigitalLinkParams): string {
  if (!validateGtinCheckDigit(params.gtin)) {
    throw new VeritagError(`Invalid GS1 GTIN check digit or format: "${params.gtin}"`, "INVALID_GTIN");
  }
  if (!params.serial.trim()) {
    throw new VeritagError("GS1 Digital Link serial must not be empty", "INVALID_GS1_SERIAL");
  }

  const trimmedBase = baseUrl.replace(/\/+$/, "");
  const segments = [`01/${encodeURIComponent(params.gtin)}`];
  if (params.lot !== undefined && params.lot.length > 0) {
    segments.push(`10/${encodeURIComponent(params.lot)}`);
  }
  segments.push(`21/${encodeURIComponent(params.serial)}`);
  return `${trimmedBase}/${segments.join("/")}`;
}

/**
 * Parses a GS1 Digital Link URI or path supporting AIs `01` (GTIN-8/12/13/14),
 * `10` (lot), and `21` (serial) in both path segments and query string parameters.
 */
export function parseGs1DigitalLink(uri: string): Gs1DigitalLinkParams | null {
  const raw = uri.trim();
  if (!raw) return null;

  let parsedUrl: URL;
  try {
    if (raw.startsWith("http://") || raw.startsWith("https://")) {
      parsedUrl = new URL(raw);
    } else if (raw.startsWith("/")) {
      parsedUrl = new URL(raw, "https://gs1.local");
    } else if (/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(raw)) {
      return null;
    } else {
      parsedUrl = new URL(`/${raw}`, "https://gs1.local");
    }
  } catch {
    return null;
  }

  let gtin: string | undefined;
  let lot: string | undefined;
  let serial: string | undefined;

  const segments = parsedUrl.pathname.split("/").filter(Boolean);
  const gtinIdx = segments.indexOf("01");
  if (gtinIdx !== -1) {
    for (let i = gtinIdx; i + 1 < segments.length; i += 2) {
      const ai = segments[i];
      let val: string;
      try {
        val = decodeURIComponent(segments[i + 1]!);
      } catch {
        return null;
      }
      if (ai === "01") gtin = val;
      else if (ai === "10") lot = val;
      else if (ai === "21") serial = val;
    }
  }

  const qGtin = parsedUrl.searchParams.get("01");
  const qLot = parsedUrl.searchParams.get("10");
  const qSerial = parsedUrl.searchParams.get("21");
  if (qGtin !== null) gtin = qGtin;
  if (qLot !== null) lot = qLot;
  if (qSerial !== null) serial = qSerial;

  if (!gtin || !validateGtinCheckDigit(gtin) || !serial) {
    return null;
  }

  return lot !== undefined && lot.length > 0 ? { gtin, lot, serial } : { gtin, serial };
}
