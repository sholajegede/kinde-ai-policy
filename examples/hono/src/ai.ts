import { createAiPolicy, definePolicy, type AiPolicy } from "kinde-ai-policy";
import { openrouter } from "kinde-ai-policy/openrouter";
import policy from "../policy.json" with { type: "json" };

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}. See .env.example.`);
  return value;
};

// USD per million tokens, for every model the policy allows. Check your gateway for current prices.
const pricing = {
  "openai/gpt-5-mini": { input: 0.25, output: 2 },
  "anthropic/claude-sonnet-4.5": { input: 3, output: 15 },
};

// Budgets live in this process. With more than one server, pass store: redisStore(...) from "kinde-ai-policy/stores/redis".
export const ai = createAiPolicy({
  policy: definePolicy(policy as AiPolicy),
  issuer: env("KINDE_ISSUER_URL"),
  audience: env("KINDE_AUDIENCE"),
  pricing,
});

export const gateway = openrouter({
  apiKey: env("OPENROUTER_API_KEY"),
  ...(process.env.OPENROUTER_BASE_URL ? { baseUrl: process.env.OPENROUTER_BASE_URL } : {}),
});
