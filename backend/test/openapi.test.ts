import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

describe("openapi spec conformance", () => {
  it("serves OpenAPI 3.0.3 JSON at /api/openapi.json", async () => {
    const app = createApp();
    const res = await app.request("/api/openapi.json");
    expect(res.status).toBe(200);
    const spec = (await res.json()) as any;
    expect(spec.openapi).toBe("3.0.3");
    expect(spec.info?.title).toBe("Veritag Backend API");
    expect(spec.paths).toBeTypeOf("object");
  });

  it("documents every registered HTTP route in openapi paths", async () => {
    const app = createApp();
    const specRes = await app.request("/api/openapi.json");
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as any;
    const paths = spec.paths as Record<string, Record<string, unknown>>;

    const methodMap: Record<string, string> = {
      GET: "get",
      POST: "post",
      PUT: "put",
      PATCH: "patch",
      DELETE: "delete",
      OPTIONS: "options",
      HEAD: "head",
    };

    const registered: Array<{ method: string; path: string }> = [];
    for (const r of (app as any).routes ?? []) {
      const upper = String(r.method || "").toUpperCase();
      if (upper === "ALL") continue;
      const p = String(r.path || "");
      // Skip Next.js-ish/internal? only care about our API routes
      if (!p) continue;
      registered.push({ method: upper, path: p });
    }

    // Normalize Hono path params like :id to {id} for OpenAPI matching
    const toOpenApiPath = (p: string) => p.replace(/:([A-Za-z0-9_]+)/g, "{$1}");

    const missing: string[] = [];
    for (const ep of registered) {
      const op = methodMap[ep.method];
      if (!op) continue; // skip non-http methods
      const oap = toOpenApiPath(ep.path);
      const pathItem = paths[oap];
      if (!pathItem || typeof pathItem !== "object" || !(op in pathItem)) {
        missing.push(`${ep.method} ${ep.path} (expected ${op} in ${oap})`);
      }
    }

    expect(missing, `Missing OpenAPI operations:\n${missing.join("\n")}`).toEqual([]);
  });
});
