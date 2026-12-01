import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAiPolicy, definePolicy, kindeMeter, type Allowed, type Prepared } from "../src/index.js";
import { openaiCompatible } from "../src/openai-compatible.js";
import { orgKeyLimit, openrouterKeys } from "../src/openrouter-keys.js";

// Local stand-ins for Kinde's Management API and OpenRouter's key API. The Kinde billing bodies follow what a real
// Kinde business returned on 2026-11-24 (test/contract).
let server: Server;
let base: string;
const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
const gets: string[] = [];
let orKeys: Array<{ hash: string; name: string; limit: number | null; limit_reset: string | null; disabled?: boolean }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      const body = raw ? (JSON.parse(raw.startsWith("{") ? raw : "{}") as Record<string, unknown>) : {};
      if (url.pathname === "/oauth2/token") return send(200, { access_token: "mgmt", expires_in: 86400 });
      if (url.pathname.startsWith("/api/v1/")) {
        if (req.method === "GET") gets.push(url.pathname + url.search);
        if (url.pathname === "/api/v1/organization") {
          const code = url.searchParams.get("code");
          if (code === "org_billed") return send(200, { code, billing: { billing_customer_id: "customer_1", agreements: [{ plan_code: "pro", agreement_id: "agreement_pro" }] } });
          return send(200, { code, billing: null });
        }
        if (url.pathname === "/api/v1/billing/agreements") {
          return send(200, {
            code: "OK",
            agreements: [
              { id: "agreement_other", plan_code: "addon", entitlements: [{ feature_code: "seats" }] },
              { id: "agreement_pro", plan_code: "pro", entitlements: [{ feature_code: "ai_tokens" }, { feature_code: "monitors" }] },
            ],
          });
        }
        if (url.pathname === "/api/v1/billing/meter_usage") {
          posts.push({ path: url.pathname, body });
          return send(200, { code: "OK", message: "Success" });
        }
      }
      // OpenRouter's key API
      if (req.headers.authorization !== "Bearer or-mgmt") return send(401, { error: { message: "No auth" } });
      if (url.pathname === "/keys" && req.method === "GET") {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        return send(200, { data: orKeys.slice(offset, offset + 100) });
      }
      if (url.pathname === "/keys" && req.method === "POST") {
        const key = { hash: `h${orKeys.length}`, name: String(body.name), limit: (body.limit as number) ?? null, limit_reset: (body.limit_reset as string) ?? null };
        orKeys.push(key);
        return send(201, { data: key, key: `sk-or-v1-${key.hash}` });
      }
      const match = /^\/keys\/(.+)$/.exec(url.pathname);
      const existing = orKeys.find((k) => k.hash === match?.[1]);
      if (existing && req.method === "PATCH") {
        Object.assign(existing, body);
        return send(200, { data: existing });
      }
      if (existing && req.method === "DELETE") {
        orKeys = orKeys.filter((k) => k !== existing);
        return send(200, { deleted: true });
      }
      send(404, { error: { message: "not found" } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  posts.length = 0;
  gets.length = 0;
  orKeys = [];
});

const policy = definePolicy({ plan: { fallback: "pro" }, plans: { pro: { models: ["m"], maxOutputTokens: 100, budgets: [{ scope: "org", usd: 50, period: "month" }] } } });
const pricing = { m: { input: 1, output: 2 } };
const meter = (featureCode = "ai_tokens") => kindeMeter({ issuer: base, clientId: "c", clientSecret: "s", featureCode });

async function call(ai: ReturnType<typeof createAiPolicy>, org: string | null, usage: Record<string, unknown> | null = { prompt_tokens: 30, completion_tokens: 12 }) {
  const d = (await ai.decide({ claims: { sub: "kp_a", ...(org ? { org_code: org } : {}) } })) as Allowed;
  const c = (await ai.prepare(d, { messages: [{ role: "user", content: "hi" }] }, openaiCompatible())) as Prepared;
  return c.settle(usage ? { usage } : { choices: [] });
}

