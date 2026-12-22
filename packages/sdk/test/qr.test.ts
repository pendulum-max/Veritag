import { Buffer } from "buffer";
import { describe, expect, it } from "vitest";
import {
  buildVerifyUrl,
  encodeQrMatrix,
  generateQrDataUrl,
  generateQrSvg,
  parseVerifyPath,
  parseVerifyUri,
} from "../src/index.js";

describe("QR URL building & URI parsing", () => {
  it("strips trailing slashes in buildVerifyUrl and encodes segments", () => {
    const url = buildVerifyUrl("https://veritag.app///", "G BRAND", "b/1", "SN#1");
    expect(url).toBe("https://veritag.app/v/G%20BRAND/b%2F1/SN%231");
  });

  it("parses valid paths and rejects malformed paths in parseVerifyPath", () => {
    expect(parseVerifyPath("/v/GABC/batch1/SN-1/?foo=bar#s=sec")).toEqual({
      brand: "GABC",
      batch: "batch1",
      serial: "SN-1",
      secret: "sec",
    });

    expect(parseVerifyPath("/v/GABC/batch%2F1/SN%201")).toEqual({
      brand: "GABC",
      batch: "batch/1",
      serial: "SN 1",
    });

    expect(parseVerifyPath("")).toBeNull();
    expect(parseVerifyPath("/")).toBeNull();
    expect(parseVerifyPath("/v/brand/batch")).toBeNull();
    expect(parseVerifyPath("/v/brand/batch/serial/extra")).toBeNull();
    expect(parseVerifyPath("/other/brand/batch/serial")).toBeNull();
    expect(parseVerifyPath("/v///serial")).toBeNull();
  });

  it("parses veritag://, http(s)://, and raw paths in parseVerifyUri", () => {
    expect(parseVerifyUri("")).toBeNull();
    expect(parseVerifyUri("   ")).toBeNull();

    expect(parseVerifyUri("veritag://GABC/batch1/SN-1?a=1#s=xyz")).toEqual({
      brand: "GABC",
      batch: "batch1",
      serial: "SN-1",
      secret: "xyz",
    });

    expect(parseVerifyUri("veritag://v/GABC/batch1/SN-2")).toEqual({
      brand: "GABC",
      batch: "batch1",
      serial: "SN-2",
    });

    expect(parseVerifyUri("https://veritag.app/v/GABC/batch1/SN-3?x=1#y=2")).toEqual({
      brand: "GABC",
      batch: "batch1",
      serial: "SN-3",
    });

    expect(parseVerifyUri("http://localhost:3000/v/GABC/batch1/SN-4")).toEqual({
      brand: "GABC",
      batch: "batch1",
      serial: "SN-4",
    });

    expect(parseVerifyUri("https://[invalid-url")).toBeNull();
    expect(parseVerifyUri("/v/GABC/batch1/SN-5")).toEqual({
      brand: "GABC",
      batch: "batch1",
      serial: "SN-5",
    });
    expect(parseVerifyUri("not-a-verify-uri")).toBeNull();
  });
});

describe("QR matrix & SVG generation", () => {
  it("encodes version 1 (21x21) for empty payload and scales up to version 14 (73x73)", () => {
    const emptyMatrix = encodeQrMatrix("");
    expect(emptyMatrix.length).toBe(21);
    expect(emptyMatrix[0]?.length).toBe(21);

    // 458 bytes is max supported (Version 14: 4*14 + 17 = 73)
    const maxMatrix = encodeQrMatrix("a".repeat(458));
    expect(maxMatrix.length).toBe(73);
    expect(maxMatrix[0]?.length).toBe(73);

    // Version 10+ exercises group 2 interleaving (e.g., 250 bytes)
    const v10PlusMatrix = encodeQrMatrix("b".repeat(250));
    expect(v10PlusMatrix.length).toBeGreaterThanOrEqual(57);
  });

  it("throws when QR payload exceeds 458 bytes", () => {
    expect(() => encodeQrMatrix("x".repeat(459))).toThrow(
      /QR payload too large \(459 bytes; max supported for ECC L is 458 bytes\)/,
    );
  });

  it("escapes XML special characters and applies custom SVG options", () => {
    const svg = generateQrSvg('https://example.com/?a=1&b="2"<3>', {
      size: 128,
      margin: 4,
      darkColor: "#111111",
      lightColor: "#eeeeee",
      label: 'Tag <"A&B">',
    });

    expect(svg).toContain('width="128" height="128"');
    expect(svg).toContain('fill="#eeeeee"');
    expect(svg).toContain('fill="#111111"');
    expect(svg).toContain('data-qr-payload="https://example.com/?a=1&amp;b=&quot;2&quot;&lt;3&gt;"');
    expect(svg).toContain("<title>Tag &lt;&quot;A&amp;B&quot;&gt;</title>");

    const noLabelSvg = generateQrSvg("hello");
    expect(noLabelSvg).not.toContain("<title>");

    const dataUrl = generateQrDataUrl("hello");
    const decoded = Buffer.from(dataUrl.replace("data:image/svg+xml;base64,", ""), "base64").toString("utf8");
    expect(decoded).toContain("<svg");
  });
});
