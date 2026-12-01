import type { BudgetStore } from "../store.js";
import { scriptedStore, type RedisStoreOptions } from "./redis-script.js";

export interface UpstashStoreOptions extends RedisStoreOptions {
  /** Your database's REST URL, for example `https://xxx.upstash.io`. */
  url: string;
  /** Your database's REST token. */
  token: string;
  fetch?: typeof fetch;
}

/**
 * Keeps budgets in Upstash Redis over its REST API, for edge runtimes and serverless functions
 * that cannot hold a Redis connection. It runs the same atomic script as redisStore().
 */
export function upstashStore(options: UpstashStoreOptions): BudgetStore {
  const url = options.url.replace(/\/+$/, "");
  const doFetch = options.fetch ?? fetch;
  return scriptedStore(async (command) => {
    const res = await doFetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify(command),
    });
    const body = (await res.json().catch(() => ({}))) as { result?: unknown; error?: string };
    if (!res.ok || body.error) throw new Error(body.error ?? `Upstash answered ${res.status}.`);
    return body.result;
  }, options);
}
