import { describe, expect, it } from "vitest";
import { encodeQrMatrix, generateQrSvg, generateQrDataUrl } from "../src/qr-svg.js";

describe("encodeQrMatrix", () => {
  it("generates matrix for normal-length payload", () => {
    const url = "https://veritag.stellar.org/v/GBRAND123/" + "b".repeat(64) + "/SN-001#s=secret123";
    const matrix = encodeQrMatrix(url);
    expect(matrix.length).toBeGreaterThanOrEqual(21);
    expect(matrix[0]?.[0]).toBe(true);
  });

  it("throws error for payload too large", () => {
    const tooLargePayload = "x".repeat(500); // exceeds 458 byte max
    expect(() => encodeQrMatrix(tooLargePayload)).toThrow(
      "QR payload too large (500 bytes; max supported is 458 bytes)",
    );
  });

  it("handles empty string payload", () => {
    const matrix = encodeQrMatrix("");
    expect(matrix.length).toBeGreaterThanOrEqual(21);
  });

  it("handles single character payload", () => {
    const matrix = encodeQrMatrix("a");
    expect(matrix.length).toBeGreaterThanOrEqual(21);
  });
});



describe("generateQrSvg", () => {
  it("generates SVG for normal payload", () => {
    const svg = generateQrSvg("https://veritag.stellar.org/v/GBRAND123/" + "b".repeat(64) + "/SN-001");
    expect(svg).toContain("<svg");
    expect(svg).toContain("data-qr-payload");
  });

  it("generates SVG with custom label", () => {
    const svg = generateQrSvg("test payload", { label: "SN-001" });
    expect(svg).toContain("<title>SN-001</title>");
  });
});

describe("generateQrDataUrl", () => {
  it("generates data URL for normal payload", () => {
    const dataUrl = generateQrDataUrl("test");
    expect(dataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true);
  });
});