import { Hono } from "hono";
import type { ChatRequest } from "kinde-ai-policy";
import { ai, gateway } from "./ai.js";

export const app = new Hono();

// An OpenAI-style chat endpoint. The caller sends their Kinde access token as a bearer token.
app.post("/api/chat", async (c) => {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  const body = await c.req.json<ChatRequest>().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: { type: "invalid_request", message: "Send a JSON chat request." } }, 400);

  // Which models, output limit and budgets this caller gets, from their Kinde token.
  const decision = await ai.decide({ token }, body.model ? { model: body.model } : {});
  if (!decision.allowed) return ai.toResponse(decision);

  // Reserves the worst case against every budget, and builds the gateway request.
  // This example does not stream, so the response carries the usage to settle with.
  const call = await ai.prepare(decision, { ...body, stream: false }, gateway);
  if (!call.allowed) return ai.toResponse(call);

  let upstream: Response;
  try {
    upstream = await fetch(call.url!, { method: "POST", headers: call.headers, body: JSON.stringify(call.body) });
  } catch (error) {
    await call.release();
    throw error;
  }
  if (!upstream.ok) {
    await call.release();
    return new Response(await upstream.text(), { status: upstream.status, headers: { "content-type": "application/json" } });
  }
  const result = await upstream.json();
  // Charges what the call used, or the cost the gateway reported, and returns the rest of the reservation.
  await call.settle(result, upstream.headers);
  return c.json(result);
});
