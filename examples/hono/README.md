# kinde-ai-policy with Hono

A chat endpoint for Hono that gives each caller the AI models, output limit and budgets their Kinde plan allows. The caller sends their Kinde access token, and the endpoint:

1. Verifies the token against your Kinde keys and decides what the caller gets from their plan, with `ai.decide()`.
2. Refuses the call with the right status when the plan does not allow it, such as 403 for a model outside the plan or 429 for a spent budget.
3. Reserves the worst-case cost against every budget and builds the OpenRouter request with the plan's model, fallbacks and output limit, with `ai.prepare()`.
4. Calls OpenRouter, then charges the cost OpenRouter reports with `call.settle()`, or returns the whole reservation if the call failed.

The policy is in `policy.json`: a free plan with one small model and a $2 monthly budget per organization, and a pro plan with a larger model, a fallback, and organization and user budgets. A caller is on pro when their Kinde feature flag `plan` is `pro`, and on free otherwise.

## Run it

```bash
npm install
cp .env.example .env
```

Fill in `.env`:

- `KINDE_ISSUER_URL`: your Kinde domain, for example `https://yourbusiness.kinde.com`.
- `KINDE_AUDIENCE`: the audience of an API you registered in Kinde, so your access tokens carry it.
- `OPENROUTER_API_KEY`: an OpenRouter key.

Then start it and send a chat request with a Kinde access token:

```bash
npm run dev
curl http://localhost:3000/api/chat \
  -H "Authorization: Bearer $KINDE_ACCESS_TOKEN" \
  -H "content-type: application/json" \
  -d '{"messages":[{"role":"user","content":"Hello"}]}'
```

`npm run check-policy` checks `policy.json` with `kinde-ai-policy check`.

## Notes

- The endpoint is in `src/app.ts`, kinde-ai-policy is set up in `src/ai.ts`, and `src/index.ts` serves the app on Node with `@hono/node-server`. The same `app` runs on any runtime Hono supports.
- The endpoint does not stream. Budgets are kept in memory, so with more than one server pass `store: redisStore(...)` from `kinde-ai-policy/stores/redis`, or `upstashStore(...)` on edge runtimes.
