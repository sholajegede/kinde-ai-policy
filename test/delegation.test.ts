import { describe, expect, it } from "vitest";
import { createAiPolicy, definePolicy, memoryStore, type Allowed, type Prepared } from "../src/index.js";
import { openaiCompatible } from "../src/openai-compatible.js";
import { AUDIENCE, ISSUER, MINI, OPUS, pricing, SONNET, testkit, userToken } from "./fixtures.js";

// An AI agent (an M2M app in Kinde) acting for a signed-in user. Both tokens are signed by kinde-testkit.
const policy = definePolicy({
  plan: { from: [{ flag: "plan" }], fallback: "free" },
  plans: {
    free: { models: [MINI], maxOutputTokens: 1024, budgets: [{ scope: "org", usd: 2, period: "month" }] },
    pro: {
      models: [SONNET, MINI, OPUS],
      fallbacks: [MINI],
      maxOutputTokens: 8192,
      budgets: [
        { scope: "org", usd: 100, period: "month" },
        { scope: "user", tokens: 5000, period: "day" },
      ],
    },
  },
  agents: {
    default: { models: [SONNET, MINI], maxOutputTokens: 2048, budgets: [{ scope: "agent", tokens: 3000, period: "day" }] },
    clients: { reporting_bot: { actForUsers: false } },
  },
});

function engine() {
  const store = memoryStore();
  return { store, ai: createAiPolicy({ policy, issuer: ISSUER, audience: AUDIENCE, jwks: testkit.jwks(), pricing, store }) };
}
const agentToken = (clientId = "support_agent", org: string | undefined = "org_acme") =>
  testkit.m2mToken({ clientId, ...(org ? { organizationCode: org } : {}) });
const proUser = () => userToken({ plan: "pro" });

describe("an agent acting for a user", () => {
  it("gets the models both may use, the lower output limit, and the budgets of both", async () => {
    const { ai } = engine();
    const { decision, steps } = await ai.explain({ token: await agentToken(), actingFor: { token: await proUser() } });
    const d = decision as Allowed;
    expect(d).toMatchObject({
      allowed: true,
      principal: { type: "machine", subject: "support_agent", orgCode: "org_acme" },
      actingFor: { subject: "kp_alice", orgCode: "org_acme" },
      plan: "pro",
      model: SONNET,
      models: [SONNET, MINI],
      fallbacks: [MINI],
      maxOutputTokens: 2048,
      attribution: { plan: "pro", org: "org_acme", user: "kp_alice", agent: "support_agent" },
    });
    expect(d.budgets.map((b) => `${b.scope}:${b.id}:${b.unit}`)).toEqual(["org:org_acme:usd", "user:kp_alice:tokens", "agent:support_agent:tokens"]);
    expect(steps[0]).toBe("Agent support_agent is acting for user kp_alice in org_acme.");
    expect(steps).toContain('Agent: Plan "pro" is the user\'s plan.');
    expect(steps.at(-1)).toBe(`Allowed ${SONNET} for agent support_agent acting for kp_alice.`);
  });

  it("refuses a model only one of them may use", async () => {
    const { ai } = engine();
    const d = await ai.decide({ token: await agentToken(), actingFor: { token: await proUser() } }, { model: OPUS });
    expect(d).toMatchObject({ allowed: false, reason: "model_not_allowed", status: 403 });
  });

  it("charges every call to the user, the agent and the organization", async () => {
    const { ai, store } = engine();
    const d = (await ai.decide({ token: await agentToken(), actingFor: { token: await proUser() } })) as Allowed;
    const call = (await ai.prepare(d, { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, openaiCompatible())) as Prepared;
    await call.settle({ model: SONNET, usage: { prompt_tokens: 40, completion_tokens: 60 } });
    const usage = await store.usage(d.budgets.map((b) => b.key));
    expect(Object.values(usage).map((u) => u.used)).toEqual([40 * 3 + 60 * 15, 100, 100]);
  });

  it("stops when either side's budget runs out", async () => {
    const { ai } = engine();
    const user = await proUser();
    const d = (await ai.decide({ token: await agentToken(), actingFor: { token: user } })) as Allowed;
    // The agent's 3000-token daily budget runs out before the user's 5000.
    for (let i = 0; i < 3; i++) {
      const c = (await ai.prepare(d, { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, openaiCompatible())) as Prepared;
      await c.settle({ usage: { prompt_tokens: 0, completion_tokens: 1000 } });
    }
    const denied = await ai.decide({ token: await agentToken(), actingFor: { token: user } });
    expect(denied).toMatchObject({ allowed: false, reason: "budget_exhausted", detail: expect.stringContaining("agent") });
    // The same user, acting alone, still has budget.
    expect(await ai.decide({ token: user })).toMatchObject({ allowed: true });
    // Another agent acting for the same user still has its own budget, and shares the user's.
    expect(await ai.decide({ token: await agentToken("triage_bot"), actingFor: { token: user } })).toMatchObject({ allowed: true, budgets: [{}, { remaining: 2000 }, { remaining: 3000 }] });
  });

  it("lets an agent app that is not tied to one organization work in the user's organization", async () => {
    const { ai } = engine();
    const d = await ai.decide({ token: await agentToken("global_agent", undefined), actingFor: { token: await proUser() } });
    expect(d).toMatchObject({ allowed: true, principal: { orgCode: "org_acme" }, actingFor: { orgCode: "org_acme" } });
  });

  it("refuses an agent from another organization", async () => {
    const { ai } = engine();
    const d = await ai.decide({ token: await agentToken("support_agent", "org_globex"), actingFor: { token: await proUser() } });
    expect(d).toMatchObject({ allowed: false, reason: "invalid_delegation", detail: "Agent support_agent belongs to org_globex, and the user is signed in to org_acme." });
  });

  it("refuses an agent the policy does not let act for users", async () => {
    const { ai } = engine();
    expect(await ai.decide({ token: await agentToken("reporting_bot"), actingFor: { token: await proUser() } })).toMatchObject({ reason: "invalid_delegation" });
  });

  it("refuses the tokens the wrong way round", async () => {
    const { ai } = engine();
    expect(await ai.decide({ token: await proUser(), actingFor: { token: await agentToken() } })).toMatchObject({ reason: "invalid_delegation" });
    expect(await ai.decide({ token: await agentToken(), actingFor: { token: await agentToken("other") } })).toMatchObject({ reason: "invalid_delegation" });
  });

  it("refuses when either token does not verify", async () => {
    const { ai } = engine();
    const expired = await testkit.token({ subject: "kp_alice", organizationCode: "org_acme", invalid: "expired" });
    expect(await ai.decide({ token: await agentToken(), actingFor: { token: expired } })).toMatchObject({ reason: "unauthenticated", detail: expect.stringMatching(/^User: /) });
    expect(await ai.decide({ token: null, actingFor: { token: await proUser() } })).toMatchObject({ reason: "unauthenticated", detail: expect.stringMatching(/^Agent: /) });
  });

  it("refuses delegation when the policy has no agents section", async () => {
    const ai = createAiPolicy({ policy: definePolicy({ plan: { fallback: "p" }, plans: { p: { models: [MINI], maxOutputTokens: 10 } } }), issuer: ISSUER, audience: AUDIENCE, jwks: testkit.jwks() });
    expect(await ai.decide({ token: await agentToken(), actingFor: { token: await proUser() } })).toMatchObject({ reason: "agent_not_allowed" });
  });
});
