# Examples

The same chat endpoint in three frameworks. Each one decides what a caller gets from their Kinde access token with kinde-ai-policy, calls OpenRouter with the plan's model, fallbacks and output limit, and charges the cost OpenRouter reports to the caller's budgets.

- [Next.js](nextjs): a route handler in `app/api/chat/route.ts`.
- [Hono](hono): an app served on Node with `@hono/node-server`.
- [Express](express): an Express 5 app.

Each folder installs kinde-ai-policy from npm and runs on its own. The package's test suite runs all three end to end against a kinde-testkit issuer and a local OpenAI-compatible provider.
