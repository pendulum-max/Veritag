import { describe, expect, it } from "vitest";
import { buildVerifyUrl, parseVerifyPath, parseVerifyUri } from "../src/qr.js";

describe("parseVerifyUri", () => {
  it("parses veritag:// URI scheme", () => {
    const result = parseVerifyUri(
      "veritag://v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001"
    );
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("parses veritag:// URI with query parameters", () => {
    const result = parseVerifyUri(
      "veritag://v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001?foo=bar"
    );
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("parses veritag:// URI with fragment", () => {
    const result = parseVerifyUri(
      "veritag://v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001#secret123"
    );
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("parses http/https URLs", () => {
    const result = parseVerifyUri(
      "https://veritag.app/v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001"
    );
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("parses path string without scheme (encoded serial)", () => {
    const result = parseVerifyUri("/v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001");
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("returns null for empty input", () => {
    expect(parseVerifyUri("")).toBeNull();
  });

  it("returns null for invalid input", () => {
    expect(parseVerifyUri("not-a-uri")).toBeNull();
  });

  it("returns null for invalid HTTP URL", () => {
    expect(parseVerifyUri("https://")).toBeNull();
  });

  it("returns null for veritag:// with missing path", () => {
    expect(parseVerifyUri("veritag://")).toBeNull();
  });

  it("parses veritag:// URI with brand, batch and serial", () => {
    const result = parseVerifyUri(
      "veritag://v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001"
    );
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });
});

describe("buildVerifyUrl", () => {
  it("builds verification URL with proper encoding", () => {
    const url = buildVerifyUrl("https://veritag.app/", "GABC1234", "a".repeat(64), "SN-2026/001");
    expect(url).toBe("https://veritag.app/v/GABC1234/" + "a".repeat(64) + "/SN-2026%2F001");
  });
});

describe("parseVerifyPath", () => {
  it("parses valid verification path", () => {
    const result = parseVerifyPath("/v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001");
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("parses valid verification path without query or fragment", () => {
    const result = parseVerifyPath("/v/GABC1234/6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7/SN-2026%2F001");
    expect(result).toEqual({ brand: "GABC1234", batch: "6b7f8e9c2d1a3f4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7", serial: "SN-2026/001" });
  });

  it("returns null for path without /v/ prefix", () => {
    const result = parseVerifyPath("/brand/batch/serial");
    expect(result).toBeNull();
  });

  it("returns null for empty path", () => {
    const result = parseVerifyPath("");
    expect(result).toBeNull();
  });

  it("returns null for malformed path", () => {
    const result = parseVerifyPath("/v/onlybrand");
    expect(result).toBeNull();
  });
});