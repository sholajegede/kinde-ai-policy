import type { SettleEvent, Settlement } from "./engine.js";
import { EntitlementsError } from "./errors-kinde.js";
import { kindeManagementClient, type KindeManagementOptions } from "./kinde-management.js";
import type { Allowed } from "./types.js";

export interface KindeMeterOptions extends KindeManagementOptions {
  /** The metered feature's code in Kinde billing, for example `ai_tokens`. */
  featureCode: string;
  /**
   * How much to record for one settled call. Defaults to the tokens it used (input plus output).
   * Return null to record nothing for that call. Kinde records whole units, so the value is rounded up.
   */
  value?: (settlement: Settlement, decision: Allowed) => number | null;
  /** How long an organization's agreement lookup is reused. Defaults to 5 minutes. */
  cacheMs?: number;
}

interface OrganizationBilling {
  billing?: { billing_customer_id?: unknown } | null;
}

interface AgreementsPage {
  agreements?: Array<{ id?: unknown; entitlements?: Array<{ feature_code?: unknown }> }>;
}

/**
 * Reports each settled call to a metered feature in Kinde billing, so Kinde can invoice for what was used.
 * Pass it as `onSettle` to createAiPolicy(). It finds the organization's billing agreement that includes the
 * feature, then records the usage as a delta. Calls without an organization, or with no usage to record, are skipped.
 * The M2M app needs `read:organizations`, `read:billing_agreements` and `create:meter_usage`.
 */
export function kindeMeter(options: KindeMeterOptions): (event: SettleEvent) => Promise<void> {
  const client = kindeManagementClient(options);
  const ttl = options.cacheMs ?? 300_000;
  const agreements = new Map<string, { id: string | null; at: number }>();
  const value =
    options.value ??
    ((s: Settlement) => (s.inputTokens === null || s.outputTokens === null ? null : s.inputTokens + s.outputTokens));

  async function agreementFor(orgCode: string): Promise<string | null> {
    const hit = agreements.get(orgCode);
    if (hit && Date.now() - hit.at < ttl) return hit.id;
    const org = await client.get<OrganizationBilling>(`/api/v1/organization?code=${encodeURIComponent(orgCode)}&expand=billing`);
    const customer = org.billing?.billing_customer_id;
    let id: string | null = null;
    if (typeof customer === "string" && customer !== "") {
      const page = await client.get<AgreementsPage>(`/api/v1/billing/agreements?customer_id=${encodeURIComponent(customer)}`);
      const match = (page.agreements ?? []).find((a) => (a.entitlements ?? []).some((e) => e.feature_code === options.featureCode));
      id = typeof match?.id === "string" ? match.id : null;
    }
    agreements.set(orgCode, { id, at: Date.now() });
    return id;
  }

  return async ({ decision, settlement }) => {
    const org = decision.attribution.org;
    if (!org) return;
    const raw = value(settlement, decision);
    if (raw === null || !Number.isFinite(raw) || raw <= 0) return;
    const agreement = await agreementFor(org);
    if (!agreement) throw new EntitlementsError(`Organization ${org} has no billing agreement that includes the feature ${options.featureCode}.`);
    await client.post("/api/v1/billing/meter_usage", {
      customer_agreement_id: agreement,
      billing_feature_code: options.featureCode,
      meter_value: String(Math.ceil(raw)),
      meter_type_code: "delta",
    });
  };
}
