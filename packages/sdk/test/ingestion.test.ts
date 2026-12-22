import { describe, expect, it } from "vitest";
import { VeritagError, detectDelimiter, parseBatchIngestion } from "../src/index.js";

describe("detectDelimiter", () => {
  it("returns tab when tab count exceeds comma count", () => {
    expect(detectDelimiter("serial\tsecret\tmetadata")).toBe("\t");
    expect(detectDelimiter("a\tb,c\td")).toBe("\t");
  });

  it("returns comma when comma count is greater than or equal to tab count", () => {
    expect(detectDelimiter("serial,secret,metadata")).toBe(",");
    expect(detectDelimiter("serial\tsecret,metadata")).toBe(",");
    expect(detectDelimiter("serial")).toBe(",");
  });
});

describe("parseBatchIngestion", () => {
  it("returns an empty array for empty or whitespace-only input", () => {
    expect(parseBatchIngestion("")).toEqual([]);
    expect(parseBatchIngestion("   \n\t  ")).toEqual([]);
  });

  it("parses JSON arrays and objects with units", () => {
    const arrayInput = JSON.stringify([
      { serial: " SN-1 ", secret: " SEC-1 ", metadata: "color=red" },
      { serial: "SN-2", secret: "SEC-2" },
      { metadata: 42 },
    ]);
    expect(parseBatchIngestion(arrayInput)).toEqual([
      { serial: "SN-1", secret: "SEC-1", metadata: "color=red" },
      { serial: "SN-2", secret: "SEC-2", metadata: undefined },
      { serial: "", secret: "", metadata: "42" },
    ]);

    const objInput = JSON.stringify({
      units: [{ serial: "SN-3", secret: "SEC-3", metadata: "v1" }],
    });
    expect(parseBatchIngestion(objInput)).toEqual([
      { serial: "SN-3", secret: "SEC-3", metadata: "v1" },
    ]);

    expect(parseBatchIngestion("{}")).toEqual([]);
  });

  it("throws on malformed JSON input", () => {
    expect(() => parseBatchIngestion("[{broken")).toThrow(VeritagError);
    expect(() => parseBatchIngestion("{broken")).toThrow(VeritagError);
  });

  it("parses CSV with standard and reordered headers", () => {
    const csv = "serial,secret,metadata\r\nSN-10,SEC-10,blue\r\n\r\nSN-11,SEC-11\n";
    expect(parseBatchIngestion(csv)).toEqual([
      { serial: "SN-10", secret: "SEC-10", metadata: "blue" },
      { serial: "SN-11", secret: "SEC-11", metadata: undefined },
    ]);

    const reordered = "Metadata, Secret, Serial\ngold, s1, n1\n";
    expect(parseBatchIngestion(reordered)).toEqual([
      { serial: "n1", secret: "s1", metadata: "gold" },
    ]);
  });

  it("parses headerless CSV and TSV inputs", () => {
    const headerlessCsv = "SN-20,SEC-20,meta20\nSN-21,SEC-21\n";
    expect(parseBatchIngestion(headerlessCsv)).toEqual([
      { serial: "SN-20", secret: "SEC-20", metadata: "meta20" },
      { serial: "SN-21", secret: "SEC-21", metadata: undefined },
    ]);

    const tsv = "serial\tsecret\tmetadata\nSN-30\tSEC-30\tbox-a\n";
    expect(parseBatchIngestion(tsv)).toEqual([
      { serial: "SN-30", secret: "SEC-30", metadata: "box-a" },
    ]);

    const headerlessTsv = "SN-40\tSEC-40\n";
    expect(parseBatchIngestion(headerlessTsv)).toEqual([
      { serial: "SN-40", secret: "SEC-40", metadata: undefined },
    ]);
  });
});