describe("kindeMeter", () => {
  it("records each settled call's tokens as a delta on the agreement that has the feature", async () => {
    const ai = createAiPolicy({ policy: definePolicy({ ...structuredClone(policy), requireOrganization: false }), pricing, onSettle: meter() });
    await call(ai, "org_billed");
    await call(ai, "org_billed", { prompt_tokens: 5, completion_tokens: 5 });
    expect(posts.map((p) => p.body)).toEqual([
      { customer_agreement_id: "agreement_pro", billing_feature_code: "ai_tokens", meter_value: "42", meter_type_code: "delta" },
      { customer_agreement_id: "agreement_pro", billing_feature_code: "ai_tokens", meter_value: "10", meter_type_code: "delta" },
    ]);
    // The agreement lookup is reused for the second call.
    expect(gets.filter((g) => g.startsWith("/api/v1/billing/agreements"))).toHaveLength(1);
  });

  it("skips calls without an organization or without usage", async () => {
    const ai = createAiPolicy({ policy: definePolicy({ ...structuredClone(policy), requireOrganization: false }), pricing, onSettle: meter() });
    await call(ai, null);
    await call(ai, "org_billed", null);
    expect(posts).toHaveLength(0);
  });

  it("reports a failure without undoing the budget charge", async () => {
    const errors: unknown[] = [];
    const ai = createAiPolicy({ policy, pricing, onSettle: meter("not_on_any_plan"), onSettleError: (e) => errors.push(e) });
    const settled = await call(ai, "org_billed");
    expect(settled).toMatchObject({ charged: "actual", inputTokens: 30 });
    expect(String(errors[0])).toContain("has no billing agreement that includes the feature not_on_any_plan");
    const d = (await ai.decide({ claims: { sub: "kp_a", org_code: "org_billed" } })) as Allowed;
    expect(d.budgets[0]!.remaining).toBeLessThan(50);
  });

  it("can record a custom value, such as cost in cents", async () => {
    const ai = createAiPolicy({
      policy,
      pricing,
      onSettle: kindeMeter({ issuer: base, clientId: "c", clientSecret: "s", featureCode: "ai_tokens", value: (s) => (s.costUsd === null ? null : s.costUsd * 100) }),
    });
    await call(ai, "org_billed", { prompt_tokens: 1000, completion_tokens: 1000 });
    // (1000 * $1 + 1000 * $2) per million tokens is $0.003, which is 0.3 cents, rounded up to 1.
    expect(posts[0]!.body.meter_value).toBe("1");
  });
});

describe("openrouterKeys", () => {
  const keys = () => openrouterKeys({ managementKey: "or-mgmt", baseUrl: base });

  it("creates one key per organization, returning the secret once, then updates only its limit", async () => {
    const created = await keys().ensure("org_acme", { limit: 50, limitReset: "monthly" });
    expect(created).toEqual({ hash: "h0", name: "kinde-ai-policy:org_acme", key: "sk-or-v1-h0", limit: 50, limitReset: "monthly", created: true });
    const same = await keys().ensure("org_acme", { limit: 50, limitReset: "monthly" });
    expect(same).toMatchObject({ created: false, limit: 50 });
    expect(same).not.toHaveProperty("key");
    const raised = await keys().ensure("org_acme", { limit: 120, limitReset: "monthly" });
    expect(raised).toMatchObject({ hash: "h0", limit: 120, created: false });
    expect(orKeys).toHaveLength(1);
  });

  it("finds a key past the first page, and can turn a key off and delete it", async () => {
    orKeys = Array.from({ length: 150 }, (_, i) => ({ hash: `x${i}`, name: `other:${i}`, limit: null, limit_reset: null }));
    orKeys.push({ hash: "mine", name: "kinde-ai-policy:org_late", limit: 5, limit_reset: "daily" });
    await keys().setDisabled("org_late", true);
    expect(orKeys.at(-1)).toMatchObject({ disabled: true });
    expect(await keys().remove("org_late")).toBe(true);
    expect(await keys().remove("org_late")).toBe(false);
  });

  it("takes the limit from the organization's USD budget in a decision", async () => {
    const ai = createAiPolicy({ policy, pricing });
    const d = (await ai.decide({ claims: { sub: "kp_a", org_code: "org_a" } })) as Allowed;
    expect(orgKeyLimit(d)).toEqual({ limit: 50, limitReset: "monthly" });
  });
});
