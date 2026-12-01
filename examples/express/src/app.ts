import express, { type Response as ExpressResponse } from "express";
import type { ChatRequest } from "kinde-ai-policy";
import { ai, gateway } from "./ai.js";

export const app = express();
app.use(express.json());

/** Sends a web Response, such as the one ai.toResponse() builds, through Express. */
async function send(res: ExpressResponse, response: Response) {
  response.headers.forEach((value, name) => res.setHeader(name, value));
  res.status(response.status).send(await response.text());
}

// An OpenAI-style chat endpoint. The caller sends their Kinde access token as a bearer token.
app.post("/api/chat", async (req, res) => {
  const token = req.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  const body = req.body as ChatRequest | undefined;
  if (!body || typeof body !== "object") return void res.status(400).json({ error: { type: "invalid_request", message: "Send a JSON chat request." } });

  // Which models, output limit and budgets this caller gets, from their Kinde token.
  const decision = await ai.decide({ token }, body.model ? { model: body.model } : {});
  if (!decision.allowed) return send(res, ai.toResponse(decision));

  // Reserves the worst case against every budget, and builds the gateway request.
  // This example does not stream, so the response carries the usage to settle with.
  const call = await ai.prepare(decision, { ...body, stream: false }, gateway);
  if (!call.allowed) return send(res, ai.toResponse(call));

  let upstream: Response;
  try {
    upstream = await fetch(call.url!, { method: "POST", headers: call.headers, body: JSON.stringify(call.body) });
  } catch (error) {
    await call.release();
    throw error;
  }
  if (!upstream.ok) {
    await call.release();
    return void res.status(upstream.status).type("application/json").send(await upstream.text());
  }
  const result = await upstream.json();
  // Charges what the call used, or the cost the gateway reported, and returns the rest of the reservation.
  await call.settle(result, upstream.headers);
  res.json(result);
});
