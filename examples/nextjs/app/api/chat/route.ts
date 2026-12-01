import type { ChatRequest } from "kinde-ai-policy";
import { aiPolicy } from "../../../lib/ai";

// An OpenAI-style chat endpoint. The caller sends their Kinde access token as a bearer token.
// For calls from your own pages, read it from the session instead:
// const token = await getKindeServerSession().getAccessTokenRaw();
export async function POST(request: Request) {
  const { ai, gateway } = aiPolicy();
  const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? null;
  const body = (await request.json().catch(() => null)) as ChatRequest | null;
  if (!body || typeof body !== "object") return Response.json({ error: { type: "invalid_request", message: "Send a JSON chat request." } }, { status: 400 });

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
  return Response.json(result);
}
