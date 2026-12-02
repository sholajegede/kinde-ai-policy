# Changelog

## 1.0.0

- The API is stable. From this release, breaking changes come only in a new major version. The README's Stability section lists what that covers, and what can still change in a minor release.
- `kindeAccountApi()` and Cloudflare `dynamic/<route>` models are marked experimental, because neither has been tested against the real service yet. The README said the Cloudflare adapter's dynamic routes were tested live, but only plain models were.
- Add the `OpenRouterKeys` and `KeyLimit` types, so the value `openrouterKeys()` returns has a name.
- The command's `bin` path no longer starts with `./`, which npm corrected with a warning when 0.9.0 was published.
- Add a test that fails when an export, entry point or denial status changes, so the 1.x API cannot change by accident.
- The LiteLLM tests pass against LiteLLM 1.111.1. LiteLLM 1.112.0 answered 500 to a plain chat request sent with curl, without this package, on Python 3.10, so it was not used.
- Remove `runCli()` from the README and the 0.9.0 entry here. It was named there but never exported, and the command is the supported way to run it.

## 0.9.0

- Add the `kinde-ai-policy` command. `check <policy>` finds every problem in a policy file, warns about a plan with no budget, an agent model that no plan allows and USD budgets with no prices to check, and checks prices with `--pricing`. It exits 1 when the policy has a problem, for CI and coding agents.
- `explain <policy> --token <jwt>` shows each step of the decision for one token and what the caller may use, and exits 1 when the call is denied. It verifies the token with `--issuer` and `--audience`, and otherwise decodes it and says the token was not verified. It also takes `--claims`, an agent acting for a user, a model and output limit, Kinde billing values with `--billing-plan` and `--entitlement`, and `--json`.
- Add examples for Next.js, Hono and Express in `examples/`. Each is a chat endpoint that decides from the caller's Kinde token, calls OpenRouter and charges the reported cost to the caller's budgets. The test suite runs all three against kinde-testkit's issuer over HTTP.

## 0.8.0

- Add the `onSettle` option, called once after each call is settled with the decision and what the call used. A failure there goes to `onSettleError` and never undoes the budget charge.
- Add `kindeMeter()`, which reports each settled call to a metered feature in Kinde billing. It finds the organization's agreement that includes the feature and records the usage with `meter_type_code: "delta"`, since Kinde's default replaces the running total. The value defaults to the tokens used and can be anything with `value`.
- Add `kinde-ai-policy/openrouter-keys`. `openrouterKeys()` keeps one OpenRouter key per Kinde organization with OpenRouter's spending limit set from the plan, and `orgKeyLimit()` gives that limit from a decision.
- Add `kindeManagementClient()`, the Kinde Management API client that `kindeManagementApi()` and `kindeMeter()` share. Management API errors now name the method and include Kinde's own error, such as a missing scope.

## 0.7.0

- An AI agent can act for a signed-in user with `decide({ token: agentToken, actingFor: { token: userToken } })`. Both tokens are verified. The agent works inside the user's plan, with the models both may use, the lower of the two output limits, and every budget of both, so each call is charged to the user, the agent and the organization.
- An agent app tied to one organization can only act for users signed in to that organization. One that is not tied to an organization works in the user's organization.
- Add `actForUsers` to agent policies, to stop an agent acting for users, and the `invalid_delegation` denial (403).
- An allowed decision for an agent acting for a user has `actingFor`, and its attribution names both the user and the agent.

## 0.6.0

- Add `redisStore()` in `kinde-ai-policy/stores/redis`, which keeps budgets in Redis so every server counts against the same limits. It takes an ioredis or node-redis client, or a `send` function for any other client.
- Add `upstashStore()` in `kinde-ai-policy/stores/upstash`, which runs the same store over Upstash's REST API for edge runtimes and serverless functions.
- Every operation is one Lua script, run with `EVALSHA` and loaded again with `EVAL` if Redis has forgotten it, so reserve, settle, release and usage reads are each atomic. Amounts stay exact above 2^31. Keys expire a day after their period ends, and all keys share one Redis Cluster hash tag.
- `npm run test:redis` runs the stores against a real Redis server. `npm run test:gateways` now runs only the LiteLLM and Portkey tests.

## 0.5.0

- Add `kinde-ai-policy/cloudflare` for Cloudflare AI Gateway. Models go to Cloudflare's OpenAI-compatible REST endpoint through your gateway, and `dynamic/<route>` models go to the gateway's `/compat` endpoint, where dynamic routes run.
- The adapter sends `plan`, `org` and `user` or `agent` in `cf-aig-metadata`, for dynamic routes, spend limits and the gateway's logs. Cloudflare has no per-request fallback field, so fallbacks belong in a dynamic route.
- Fix: with a `now` option and no `store`, the default in-memory store now uses that clock too. Before, it used the real clock, so it could drop a counter whose period had ended in real time but not by the injected clock.
- `npm run test:live` includes a Cloudflare test that calls a Workers AI model through your gateway, with keys from `.env.local`.

