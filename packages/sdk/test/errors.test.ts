import { describe, expect, it } from "vitest";
import { VeritagError } from "../src/errors.js";

describe("VeritagError", () => {
  it("creates error with message, code, and optional details", () => {
    const err = new VeritagError("test message", "ERR_TEST", { key: "value" });
    expect(err.message).toBe("test message");
    expect(err.code).toBe("ERR_TEST");
    expect(err.details).toEqual({ key: "value" });
    expect(err.name).toBe("VeritagError");
  });

  it("creates error with message and code only (no details)", () => {
    const err = new VeritagError("test message", "ERR_TEST");
    expect(err.message).toBe("test message");
    expect(err.code).toBe("ERR_TEST");
    expect(err.details).toBeUndefined();
  });

  it("creates error with message only", () => {
    const err = new VeritagError("test message");
    expect(err.message).toBe("test message");
    expect(err.code).toBeUndefined();
    expect(err.details).toBeUndefined();
  });

  it("extends Error", () => {
    const err = new VeritagError("test", "ERR_CODE");
    expect(err instanceof Error).toBe(true);
  });
});