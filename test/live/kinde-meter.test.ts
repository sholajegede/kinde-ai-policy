import { describe, expect, it } from "vitest";
import { kindeMeter, type Allowed, type Settlement } from "../../src/index.js";

// Records one unit of real metered usage in a Kinde business. This writes to that business's billing.
// KINDE_CONTRACT_ISSUER, KINDE_CONTRACT_M2M_CLIENT_ID, KINDE_CONTRACT_M2M_CLIENT_SECRET, KINDE_CONTRACT_ORG and
// KINDE_METER_FEATURE (a metered feature on that organization's plan). The M2M app needs read:organizations,
// read:billing_agreements and create:meter_usage.
const issuer = process.env.KINDE_CONTRACT_ISSUER;
const clientId = process.env.KINDE_CONTRACT_M2M_CLIENT_ID;
const clientSecret = process.env.KINDE_CONTRACT_M2M_CLIENT_SECRET;
const org = process.env.KINDE_CONTRACT_ORG;
const feature = process.env.KINDE_METER_FEATURE;

describe.skipIf(!issuer || !clientId || !clientSecret || !org || !feature)("Kinde billing meter (live)", () => {
  it("records one unit of usage on the organization's agreement", async () => {
    const report = kindeMeter({ issuer: issuer!, clientId: clientId!, clientSecret: clientSecret!, featureCode: feature!, value: () => 1 });
    const decision = { attribution: { plan: "live", org: org! } } as Allowed;
    const settlement: Settlement = { model: "m", inputTokens: 1, outputTokens: 1, costUsd: null, charged: "actual" };
    await expect(report({ decision, reservationId: "live", settlement })).resolves.toBeUndefined();
    console.log(`Recorded 1 unit of ${feature} for ${org}.`);
  });
});