## 0.4.0

- Add `kinde-ai-policy/litellm` for the LiteLLM proxy. It sends fallbacks in the `fallbacks` body field, the user in `user`, and `plan:`, `org:` and `agent:` in `metadata.tags`, and settles the cost LiteLLM reports in the `x-litellm-response-cost` header.
- Add `kinde-ai-policy/portkey` for Portkey, hosted or open source. With `target`, it sends the model and its fallbacks as a fallback config in `x-portkey-config`, one target per model, and it sends `_user`, plan, org and agent in `x-portkey-metadata`.
- `settle()` from `prepare()` accepts the response headers as a second argument, and `GatewayAdapter.readUsage()` receives them, for gateways that report cost in a header.
- `npm run test:gateways` runs both adapters against a real LiteLLM proxy and Portkey's open-source gateway, each in front of a local provider that fails on purpose to prove fallbacks.

## 0.3.0

- Add `kinde-ai-policy/openrouter`. It sends the decision's fallbacks in OpenRouter's `models` field, turns on usage accounting so `settle()` charges the cost OpenRouter reports, and can send app attribution headers.
- Add `kinde-ai-policy/vercel` for Vercel AI Gateway. It sends fallbacks in `providerOptions.gateway`, keeps the caller's own gateway options, and settles the total Vercel debited (`gatewayCost`) and the model it routed to. The user and reporting tags are opt-in with `sendUser` and `sendTags`, because Vercel charges for each reporting value.
- Add `kinde-ai-policy/ai-sdk`, language model middleware for the AI SDK. It refuses a model the decision does not allow, caps `maxOutputTokens`, reserves budget, and settles from the call's usage for `generateText` and `streamText`, or returns the reservation if the call fails. Refusals throw `PolicyDeniedError`. With `gateway: "vercel"` it sends the fallbacks, and the user and tags when asked. It supports AI SDK 7, and AI SDK 6 with `specificationVersion: "v3"`.
- Add `ai.reserve()`, which reserves budget for a call you make yourself. `prepare()` and the middleware are built on it.
- A cost the gateway reports is now rounded up to the next millionth of a dollar, not to the nearest, so small calls are never undercharged.
- `readOpenAIUsage()` also reads Vercel AI Gateway's metadata on the message.
- Live tests in `npm run test:live` call OpenRouter and Vercel AI Gateway with keys from `.env.local`.

## 0.2.0

- Read the caller's plan and limits from Kinde billing. `plan.from` accepts `{ billing: true }`, and the new `entitlements` section maps a Kinde feature code to `maxOutputTokens` or a budget, such as `budgets.org.usd.month`.
- Add `kindeManagementApi()`, which reads an organization's plan from its billing agreements and its limits from the billing customer's entitlements, through Kinde's Management API with an M2M app. It works for user tokens and M2M agents, follows every page, and reuses its M2M token.
- Add `kindeAccountApi()`, which reads plans billed to individual users from Kinde's Account API with the user's access token.
- `createAiPolicy()` takes the source in `entitlements`, and refuses a policy that reads billing without one.
- Kinde's unlimited value, `2147483647`, removes a budget or keeps the plan's output limit. A feature with no limit keeps the plan's value.
- Lookups are cached per caller for `entitlementsCacheMs` (60 seconds), and parallel calls share one request. While Kinde cannot be reached, the last answer is used for `entitlementsMaxStaleMs` (1 hour). After that the call is denied with the new `entitlements_unavailable` reason and status 503.
- The new `properties` section maps a Kinde organization, user or application property to a limit in the same way.
- `decide({ claims, token })` uses the verified claims for identity and the token for the Account API.
- Add `npm run test:contract`, read-only checks of both billing APIs against a real Kinde business, and `test/contract/sign-in.mjs`, which signs in a user to get the token they need.

## 0.1.0

- First release. `createAiPolicy()` decides which models, fallbacks, output limit and budgets a Kinde caller gets, and `prepare()` turns the decision into a gateway request.
- Verifies Kinde access tokens against the issuer's JWKS, with RS256, issuer and audience checks. `decide({ claims })` accepts claims your framework already verified.
- `principalFromClaims()` reads Kinde user tokens and M2M tokens, including roles, permissions, feature flags and organization, user and application properties.
- `definePolicy()` checks a JSON policy and lists every problem at once: plans from feature flags, properties or claims with a fallback plan, grants by permission, role or feature flag, and agent policies for M2M clients.
- Budgets per organization, user and agent, in USD, tokens or both, by UTC day, week or month. `prepare()` reserves the worst case across the fallback chain on every budget at once, `settle()` charges the real usage or the gateway's reported cost, and `release()` returns the reservation.
- `memoryStore()` keeps budgets in the process. Unsettled reservations free themselves after `reservationTtlMs`.
- `explain()` lists each step of a decision. `toResponse()` turns a denial into a JSON response with its status and a `Retry-After` header.
- `kinde-ai-policy/openai-compatible` sends the decision to any OpenAI-compatible endpoint, including streams, and reads usage back.
