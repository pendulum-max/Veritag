export interface ParsedVerifyParams {
  brand: string;
  batch: string;
  serial: string;
  secret?: string;
}

function parseFragmentSecret(fragment: string | undefined): string | undefined {
  if (!fragment) return undefined;
  const params = new URLSearchParams(fragment);
  return params.get("s") ?? undefined;
}

export function buildVerifyUrl(
  appBaseUrl: string,
  brand: string,
  batch: string,
  serial: string,
  secret?: string,
): string {
  const trimmedBase = appBaseUrl.replace(/\/+$/, "");
  const path = `${trimmedBase}/v/${encodeURIComponent(brand)}/${encodeURIComponent(batch)}/${encodeURIComponent(serial)}`;
  return secret ? `${path}#s=${encodeURIComponent(secret)}` : path;
}

export function parseVerifyPath(pathname: string): ParsedVerifyParams | null {
  const clean = pathname.split("?")[0]?.split("#")[0] ?? "";
  const match = /^\/v\/([^/]+)\/([^/]+)\/([^/]+)\/?$/.exec(clean);
  if (!match?.[1] || !match[2] || !match[3]) {
    return null;
  }
  const fragment = pathname.includes("#") ? pathname.split("#")[1] : undefined;
  const secret = parseFragmentSecret(fragment);
  return {
    brand: decodeURIComponent(match[1]),
    batch: decodeURIComponent(match[2]),
    serial: decodeURIComponent(match[3]),
    ...(secret !== undefined ? { secret } : {}),
  };
}

export function parseVerifyUri(uriOrUrl: string): ParsedVerifyParams | null {
  const raw = uriOrUrl.trim();
  if (!raw) return null;

  if (raw.startsWith("veritag://")) {
    const rest = raw.slice("veritag://".length);
    const normalizedPath = rest.startsWith("v/") ? `/${rest}` : `/v/${rest}`;
    return parseVerifyPath(normalizedPath);
  }

  if (raw.startsWith("https://") || raw.startsWith("http://")) {
    try {
      const parsed = new URL(raw);
      const params = parseVerifyPath(parsed.pathname);
      if (!params) return null;
      const secret = parseFragmentSecret(parsed.hash ? parsed.hash.slice(1) : undefined);
      return secret !== undefined ? { ...params, secret } : params;
    } catch {
      return null;
    }
  }

  return parseVerifyPath(raw);
}
