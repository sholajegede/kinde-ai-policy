import type { Allowed, Period } from "./types.js";

export interface OpenRouterKeysOptions {
  /** An OpenRouter management key, which can create and update API keys. */
  managementKey: string;
  /** Prefix of the key names this package manages. Defaults to `kinde-ai-policy`. */
  namePrefix?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

export interface OrgKey {
  /** OpenRouter's ID for the key, used to update or delete it. */
  hash: string;
  name: string;
  /** The usable key. OpenRouter returns it only when the key is created, so store it then. */
  key?: string;
  limit: number | null;
  limitReset: "daily" | "weekly" | "monthly" | null;
  created: boolean;
}

/** An OpenRouter key limit in USD, and how often OpenRouter resets it. */
export interface KeyLimit {
  limit: number | null;
  limitReset: "daily" | "weekly" | "monthly" | null;
}

export interface OpenRouterKeys {
  /** The name of the organization's key: `<namePrefix>:<orgCode>`. */
  nameFor(orgCode: string): string;
  /** Creates the organization's key, or updates its limit to match. Store `key` when `created` is true. */
  ensure(orgCode: string, limit: KeyLimit): Promise<OrgKey>;
  /** Turns the organization's key off or back on, for example when its plan ends. */
  setDisabled(orgCode: string, disabled: boolean): Promise<void>;
  /** Deletes the organization's key. Returns false when there was none. */
  remove(orgCode: string): Promise<boolean>;
}

interface KeyRecord {
  hash?: string;
  name?: string;
  limit?: number | null;
  limit_reset?: string | null;
}

const RESET: Record<Period, "daily" | "weekly" | "monthly"> = { day: "daily", week: "weekly", month: "monthly" };

/** The organization's USD budget in a decision, as an OpenRouter key limit. Null when the decision has none. */
export function orgKeyLimit(decision: Allowed): { limit: number; limitReset: "daily" | "weekly" | "monthly" } | null {
  const order: Period[] = ["month", "week", "day"];
  const budget = decision.budgets.filter((b) => b.scope === "org" && b.unit === "usd").sort((a, b) => order.indexOf(a.period) - order.indexOf(b.period))[0];
  return budget ? { limit: budget.limit, limitReset: RESET[budget.period] } : null;
}

/**
 * Keeps one OpenRouter API key per Kinde organization, with OpenRouter's own spending limit set from the plan,
 * so OpenRouter also refuses calls once the organization's budget is spent. The package's own budgets still apply.
 */
export function openrouterKeys(options: OpenRouterKeysOptions): OpenRouterKeys {
  const base = (options.baseUrl ?? "https://openrouter.ai/api/v1").replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  const prefix = options.namePrefix ?? "kinde-ai-policy";
  const nameFor = (orgCode: string) => `${prefix}:${orgCode}`;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await doFetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${options.managementKey}`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!res.ok) throw new Error(`OpenRouter answered ${res.status} for ${method} ${path}: ${json.error?.message ?? "no message"}`);
    return json;
  }

  async function find(orgCode: string): Promise<KeyRecord | undefined> {
    const name = nameFor(orgCode);
    for (let offset = 0; offset < 10_000; offset += 100) {
      const page = await call<{ data?: KeyRecord[] }>("GET", `/keys?offset=${offset}`);
      const keys = page.data ?? [];
      const match = keys.find((k) => k.name === name);
      if (match) return match;
      if (keys.length < 100) return undefined;
    }
    return undefined;
  }

  const toOrgKey = (r: KeyRecord, created: boolean, key?: string): OrgKey => ({
    hash: r.hash!,
    name: r.name!,
    ...(key ? { key } : {}),
    limit: r.limit ?? null,
    limitReset: (r.limit_reset as OrgKey["limitReset"]) ?? null,
    created,
  });

  return {
    nameFor,

    /** Creates the organization's key, or updates its limit to match. Store `key` when `created` is true. */
    async ensure(orgCode: string, limit: KeyLimit): Promise<OrgKey> {
      const existing = await find(orgCode);
      if (!existing) {
        const res = await call<{ data?: KeyRecord; key?: string }>("POST", "/keys", { name: nameFor(orgCode), limit: limit.limit, limit_reset: limit.limitReset });
        if (!res.data?.hash) throw new Error("OpenRouter created a key but returned no hash.");
        return toOrgKey(res.data, true, res.key);
      }
      if (existing.limit === limit.limit && (existing.limit_reset ?? null) === limit.limitReset) return toOrgKey(existing, false);
      const res = await call<{ data?: KeyRecord }>("PATCH", `/keys/${existing.hash}`, { limit: limit.limit, limit_reset: limit.limitReset });
      return toOrgKey(res.data ?? { ...existing, limit: limit.limit, limit_reset: limit.limitReset }, false);
    },

    /** Turns the organization's key off or back on, for example when its plan ends. */
    async setDisabled(orgCode: string, disabled: boolean): Promise<void> {
      const existing = await find(orgCode);
      if (existing) await call("PATCH", `/keys/${existing.hash}`, { disabled });
    },

    /** Deletes the organization's key. */
    async remove(orgCode: string): Promise<boolean> {
      const existing = await find(orgCode);
      if (!existing) return false;
      await call("DELETE", `/keys/${existing.hash}`);
      return true;
    },
  };
}
