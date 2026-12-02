import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as aiSdk from "../src/ai-sdk.js";
import * as cloudflare from "../src/cloudflare.js";
import * as index from "../src/index.js";
import * as litellm from "../src/litellm.js";
import * as openaiCompatible from "../src/openai-compatible.js";
import * as openrouter from "../src/openrouter.js";
import * as openrouterKeys from "../src/openrouter-keys.js";
import * as portkey from "../src/portkey.js";
import * as redis from "../src/stores/redis.js";
import * as upstash from "../src/stores/upstash.js";
import * as vercel from "../src/vercel.js";

const modules: Record<string, Record<string, unknown>> = {
  ".": index,
  "./openai-compatible": openaiCompatible,
  "./openrouter": openrouter,
  "./openrouter-keys": openrouterKeys,
  "./vercel": vercel,
  "./ai-sdk": aiSdk,
  "./litellm": litellm,
  "./portkey": portkey,
  "./cloudflare": cloudflare,
  "./stores/redis": redis,
  "./stores/upstash": upstash,
};

// The 1.x API. A failure here means an export was added, renamed or removed: renames and removals need a major version.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { exports: Record<string, unknown>; bin: Record<string, string> };

const runtime: Record<string, string[]> = {
  ".": [
    "EntitlementsError",
    "KINDE_UNLIMITED",
    "PolicyConfigError",
    "chatCompletionsAdapter",
    "costMicros",
    "createAiPolicy",
    "createVerifier",
    "definePolicy",
    "estimateInputTokens",
    "kindeAccountApi",
    "kindeManagementApi",
    "kindeManagementClient",
    "kindeMeter",
    "memoryStore",
    "periodWindow",
    "principalFromClaims",
    "readOpenAIUsage",
    "validatePolicy",
  ],
  "./openai-compatible": ["openaiCompatible", "readOpenAIUsage"],
  "./openrouter": ["openrouter"],
  "./openrouter-keys": ["openrouterKeys", "orgKeyLimit"],
  "./vercel": ["vercelGateway"],
  "./ai-sdk": ["PolicyDeniedError", "aiPolicyMiddleware", "usageFromAiSdk"],
  "./litellm": ["litellm"],
  "./portkey": ["portkey"],
  "./cloudflare": ["cloudflare"],
  "./stores/redis": ["redisStore"],
  "./stores/upstash": ["upstashStore"],
};

describe("the 1.x API", () => {
  it("has the same entry points", () => {
    expect(Object.keys(pkg.exports).sort()).toEqual([...Object.keys(runtime), "./package.json"].sort());
    expect(pkg.bin).toEqual({ "kinde-ai-policy": "dist/cli.js" });
  });

  it.each(Object.entries(runtime))("exports the same names from %s", (entry, names) => {
    expect(Object.keys(modules[entry]!).sort()).toEqual([...names].sort());
  });

  it("keeps denial reasons and their statuses", async () => {
    const { createAiPolicy, definePolicy } = index;
    const ai = createAiPolicy({ policy: definePolicy({ plan: { fallback: "p" }, plans: { p: { models: ["m"], maxOutputTokens: 1 } } }) });
    expect(await ai.decide({ token: null })).toMatchObject({ reason: "unauthenticated", status: 401 });
    expect(await ai.decide({ claims: { sub: "kp_1" } })).toMatchObject({ reason: "no_organization", status: 403 });
    expect(await ai.decide({ claims: { sub: "kp_1", org_code: "org_1" } }, { model: "x" })).toMatchObject({ reason: "model_not_allowed", status: 403 });
  });
});
