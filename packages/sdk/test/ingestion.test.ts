import { describe, expect, it } from "vitest";
import { detectDelimiter, parseBatchIngestion } from "../src/ingestion.js";

describe("detectDelimiter", () => {
  it("returns tab when tabs exceed commas", () => {
    const result = detectDelimiter("\ta\tb\tc");
    expect(result).toBe("\t");
  });

  it("returns comma when commas exceed or equal tabs", () => {
    const result = detectDelimiter("a,b,c");
    expect(result).toBe(",");
  });

  it("returns comma when equal number of tabs and commas", () => {
    const result = detectDelimiter("a\tb,c");
    expect(result).toBe(",");
  });

  it("handles single tab", () => {
    const result = detectDelimiter("\ta");
    expect(result).toBe("\t");
  });

  it("handles single comma", () => {
    const result = detectDelimiter("a,b");
    expect(result).toBe(",");
  });

  it("returns tab when only tabs present", () => {
    const result = detectDelimiter("\t\t\t");
    expect(result).toBe("\t");
  });

  it("returns comma when only commas present", () => {
    const result = detectDelimiter("a,b,c,d");
    expect(result).toBe(",");
  });
});

describe("parseBatchIngestion", () => {
  it("returns empty array for empty input", () => {
    expect(parseBatchIngestion("")).toEqual([]);
  });

  it("returns empty array for whitespace-only input", () => {
    expect(parseBatchIngestion("   ")).toEqual([]);
  });

  it("returns empty array when all lines are empty after filter", () => {
    const input = "\n\n\n";
    expect(parseBatchIngestion(input)).toEqual([]);
  });

  it("parses JSON array of units", () => {
    const input = JSON.stringify({
      units: [
        { serial: "SN-001", secret: "SEC-001", metadata: "m1" },
        { serial: "SN-002", secret: "SEC-002" },
      ],
    });
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "m1" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: undefined });
  });

  it("parses JSON array directly", () => {
    const input = JSON.stringify([
      { serial: "SN-001", secret: "SEC-001" },
      { serial: "SN-002", secret: "SEC-002" },
    ]);
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: undefined });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: undefined });
  });

  it("parses CSV with default header and no metadata column", () => {
    const input = "serial,secret\nSN-001,SEC-001\nSN-002,SEC-002";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: undefined });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: undefined });
  });

  it("parses CSV with metadata column", () => {
    const input = "serial,secret,metadata\nSN-001,SEC-001,m1\nSN-002,SEC-002,m2";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "m1" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: "m2" });
  });

  it("parses TSV with tab delimiter", () => {
    const input = "serial\tsecret\tmetadata\nSN-001\tSEC-001\tm1\nSN-002\tSEC-002\tm2";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "m1" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: "m2" });
  });

  it("parses CSV with extra columns", () => {
    const input = "serial,secret,metadata,extra\nSN-001,SEC-001,m1,extra1\nSN-002,SEC-002,m2,extra2";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "m1" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: "m2" });
  });

  it("parses TSV with extra columns", () => {
    const input = "serial\tsecret\tmetadata\textra\nSN-001\tSEC-001\tm1\textra1\nSN-002\tSEC-002\tm2\textra2";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "m1" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: "m2" });
  });

  it("handles trailing newlines and carriage returns", () => {
    const input = "serial,secret\nSN-001,SEC-001\nSN-002,SEC-002\n\n";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: undefined });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: undefined });
  });

  it("parses CSV where serial column is not first", () => {
    const input = "id,serial,secret\n1,SN-001,SEC-001\n2,SN-002,SEC-002";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "SEC-001" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: "SEC-002" });
  });

  it("parses CSV where secret column is not second", () => {
    const input = "secret,serial\nSEC-001,SN-001\nSEC-002,SN-002";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: undefined });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: undefined });
  });

  it("parses CSV with only header row (no data)", () => {
    const input = "serial,secret,metadata";
    const result = parseBatchIngestion(input);
    expect(result).toEqual([]);
  });

  it("parses TSV where serial column is not first", () => {
    const input = "id\tsecret\tmetadata\tserial\n1\tSEC-001\tm1\tSN-001\n2\tSEC-002\tm2\tSN-002";
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ serial: "SN-001", secret: "SEC-001", metadata: "m1" });
    expect(result[1]).toEqual({ serial: "SN-002", secret: "SEC-002", metadata: "m2" });
  });

  it("parses CSV with embedded commas (no quoted value handling)", () => {
    const input = 'serial,secret,"metadata with, comma"\n"SN-001","SEC-001","m1 with, comma"';
    const result = parseBatchIngestion(input);
    expect(result).toHaveLength(1);
    expect(result[0].serial).toBe('"SN-001"');
    expect(result[0].secret).toBe('"SEC-001"');
  });

  it("parses CSV without serial column (data starts from row 0)", () => {
    const input = "name,value\nAlice,1\nBob,2";
    const result = parseBatchIngestion(input);
    // No "serial" column, so serialIdx = -1, startRow = 0 (includes header row as data)
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ serial: "name", secret: "value", metadata: undefined });
    expect(result[1]).toEqual({ serial: "Alice", secret: "1", metadata: undefined });
    expect(result[2]).toEqual({ serial: "Bob", secret: "2", metadata: undefined });
  });

  it("parses CSV without secret column", () => {
    const input = "serial,name\nSN-001,Alice\nSN-002,Bob";
    const result = parseBatchIngestion(input);
    // No "secret" column, so secretIdx = -1, and fallback to cols[1]
    // Row 0 (header): cols = ["serial", "name"], secret = cols[1] = "name"
    // Row 1: cols = ["SN-001", "Alice"], secret = cols[1] = "Alice"
    // Row 2: cols = ["SN-002", "Bob"], secret = cols[1] = "Bob"
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ serial: "serial", secret: "name", metadata: undefined });
    expect(result[1]).toEqual({ serial: "SN-001", secret: "Alice", metadata: undefined });
    expect(result[2]).toEqual({ serial: "SN-002", secret: "Bob", metadata: undefined });
  });
});