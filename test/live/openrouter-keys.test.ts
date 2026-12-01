import { describe, expect, it } from "vitest";
import { openrouterKeys } from "../../src/openrouter-keys.js";

// Creates a real OpenRouter API key with a $0.01 limit, updates its limit, then deletes it.
// OPENROUTER_MANAGEMENT_KEY is an OpenRouter management key, from openrouter.ai/settings/management-keys.
const managementKey = process.env.OPENROUTER_MANAGEMENT_KEY;

describe.skipIf(!managementKey)("OpenRouter per-organization keys (live)", () => {
  it("creates an organization's key, updates its limit, and deletes it", async () => {
    const keys = openrouterKeys({ managementKey: managementKey!, namePrefix: "kinde-ai-policy-test" });
    const org = `org_live_${Date.now()}`;
    try {
      const created = await keys.ensure(org, { limit: 0.01, limitReset: "monthly" });
      console.log("created:", JSON.stringify({ ...created, key: created.key ? `${created.key.slice(0, 12)}...` : undefined }));
      expect(created).toMatchObject({ name: `kinde-ai-policy-test:${org}`, limit: 0.01, limitReset: "monthly", created: true });
      expect(created.key).toMatch(/^sk-or-/);
      const updated = await keys.ensure(org, { limit: 0.02, limitReset: "daily" });
      expect(updated).toMatchObject({ hash: created.hash, limit: 0.02, limitReset: "daily", created: false });
      const again = await keys.ensure(org, { limit: 0.02, limitReset: "daily" });
      expect(again).toMatchObject({ hash: created.hash, created: false });
    } finally {
      expect(await keys.remove(org)).toBe(true);
    }
  });
});
