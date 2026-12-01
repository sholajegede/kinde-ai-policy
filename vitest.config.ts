import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Live and contract tests read their keys from .env.local, which is never committed. Shell variables win.
function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const env: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    const value = match[2]!.replace(/^(['"])(.*)\1$/, "$2");
    if (value !== "") env[match[1]!] = value;
  }
  return env;
}

const src = fileURLToPath(new URL("./src/", import.meta.url));

export default defineConfig({
  // The examples import kinde-ai-policy by name, as an app would. Here that name is this package's source.
  resolve: {
    alias: [
      { find: /^kinde-ai-policy$/, replacement: `${src}index.ts` },
      { find: /^kinde-ai-policy\/(.+)$/, replacement: `${src}$1.ts` },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 60000,
    env: { ...readEnvFile(".env.local"), ...(process.env as Record<string, string>) },
  },
});
