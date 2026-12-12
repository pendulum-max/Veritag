import { VeritagError } from "./errors.js";

export interface BatchUnitInput {
  serial: string;
  secret: string;
  metadata?: string;
}

export function detectDelimiter(headerLine: string): "," | "\t" {
  const tabCount = (headerLine.match(/\t/g) ?? []).length;
  const commaCount = (headerLine.match(/,/g) ?? []).length;
  return tabCount > commaCount ? "\t" : ",";
}

export function parseBatchIngestion(rawInput: string): BatchUnitInput[] {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new VeritagError(
        "Invalid JSON batch ingestion payload",
        "INGESTION_INVALID_JSON",
        { length: trimmed.length },
        err,
      );
    }

    const items = Array.isArray(parsed)
      ? parsed
      : ((parsed as { units?: unknown } | null)?.units ?? []);
    if (!Array.isArray(items)) {
      throw new VeritagError(
        "JSON batch ingestion payload must be an array or an object with a units array",
        "INGESTION_INVALID_SHAPE",
      );
    }

    return items.map((item, index) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        throw new VeritagError("Batch ingestion entries must be objects", "INGESTION_INVALID_ENTRY", {
          index,
        });
      }
      const entry = item as Record<string, unknown>;
      return {
        serial: String(entry.serial ?? "").trim(),
        secret: String(entry.secret ?? "").trim(),
        metadata: entry.metadata !== undefined ? String(entry.metadata) : undefined,
      };
    });
  }

  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const delimiter = detectDelimiter(lines[0]!);
  const headers = lines[0]!.split(delimiter).map((h) => h.trim().toLowerCase());
  const serialIdx = headers.indexOf("serial");
  const secretIdx = headers.indexOf("secret");
  const metaIdx = headers.indexOf("metadata");

  const startRow = serialIdx !== -1 && secretIdx !== -1 ? 1 : 0;
  return lines.slice(startRow).map((line) => {
    const cols = line.split(delimiter).map((c) => c.trim());
    return {
      serial: cols[serialIdx !== -1 ? serialIdx : 0] ?? "",
      secret: cols[secretIdx !== -1 ? secretIdx : 1] ?? "",
      metadata: metaIdx !== -1 ? cols[metaIdx] : cols[2],
    };
  });
}
