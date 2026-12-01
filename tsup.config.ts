import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      "openai-compatible": "src/openai-compatible.ts",
      openrouter: "src/openrouter.ts",
      "openrouter-keys": "src/openrouter-keys.ts",
      vercel: "src/vercel.ts",
      "ai-sdk": "src/ai-sdk.ts",
      litellm: "src/litellm.ts",
      portkey: "src/portkey.ts",
      cloudflare: "src/cloudflare.ts",
      "stores/redis": "src/stores/redis.ts",
      "stores/upstash": "src/stores/upstash.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    target: "node20",
    sourcemap: true,
    external: ["jose", "ai"],
  },
  {
    // The command line tool. ESM only, since it is run, not imported.
    entry: { cli: "src/bin.ts" },
    format: ["esm"],
    target: "node20",
    sourcemap: true,
    external: ["jose", "ai"],
    banner: { js: "#!/usr/bin/env node" },
  },
]);
