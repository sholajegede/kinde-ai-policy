import { describe, expect, it } from "vitest";
import { cloudflare } from "../../src/cloudflare.js";
import { createAiPolicy, definePolicy, type Allowed, type Prepared } from "../../src/index.js";

// Real calls to Cloudflare AI Gateway, with a small Workers AI model and a 16-token cap. Keys come from .env.local.
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const gatewayId = process.env.CLOUDFLARE_GATEWAY_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
const route = process.env.CLOUDFLARE_ROUTE;
const MODEL = process.env.CLOUDFLARE_MODEL ?? "@cf/zai-org/glm-4.7-flash";

async function call(model: string) {
  const policy = definePolicy({ plan: { fallback: "live" }, plans: { live: { models: [model], maxOutputTokens: 16, budgets: [{ scope: "org", tokens: 100_000, period: "day" }] } } });
  const ai = createAiPolicy({ policy });
  const decision = (await ai.decide({ claims: { sub: "kp_live", org_code: "org_live" } })) as Allowed;
  const prepared = (await ai.prepare(decision, { messages: [{ role: "user", content: "Reply with the single word OK." }] }, cloudflare({ accountId: accountId!, apiToken: apiToken!, gatewayId: gatewayId! }))) as Prepared;
  const res = await fetch(prepared.url!, { method: "POST", headers: prepared.headers, body: JSON.stringify(prepared.body) });
  const body = await res.json();
  console.log(`cloudflare ${res.status}:`, JSON.stringify(body).slice(0, 1200));
  const cf: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    if (key.startsWith("cf-")) cf[key] = value;
  });
  console.log("cloudflare response headers:", JSON.stringify(cf));
  expect(res.status, JSON.stringify(body)).toBe(200);
  const settled = await prepared.settle(body, res.headers);
  console.log("cloudflare settled:", JSON.stringify(settled));
  return { res, settled };
}

describe.skipIf(!accountId || !gatewayId || !apiToken)("Cloudflare AI Gateway (live)", () => {
  it("answers a Workers AI model through the gateway within the cap, and settles from the usage", async () => {
    const { settled } = await call(MODEL);
    expect(settled.charged).toBe("actual");
    expect(settled.outputTokens).toBeLessThanOrEqual(16);
  });

  // Reading logs back needs a token with AI Gateway Read. Without it, check the log's metadata in the dashboard instead.
  it("saves the plan, org and user metadata on the gateway's log", async (ctx) => {
    const { res } = await call(MODEL);
    const logId = res.headers.get("cf-aig-log-id");
    console.log("log id:", logId);
    let found: unknown;
    for (let i = 0; i < 10 && !found; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const logs = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai-gateway/gateways/${gatewayId}/logs?per_page=10&order_by=created_at&direction=desc`, {
        headers: { authorization: `Bearer ${apiToken}` },
      });
      const body = (await logs.json()) as { success?: boolean; result?: Array<{ id?: string; metadata?: unknown }>; errors?: unknown };
      if (logs.status === 401 || logs.status === 403) {
        console.log(`logs ${logs.status}: this token cannot read gateway logs, so the metadata check is skipped.`);
        return ctx.skip();
      }
      if (!logs.ok) throw new Error(`Cloudflare's logs API answered ${logs.status}: ${JSON.stringify(body).slice(0, 500)}`);
      found = body.result?.find((l) => (logId ? l.id === logId : true) && JSON.stringify(l.metadata ?? "").includes("org_live"));
    }
    console.log("log metadata:", JSON.stringify(found));
    expect(JSON.stringify(found)).toContain("kp_live");
  });

  it.skipIf(!route)("runs a dynamic route through the compat endpoint", async () => {
    const { settled } = await call(`dynamic/${route}`);
    expect(settled.charged).toBe("actual");
  });
});
