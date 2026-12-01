import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { startKindeTestkit, type RunningKindeTestkit } from "kinde-testkit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AiPolicyEngine } from "../src/index.js";
import { startUpstream } from "./local/upstream.js";

// Each example runs end to end: a real Kinde-style issuer from kinde-testkit serves the signing keys over HTTP,
// the example verifies the token against them, and calls a local OpenAI-compatible provider in place of OpenRouter.
const AUDIENCE = "https://api.acme.test";
let issuer: RunningKindeTestkit;
let upstream: Awaited<ReturnType<typeof startUpstream>>;
const servers: Server[] = [];

type Post = (body: unknown, token?: string | null) => Promise<Response>;
const targets: Record<string, Post> = {};
const engines: Record<string, AiPolicyEngine> = {};

const json = (body: unknown, token?: string | null): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

beforeAll(async () => {
  issuer = await startKindeTestkit({ audience: AUDIENCE, port: 0 });
  upstream = await startUpstream();
  process.env.KINDE_ISSUER_URL = issuer.issuer;
  process.env.KINDE_AUDIENCE = AUDIENCE;
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  process.env.OPENROUTER_BASE_URL = upstream.url;

  const listen = async (server: Server) => {
    servers.push(server);
    if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/chat`;
  };

  const { serve } = await import("@hono/node-server");
  const hono = await import("../examples/hono/src/app.js");
  const honoUrl = await listen(serve({ fetch: hono.app.fetch, port: 0, hostname: "127.0.0.1" }) as Server);
  targets.hono = (body, token) => fetch(honoUrl, json(body, token));
  engines.hono = (await import("../examples/hono/src/ai.js")).ai;

  const express = await import("../examples/express/src/app.js");
  const expressUrl = await listen(express.app.listen(0, "127.0.0.1"));
  targets.express = (body, token) => fetch(expressUrl, json(body, token));
  engines.express = (await import("../examples/express/src/ai.js")).ai;

  // Next.js calls the route's POST with a web Request, so the test does the same.
  const next = await import("../examples/nextjs/app/api/chat/route.js");
  targets.nextjs = (body, token) => next.POST(new Request("http://localhost/api/chat", json(body, token)));
  engines.nextjs = (await import("../examples/nextjs/lib/ai.js")).aiPolicy().ai;
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
  await upstream?.close();
  await issuer?.close();
});

const token = (sub: string, plan?: string) =>
  issuer.testkit.token({ subject: sub, organizationCode: `org_${sub}`, ...(plan ? { featureFlags: { plan: { t: "s", v: plan } } } : {}) });
const messages = [{ role: "user", content: "Say OK" }];

describe.each(["hono", "express", "nextjs"])("the %s example", (name) => {
  const post: Post = (body, t) => targets[name]!(body, t);
  const last = () => upstream.requests.at(-1)!;

  it("sends a free caller to the free model with the free limit", async () => {
    const res = await post({ messages }, await token(`${name}_free`));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]!.message.content).toBe("OK");
    expect(last().path).toBe("/v1/chat/completions");
    expect(last().headers.authorization).toBe("Bearer sk-or-test");
    expect(last().body).toMatchObject({ model: "openai/gpt-5-mini", max_tokens: 1024, stream: false, user: `${name}_free`, usage: { include: true } });
    expect(last().body).not.toHaveProperty("models");
  });

  it("gives a pro caller the model they ask for, with the plan's fallback", async () => {
    const res = await post({ model: "anthropic/claude-sonnet-4.5", messages, max_tokens: 50_000 }, await token(`${name}_pro`, "pro"));
    expect(res.status).toBe(200);
    expect(last().body).toMatchObject({ model: "anthropic/claude-sonnet-4.5", models: ["openai/gpt-5-mini"], max_tokens: 8192 });
  });

  it("charges what the call used to the caller's budgets", async () => {
    const t = await token(`${name}_spend`, "pro");
    const ai = engines[name]!;
    const before = await ai.decide({ token: t });
    if (!before.allowed) throw new Error(before.detail);
    expect((await post({ model: "openai/gpt-5-mini", messages }, t)).status).toBe(200);
    const after = await ai.decide({ token: t });
    if (!after.allowed) throw new Error(after.detail);
    // The local provider reports 20 input and 5 output tokens: 20 x $0.25 + 5 x $2 per million is $0.000015.
    for (const scope of ["org", "user"]) {
      const was = before.budgets.find((b) => b.scope === scope)!.remaining;
      const now = after.budgets.find((b) => b.scope === scope)!.remaining;
      expect(was - now).toBeCloseTo(0.000015, 9);
    }
  });

  it("refuses a model the caller's plan does not include, before calling the gateway", async () => {
    const sent = upstream.requests.length;
    const res = await post({ model: "anthropic/claude-sonnet-4.5", messages }, await token(`${name}_free2`));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { type: "model_not_allowed" } });
    expect(upstream.requests.length).toBe(sent);
  });

  it("refuses a missing or forged token with 401", async () => {
    expect((await post({ messages })).status).toBe(401);
    const forged = (await token(`${name}_forged`, "pro")).replace(/.{8}$/, "AAAAAAAA");
    const res = await post({ messages }, forged);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { type: "unauthenticated" } });
  });

  it("refuses a body that is not JSON with 400", async () => {
    expect((await post("not json", await token(`${name}_bad`))).status).toBe(400);
  });
});
